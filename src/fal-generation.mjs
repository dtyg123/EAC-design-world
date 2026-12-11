import { setTimeout as delay } from 'node:timers/promises';
import { generationUrl, limitedBytes } from './generation-http.mjs';

export const FAL_BASE = 'https://queue.fal.run';
export const isFalBase = base => base === FAL_BASE;
export const falProfiles = Object.freeze({
  'fal-ai/flux/schnell': { kind: 'image' },
  'fal-ai/wan-25-preview/text-to-video': { kind: 'video', seconds: [5, 10], sizes: ['720p-16:9', '720p-9:16'] },
});
export function falProfile(model, kind) {
  const profile = falProfiles[model];
  return profile?.kind === kind ? profile : null;
}
class FalError extends Error {}
const identifier = /^[A-Za-z0-9_-]{1,160}$/;
export function falMediaUrl(value) {
  const url = generationUrl(value);
  if (url.protocol !== 'https:' || url.searchParams.has('api_key') || url.searchParams.has('key')
    || !((url.hostname === 'fal.media' || url.hostname.endsWith('.fal.media')) || (url.hostname === 'storage.googleapis.com' && url.pathname.startsWith('/falserverless/'))) || url.port) throw new FalError('fal 候选地址不属于支持的媒体域名');
  return url;
}
export async function falJson(url, { request = fetch, signal, key, body, limit = 1024 * 1024 } = {}) {
  try {
    const response = await request(url, { method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal,
      headers: { accept: 'application/json', ...(key ? { authorization: `Key ${key}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) { await response.body?.cancel(); throw new FalError(`fal 服务返回 HTTP ${response.status}，请检查模型、密钥或额度`); }
    const bytes = await limitedBytes(response, limit, signal);
    try { return JSON.parse(bytes.toString('utf8')); } catch { throw new FalError('fal 服务未返回有效 JSON'); }
  } catch (error) {
    if (signal?.aborted) { signal.throwIfAborted(); }
    if (error instanceof FalError) throw error;
    if (error.message === '生成服务响应超过大小限制') throw new FalError('fal 服务响应超过大小限制');
    throw new FalError('fal 服务连接失败，请检查网络与配置');
  }
}

// Model-specific input is explicit. A catalog entry is not an inference schema.
export function falInput(kind, params) {
  if (!falProfile(params.model, kind)) throw new FalError('此 fal 模型尚未适配参数，请选择标有已适配的模型');
  if (kind === 'image') {
    const [width, height] = params.size.split('x').map(Number);
    if (params.reference || params.referenceImage) throw new FalError('当前 fal 图像模型仅支持文字生成，尚不支持参考图编辑');
    return { prompt: params.prompt, num_images: params.count, image_size: { width, height }, output_format: 'png' };
  }
  return { prompt: params.prompt, duration: String(params.seconds), resolution: '720p', aspect_ratio: params.size === '720p-16:9' ? '16:9' : '9:16' };
}
export async function runFalQueue({ model, body, key, signal, onRemote = async () => {}, request = fetch, pollIntervalMs = 2000 }) {
  if (typeof model !== 'string' || !/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)+$/.test(model)) throw new FalError('fal 模型路径无效');
  signal.throwIfAborted();
  const accepted = await falJson(`${FAL_BASE}/${model}`, { request, signal, key, body });
  const id = accepted?.request_id;
  if (typeof id !== 'string' || !identifier.test(id) || (key && id.includes(key))) throw new FalError('fal 服务未返回有效任务 ID');
  await onRemote({ id, status: 'queued', progress: 0, provider: 'fal' });
  const root = `${FAL_BASE}/${model.split('/').slice(0, 2).join('/')}/requests/${id}`;
  for (const [field, expected] of [['status_url', `${root}/status`], ['response_url', root], ['cancel_url', `${root}/cancel`]]) {
    if (accepted[field] !== undefined && accepted[field] !== expected) throw new FalError('fal 服务返回了不匹配的任务地址');
  }
  while (true) {
    signal.throwIfAborted();
    const state = await falJson(`${root}/status`, { request, signal, key });
    if (state.request_id !== undefined && state.request_id !== id) throw new FalError('fal 状态的任务 ID 不匹配');
    if (state.error || state.error_type) throw new FalError('fal 提供方任务失败或取消，请在提供方查看任务详情');
    if (!['IN_QUEUE', 'IN_PROGRESS', 'COMPLETED'].includes(state.status)) throw new FalError('fal 服务返回未知或失败的任务状态');
    await onRemote({ id, status: { IN_QUEUE: 'queued', IN_PROGRESS: 'in_progress', COMPLETED: 'completed' }[state.status], progress: state.status === 'COMPLETED' ? 100 : 0, provider: 'fal' });
    if (state.status === 'COMPLETED') break;
    await delay(pollIntervalMs, undefined, { signal });
  }
  const result = await falJson(root, { request, signal, key });
  if (result.error || result.error_type || result.detail) throw new FalError('fal 提供方生成失败，请在提供方查看任务详情');
  return { id, result };
}
export async function generateFalMedia({ kind, params, ...options }) {
  const { id, result } = await runFalQueue({ ...options, model: params.model, body: falInput(kind, params) });
  if (kind === 'image') {
    if (!Array.isArray(result.images) || result.images.length !== params.count) throw new FalError('fal 返回的候选数量与请求不符');
    return { id, images: result.images.map(image => ({ url: falMediaUrl(image?.url).href })) };
  }
  return { id, url: falMediaUrl(result.video?.url).href };
}
