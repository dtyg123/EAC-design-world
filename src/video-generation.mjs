import { mkdir, mkdtemp, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { probeMedia, runMediaProcess } from './media/index.mjs';
import { generationUrl, loopbackUrl, limitedBytes } from './generation-http.mjs';
import { isFalBase, falProfile, generateFalMedia } from './fal-generation.mjs';

const sizes = new Set(['1280x720', '720x1280', '1792x1024', '1024x1792']);
const maximumBytes = 256 * 1024 * 1024;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export async function discardVideoGeneration(job) {
  const directory = job.videoOutputDir;
  // Recover only this recorded job's owned publication area, even if outputRoot changed.
  if (typeof directory !== 'string' || !uuid.test(job.id) || !uuid.test(job.projectId)
    || basename(directory) !== 'video-generation' || basename(dirname(directory)) !== job.id
    || basename(dirname(dirname(directory))) !== job.projectId) return;
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  for (const entry of entries) {
    if (entry.name === 'candidate.mp4' && !entry.isDirectory()) await rm(join(directory, entry.name), { force: true });
    else if (entry.isDirectory() && /^\.stage-[A-Za-z0-9]{6}$/.test(entry.name)) await rm(join(directory, entry.name), { recursive: true, force: true });
  }
}
export function validateVideoSettings(settings) {
  const base = String(settings.videoApiBase || '').trim().replace(/\/+$/, '');
  const model = String(settings.videoModel || '').trim();
  if (base) generationUrl(base, { base: true });
  if (base.length > 2000 || model.length > 160 || /[\x00-\x1f\x7f]/.test(model)) throw new Error('视频服务地址或模型名称无效');
  return { base, model };
}
export function videoGenerationStatus(settings) {
  const { base, model } = validateVideoSettings(settings);
  if (isFalBase(base)) {
    const profile = falProfile(model, 'video');
    return { base, model, available: Boolean(settings.videoApiKey?.trim() && profile), provider: 'fal',
      seconds: profile?.seconds || [5, 10], sizes: profile?.sizes || ['720p-16:9', '720p-9:16'],
      detail: !profile ? '请选择已适配的 fal 视频模型（Wan 2.5）' : !settings.videoApiKey?.trim() ? '请在设置中填写 fal API Key' : '已配置 fal 视频服务' };
  }
  const available = Boolean(base && model && (settings.videoApiKey?.trim() || loopbackUrl(new URL(base))));
  return { base, model, available, detail: available ? '已配置视频生成服务' : '请在设置中填写视频 API 地址、模型与密钥；本机服务可不填密钥' };
}
export function prepareVideoGeneration(params = {}, settings) {
  const provider = videoGenerationStatus(settings);
  if (!provider.available) throw new Error(provider.detail);
  if (typeof params.prompt !== 'string' || !params.prompt.trim() || params.prompt.length > (isFalBase(provider.base) ? 1500 : 4000)) throw new Error(`视频描述须为 1 至 ${isFalBase(provider.base) ? 1500 : 4000} 字`);
  const seconds = params.seconds ?? provider.seconds?.[0] ?? 4, size = params.size ?? provider.sizes?.[0] ?? '1280x720';
  if (!(provider.seconds || [4, 8, 12]).includes(seconds)) throw new Error(`视频时长须为 ${(provider.seconds || [4, 8, 12]).join('、')} 秒`);
  if (provider.sizes ? !provider.sizes.includes(size) : !sizes.has(size)) throw new Error('请选择支持的视频尺寸');
  return { prompt: params.prompt.trim(), seconds, size, base: provider.base, model: provider.model };
}
async function digest(path, signal) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path, { signal })) hash.update(bytes);
  return hash.digest('hex');
}
export async function verifyGeneratedVideo(candidate, signal) {
  const info = await stat(candidate.path);
  if (!info.isFile() || info.size !== candidate.bytes || info.size > maximumBytes
    || await digest(candidate.path, signal) !== candidate.sha256) throw new Error('视频候选已变化，请重新生成');
}

// The same engine queue owns local lifecycle; the remote provider owns its render.
// Local cancellation stops polling/download/decoding. It cannot promise provider cancellation.
export async function generateVideoCandidate({ params, settings, outputDir, signal, onRemote = async () => {}, request = fetch, pollIntervalMs = 2000, publishCandidate = rename, falOptions = {} }) {
  const checked = prepareVideoGeneration(params, settings);
  if (checked.base !== params.base || checked.model !== params.model) throw new Error('视频服务设置已变化，请重新提交生成任务');
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(20 * 60 * 1000)].filter(Boolean));
  deadline.throwIfAborted();
  await mkdir(outputDir, { recursive: true });
  outputDir = await realpath(outputDir);
  const stage = await mkdtemp(join(outputDir, '.stage-'));
  const path = join(outputDir, 'candidate.mp4');
  const headers = settings.videoApiKey?.trim() ? { authorization: `Bearer ${settings.videoApiKey.trim()}` } : {};
  const call = async (suffix, options = {}) => {
    const response = await request(`${params.base}/videos${suffix}`, { ...options, headers, signal: deadline, redirect: 'error' });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`视频服务返回 HTTP ${response.status}，请检查模型、配置或额度`); }
    return response;
  };
  const json = async response => {
    const raw = await limitedBytes(response, 1024 * 1024, deadline);
    try { return JSON.parse(raw.toString('utf8')); } catch { throw new Error('视频服务未返回有效 JSON'); }
  };
  let result;
  try {
    try {
      let id, response;
      if (isFalBase(params.base)) {
        const remote = await generateFalMedia({ ...falOptions, kind: 'video', params, key: settings.videoApiKey.trim(), signal: deadline, onRemote });
        id = remote.id;
        response = await (falOptions.request || request)(remote.url, { signal: deadline, redirect: 'error' });
        if (!response.ok) { await response.body?.cancel(); throw new Error(`fal 视频下载失败：HTTP ${response.status}`); }
      } else {
        const body = new FormData();
        for (const [key, value] of Object.entries({ prompt: params.prompt, model: params.model, size: params.size, seconds: params.seconds })) body.set(key, String(value));
        let remote = await json(await call('', { method: 'POST', body }));
        if (typeof remote?.id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(remote.id)) throw new Error('视频服务未返回有效任务 ID');
        id = remote.id;
        while (true) {
          deadline.throwIfAborted();
          if (remote.id !== id || !['queued', 'in_progress', 'completed', 'failed'].includes(remote.status)) throw new Error('视频服务返回未知任务状态或 ID');
          const progress = typeof remote.progress === 'number' && Number.isFinite(remote.progress) ? Math.max(0, Math.min(100, remote.progress)) : 0;
          await onRemote({ id, status: remote.status, progress });
          if (remote.status === 'failed') throw new Error('视频提供方生成失败，请在该服务查看任务详情');
          if (remote.status === 'completed') break;
          await delay(pollIntervalMs, undefined, { signal: deadline });
          remote = await json(await call(`/${id}`));
        }
        response = await call(`/${id}/content`);
      }
      if (!response.body) throw new Error('视频服务未返回视频文件');
      if (Number(response.headers.get('content-length')) > maximumBytes) { await response.body.cancel(); throw new Error('视频候选超过 256 MB'); }
      let bytes = 0;
      const staged = join(stage, 'candidate.mp4');
      await pipeline(response.body, new Transform({ transform(chunk, encoding, done) {
        bytes += chunk.length;
        done(bytes > maximumBytes ? new Error('视频候选超过 256 MB') : null, chunk);
      } }), createWriteStream(staged, { flags: 'wx', mode: 0o600 }), { signal: deadline });
      const metadata = await probeMedia(staged, { signal: deadline });
      const nativeFal = isFalBase(params.base);
      const [requestedWidth, requestedHeight] = params.size.split('x').map(Number);
      const { width, height } = metadata;
      // fal's resolution/aspect controls do not promise exact pixel dimensions.
      // Bound and validate the decoded output, and retain its actual dimensions.
      const requestedRatio = params.size === '720p-16:9' ? 16 / 9 : 9 / 16;
      const videoStream = metadata.streams.find(stream => stream.codec_type === 'video');
      const rotations = [videoStream?.tags?.rotate, ...(videoStream?.side_data_list || []).map(data => data.rotation)].filter(value => value !== undefined);
      const neutralGeometry = (!videoStream?.sample_aspect_ratio || ['1:1', '0:1', 'N/A'].includes(videoStream.sample_aspect_ratio))
        && rotations.every(value => Number.isFinite(Number(value)) && Number(value) % 360 === 0);
      const dimensionsMatch = nativeFal
        ? neutralGeometry && Number.isInteger(width) && Number.isInteger(height) && width >= 160 && height >= 160 && width <= 3840 && height <= 3840
          && width * height <= 3840 * 2160 && Math.abs(width / height / requestedRatio - 1) <= 0.01
        : width === requestedWidth && height === requestedHeight;
      if (!metadata.streams.some(s => s.codec_type === 'video' && s.codec_name === 'h264')
        || !metadata.format?.format_name?.split(',').includes('mp4') || !dimensionsMatch
        || !Number.isFinite(metadata.duration) || Math.abs(metadata.duration - params.seconds) > 0.25) {
        throw new Error(nativeFal ? 'fal 视频须为 H.264 MP4，画面比例与时长须符合请求' : '视频候选须为 H.264 MP4，尺寸与时长须符合请求');
      }
      await runMediaProcess('ffmpeg', ['-nostdin', '-xerror', '-v', 'error', '-i', staged, '-map', '0:v:0', '-map', '0:a?', '-f', 'null', '-'], { signal: deadline, timeout: 120000 });
      const sha256 = await digest(staged, deadline);
      deadline.throwIfAborted();
      await publishCandidate(staged, path);
      result = { path, bytes, sha256, width, height, duration: metadata.duration, model: params.model, remoteId: id };
    } finally { await rm(stage, { recursive: true, force: true }); }
    deadline.throwIfAborted();
    return result;
  } catch (error) {
    await rm(path, { force: true });
    if (error instanceof TypeError) throw new Error('视频服务连接失败，请检查 API 地址和网络');
    throw error;
  }
}
