import { mkdir, mkdtemp, readFile, writeFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { probeMedia, runMediaProcess } from './media/index.mjs';
import { generationUrl as imageUrl, loopbackUrl as loopback, limitedBytes } from './generation-http.mjs';
import { isFalBase, falProfile, generateFalMedia } from './fal-generation.mjs';

const maxImageBytes = 3 * 1024 * 1024;
const sizes = new Set(['1024x1024', '1536x1024', '1024x1536']);
export function validateImageSettings(settings) {
  const base = String(settings.imageApiBase || '').trim().replace(/\/+$/, '');
  const model = String(settings.imageModel || '').trim();
  if (base) imageUrl(base, { base: true });
  if (base.length > 2000 || model.length > 160 || /[\x00-\x1f\x7f]/.test(model)) throw new Error('图像服务地址或模型名称无效');
  return { base, model };
}
export function imageGenerationStatus(settings) {
  const { base, model } = validateImageSettings(settings);
  if (isFalBase(base)) return { base, model, available: Boolean(settings.imageApiKey?.trim() && falProfile(model, 'image')),
    detail: !falProfile(model, 'image') ? '请选择已适配的 fal 图像模型（FLUX Schnell）' : !settings.imageApiKey?.trim() ? '请在设置中填写 fal API Key' : '已配置 fal 图像服务', provider: 'fal', edits: false };
  const available = Boolean(base && model && (settings.imageApiKey?.trim() || loopback(new URL(base))));
  return { base, model, available, detail: available ? '已配置图像生成服务' : '请在设置中填写图像 API 地址、模型与密钥；本机服务可不填密钥' };
}
export function prepareImageGeneration(params = {}, settings) {
  const provider = imageGenerationStatus(settings);
  if (!provider.available) throw new Error(provider.detail);
  if (typeof params.prompt !== 'string' || !params.prompt.trim() || params.prompt.length > 4000) throw new Error('图像描述须为 1 至 4000 字');
  const count = params.count ?? 2, size = params.size ?? '1024x1024';
  if (!Number.isInteger(count) || count < 1 || count > 4) throw new Error('每次生成 1 至 4 个候选');
  if (!sizes.has(size)) throw new Error('请选择支持的图像尺寸');
  if (params.referenceImage !== undefined) referenceBytes(params.referenceImage);
  if (isFalBase(provider.base) && (params.referenceImage !== undefined || params.reference)) throw new Error('当前 fal 图像模型仅支持文字生成，尚不支持参考图编辑');
  return { prompt: params.prompt.trim(), count, size, base: provider.base, model: provider.model,
    ...(params.referenceImage !== undefined ? { referenceImage: params.referenceImage } : {}) };
}
function rasterType(buffer) {
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) return 'jpeg';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  throw new Error('服务未返回 PNG、JPEG 或 WebP 图片');
}
function referenceBytes(src) {
  if (typeof src !== 'string' || src.length > 4 * 1024 * 1024 + 32) throw new Error('参考图须为不超过 3 MB 的嵌入图片');
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(src);
  if (!match) throw new Error('参考图仅支持嵌入的 PNG、JPEG、WebP 图片');
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.length > maxImageBytes || bytes.toString('base64') !== match[2]) throw new Error('参考图的 base64 内容无效或超过 3 MB');
  if (rasterType(bytes) !== match[1]) throw new Error('参考图内容与图片类型不符');
  return bytes;
}
export async function storeImageReference(src, path) {
  const bytes = referenceBytes(src);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
  return { mime: `image/${rasterType(bytes)}`, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}
async function verifiedBytes(candidate, label = '候选图片') {
  const info = await stat(candidate.path);
  if (info.size !== candidate.bytes || info.size > maxImageBytes) throw new Error(`${label}已变化，请重新生成`);
  const bytes = await readFile(candidate.path);
  if (createHash('sha256').update(bytes).digest('hex') !== candidate.sha256) throw new Error(`${label}已变化，请重新生成`);
  return bytes;
}
async function decodeRaster(path, signal) {
  const metadata = await probeMedia(path, { signal });
  if (!metadata.width || !metadata.height || metadata.width * metadata.height > 16 * 1024 * 1024) throw new Error('图片尺寸无效或超过 1600 万像素');
  await runMediaProcess('ffmpeg', ['-nostdin', '-xerror', '-v', 'error', '-i', path, '-frames:v', '1', '-f', 'null', '-'], { signal, timeout: 30000 });
  return metadata;
}
// Images are decoded before publication. A failed/aborted batch publishes no candidates.
// Results stay in the existing job; generation never writes a design artifact or draft.
export async function generateImageCandidates({ params, settings, outputDir, referencePath, signal, request = fetch, falOptions = {}, onRemote }) {
  const checked = prepareImageGeneration(params, settings);
  if (checked.base !== params.base || checked.model !== params.model) throw new Error('图像服务设置已变化，请重新提交生成任务');
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(180000)].filter(Boolean));
  deadline.throwIfAborted();
  await mkdir(outputDir, { recursive: true });
  const stage = await mkdtemp(join(outputDir, '.stage-'));
  let published = false;
  try {
    let payload;
    const nativeFal = isFalBase(params.base);
    if (nativeFal) {
      const result = await generateFalMedia({ ...falOptions, kind: 'image', params, key: settings.imageApiKey.trim(), signal: deadline, onRemote });
      payload = { data: result.images };
    } else {
      const headers = settings.imageApiKey?.trim() ? { authorization: `Bearer ${settings.imageApiKey.trim()}` } : {};
      let body;
      if (params.reference) {
        const bytes = await verifiedBytes({ ...params.reference, path: referencePath }, '参考图');
        await decodeRaster(referencePath, deadline);
        body = new FormData();
        for (const [key, value] of Object.entries({ model: params.model, prompt: params.prompt, n: params.count, size: params.size })) body.set(key, String(value));
        body.set('image', new Blob([bytes], { type: params.reference.mime }), `reference.${params.reference.mime.split('/')[1]}`);
      } else {
        headers['content-type'] = 'application/json';
        body = JSON.stringify({ model: params.model, prompt: params.prompt, n: params.count, size: params.size });
      }
      deadline.throwIfAborted();
      const response = await request(`${params.base}/images/${params.reference ? 'edits' : 'generations'}`, {
        method: 'POST', redirect: 'error', signal: deadline,
        headers, body
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`图像生成服务返回 HTTP ${response.status}，请检查服务配置或额度`);
      }
      const raw = await limitedBytes(response, 18 * 1024 * 1024, deadline);
      try { payload = JSON.parse(raw.toString('utf8')); } catch { throw new Error('图像服务未返回有效 JSON'); }
    }
    if (!Array.isArray(payload.data) || payload.data.length !== params.count) throw new Error('图像服务返回的候选数量与请求不符');
    const candidates = [];
    for (const item of payload.data) {
      deadline.throwIfAborted();
      let bytes;
      if (typeof item?.b64_json === 'string') {
        if (item.b64_json.length > 4 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(item.b64_json)) throw new Error('候选图片的 base64 内容无效或超过 3 MB');
        bytes = Buffer.from(item.b64_json, 'base64');
      } else if (typeof item?.url === 'string') {
        const image = await (nativeFal ? falOptions.request || request : request)(imageUrl(item.url), { signal: deadline, redirect: 'error' });
        if (!image.ok) { await image.body?.cancel(); throw new Error(`候选图片下载失败：HTTP ${image.status}`); }
        bytes = await limitedBytes(image, maxImageBytes, deadline);
      } else throw new Error('图像服务没有返回候选图片');
      if (!bytes.length || bytes.length > maxImageBytes) throw new Error('候选图片须为非空且不超过 3 MB');
      const type = rasterType(bytes), id = randomUUID(), filename = `${id}.${type === 'jpeg' ? 'jpg' : type}`;
      const path = join(stage, filename);
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
      const metadata = await decodeRaster(path, deadline);
      candidates.push({ id, path: join(outputDir, 'candidates', filename), mime: `image/${type}`, width: metadata.width, height: metadata.height,
        bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
    deadline.throwIfAborted();
    await rename(stage, join(outputDir, 'candidates'));
    published = true;
    return { candidates, model: params.model, prompt: params.prompt, size: params.size,
      ...(params.reference ? { reference: params.reference } : {}) };
  } catch (error) {
    // Fetch errors may contain endpoint URLs/credentials. The HTTP status above is safe;
    // provider bodies and transport causes never enter public job errors.
    if (error instanceof TypeError) throw new Error('图像服务连接失败，请检查 API 地址和网络');
    throw error;
  } finally { if (!published) await rm(stage, { recursive: true, force: true }); }
}
export async function readImageCandidate(candidate) {
  const bytes = await verifiedBytes(candidate);
  return { ...candidate, src: `data:${candidate.mime};base64,${bytes.toString('base64')}` };
}
