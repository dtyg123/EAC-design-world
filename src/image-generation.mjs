import { mkdir, mkdtemp, readFile, writeFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { probeMedia, runMediaProcess } from './media/index.mjs';
import { generationUrl as imageUrl, loopbackUrl as loopback, limitedBytes } from './generation-http.mjs';
import { isFalBase, falProfile, generateFalMedia } from './fal-generation.mjs';
import { normalizePrivateImages, readPrivateImages, privateImagePolicy, rasterImageType } from './private-image-inputs.mjs';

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
  if (isFalBase(base)) {
    const profile = falProfile(model, 'image');
    return { base, model, available: Boolean(settings.imageApiKey?.trim() && profile), provider: 'fal',
      edits: profile?.edits === true, requiresReference: profile?.requiresReference === true, maxReferences: profile?.maxReferences || 0,
      counts: profile?.counts || [1, 2, 3, 4], sizes: profile?.sizes || [...sizes],
      detail: !profile ? '请选择已适配的 fal 图像模型（FLUX Schnell 或 GPT Image 编辑）' : !settings.imageApiKey?.trim() ? '请在设置中填写 fal API Key' : '已配置 fal 图像服务' };
  }
  const available = Boolean(base && model && (settings.imageApiKey?.trim() || loopback(new URL(base))));
  return { base, model, available, edits: true, requiresReference: false, maxReferences: 1, counts: [1, 2, 3, 4], sizes: [...sizes],
    detail: available ? '已配置图像生成服务' : '请在设置中填写图像 API 地址、模型与密钥；本机服务可不填密钥' };
}
export function prepareImageGeneration(params = {}, settings, { internal = false } = {}) {
  if (Object.hasOwn(params, 'reference') || (!internal && Object.hasOwn(params, 'references'))) throw new Error('参考图摘要仅能由内部私有输入生成');
  if (internal && (params.referenceImage !== undefined || params.referenceImages !== undefined)) throw new Error('参考图必须先保存为私有输入');
  const provider = imageGenerationStatus(settings);
  if (!provider.available) throw new Error(provider.detail);
  if (typeof params.prompt !== 'string' || !params.prompt.trim() || params.prompt.length > 4000) throw new Error('图像描述须为 1 至 4000 字');
  const count = params.count === undefined ? provider.requiresReference ? 1 : 2 : params.count;
  if (!Number.isInteger(count) || !provider.counts.includes(count)) throw new Error(provider.counts.length === 4 ? '每次生成 1 至 4 个候选' : `每次生成 ${provider.counts.join('、')} 个候选`);
  let size;
  if (!provider.sizes.length) {
    if (params.size !== undefined) throw new Error('当前图像模型不能指定尺寸');
  } else {
    size = params.size ?? '1024x1024';
    if (!provider.sizes.includes(size)) throw new Error('请选择支持的图像尺寸');
  }
  if (!provider.maxReferences && (params.references !== undefined || params.referenceImage !== undefined || params.referenceImages !== undefined)) throw new Error('当前图像模型不支持参考图');
  const references = internal ? params.references : normalizePrivateImages(params, { maxCount: provider.maxReferences || 1, required: provider.requiresReference });
  if (references !== undefined && (!Array.isArray(references) || !references.length || references.length > provider.maxReferences
    || (internal && !Object.hasOwn(params, 'references')))) throw new Error('参考图数量无效');
  if (provider.requiresReference && !references?.length) throw new Error('当前图像模型需要参考图');
  const credentialId = createHash('sha256').update(JSON.stringify(['image', provider.base, provider.model, String(settings.imageApiKey || '').trim()])).digest('hex');
  return { prompt: params.prompt.trim(), count, ...(size !== undefined ? { size } : {}), base: provider.base, model: provider.model, credentialId,
    ...(references ? internal ? { references: references.map(reference => ({ ...reference })) } : { referenceImages: references } : {}) };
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
export async function generateImageCandidates({ params, settings, outputDir, privateInputs, signal, request = fetch, falOptions = {}, onRemote }) {
  settings = { ...settings };
  const checked = prepareImageGeneration(params, settings, { internal: true });
  if (!Object.hasOwn(params, 'credentialId') || checked.credentialId !== params.credentialId) throw new Error('图像服务设置已变化，请重新提交生成任务');
  params = checked;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(180000)].filter(Boolean));
  deadline.throwIfAborted();
  if (params.references && (!privateInputs?.root || !privateInputs?.jobId)) throw new Error('参考图缺少私有输入位置');
  const images = params.references ? await readPrivateImages({ root: privateInputs.root, jobId: privateInputs.jobId,
    summaries: params.references, policy: privateImagePolicy, signal: deadline }) : [];
  await mkdir(outputDir, { recursive: true });
  const stage = await mkdtemp(join(outputDir, '.stage-'));
  let published = false;
  try {
    let payload;
    const nativeFal = isFalBase(params.base);
    if (nativeFal) {
      const result = await generateFalMedia({ ...falOptions, kind: 'image', params, images, key: settings.imageApiKey.trim(), signal: deadline, onRemote });
      payload = { data: result.images };
    } else {
      const headers = settings.imageApiKey?.trim() ? { authorization: `Bearer ${settings.imageApiKey.trim()}` } : {};
      let body;
      if (images.length) {
        const image = images[0];
        body = new FormData();
        for (const [key, value] of Object.entries({ model: params.model, prompt: params.prompt, n: params.count, size: params.size })) body.set(key, String(value));
        body.set('image', new Blob([image.bytes], { type: image.mime }), `reference.${image.mime.split('/')[1]}`);
      } else {
        headers['content-type'] = 'application/json';
        body = JSON.stringify({ model: params.model, prompt: params.prompt, n: params.count, size: params.size });
      }
      deadline.throwIfAborted();
      const response = await request(`${params.base}/images/${images.length ? 'edits' : 'generations'}`, {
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
      const type = rasterImageType(bytes), id = randomUUID(), filename = `${id}.${type === 'jpeg' ? 'jpg' : type}`;
      const path = join(stage, filename);
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
      const metadata = await decodeRaster(path, deadline);
      candidates.push({ id, path: join(outputDir, 'candidates', filename), mime: `image/${type}`, width: metadata.width, height: metadata.height,
        bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
    deadline.throwIfAborted();
    await rename(stage, join(outputDir, 'candidates'));
    published = true;
    return { candidates, model: params.model, prompt: params.prompt, ...(params.size !== undefined ? { size: params.size } : {}),
      ...(images.length ? { references: images.map(image => ({ mime: image.mime, bytes: image.bytes.length, sha256: image.sha256, width: image.width, height: image.height })) } : {}) };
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
