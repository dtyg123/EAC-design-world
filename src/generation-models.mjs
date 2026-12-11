import { createHash } from 'node:crypto';
import { generationUrl, limitedBytes, loopbackUrl } from './generation-http.mjs';

// These presets describe our existing wire protocol, not a claim that every model
// in a service's directory supports Images or Videos. Unknown IDs stay selectable.
class CatalogError extends Error {}
const providers = [
  { id: 'openai', name: 'OpenAI', base: 'https://api.openai.com/v1' },
  { id: 'compatible', name: '自定义兼容服务', base: '' },
  { id: 'local', name: '本机兼容服务', base: 'http://127.0.0.1:8000/v1' },
];
export function modelCatalogConfig(settings, kind) {
  if (!['image', 'video'].includes(kind)) throw new CatalogError('模型目录 kind 必须为 image 或 video');
  const base = String(settings[`${kind}ApiBase`] || '').trim().replace(/\/+$/, '');
  const key = String(settings[`${kind}ApiKey`] || '').trim();
  if (base) generationUrl(base, { base: true });
  return { kind, base, key, identity: createHash('sha256').update(JSON.stringify([kind, base, key])).digest('hex') };
}
export function modelCatalogView(settings, kind, cached) {
  const config = modelCatalogConfig(settings, kind);
  const matches = cached?.identity === config.identity;
  const selectedModel = settings[`${kind}Model`] || '';
  const presets = config.base === providers[0].base ? [kind === 'image' ? 'gpt-image-1' : 'sora-2'] : [];
  const models = (matches ? cached.models : presets.map(id => ({ id })))
    .map(model => ({ id: model.id, source: matches ? 'catalog' : 'preset' }));
  if (selectedModel && !models.some(model => model.id === selectedModel)) models.push({ id: selectedModel, source: 'selected' });
  return { kind, base: config.base, selectedModel, providers: structuredClone(providers), models,
    refreshedAt: matches ? cached.refreshedAt : null,
    detail: '目录不声明模型的生成能力；图像须支持 Images，视频须支持 Videos，具体可用性以服务实际响应为准。' };
}

export async function refreshModelCatalog(config, { signal, request = fetch, timeoutMs = 20000 } = {}) {
  if (!config.base) throw new CatalogError('请先保存生成服务 API 地址');
  if (!config.key && !loopbackUrl(new URL(config.base))) throw new CatalogError('请先保存生成服务 API Key');
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)].filter(Boolean));
  const models = new Map(), cursors = new Set();
  let bytesLeft = 2 * 1024 * 1024, cursor;
  try {
    for (let page = 0; page < 20; page++) {
      deadline.throwIfAborted();
      const url = new URL(`${config.base}/models`);
      if (cursor) url.searchParams.set('after', cursor);
      const response = await request(url, { method: 'GET', redirect: 'error', signal: deadline,
        headers: { accept: 'application/json', ...(config.key ? { authorization: `Bearer ${config.key}` } : {}) } });
      if (!response.ok) { await response.body?.cancel(); throw new CatalogError(`模型目录请求失败（HTTP ${response.status}）`); }
      const bytes = await limitedBytes(response, bytesLeft, deadline); bytesLeft -= bytes.length;
      let result;
      try { result = JSON.parse(bytes.toString('utf8')); } catch { throw new CatalogError('模型目录返回了无效 JSON'); }
      if (!Array.isArray(result?.data) || result.data.length > 5000) throw new CatalogError('模型目录格式无效或超过 5000 项');
      for (const item of result.data) {
        if (typeof item?.id !== 'string' || !item.id.trim() || item.id.length > 160 || /[\x00-\x1f\x7f]/.test(item.id)
          || (config.key && item.id.includes(config.key))) throw new CatalogError('模型目录包含无效模型 ID');
        models.set(item.id, { id: item.id });
        if (models.size > 5000) throw new CatalogError('模型目录超过 5000 项');
      }
      if (result.has_more !== undefined && typeof result.has_more !== 'boolean') throw new CatalogError('模型目录分页标记无效');
      if (!result.has_more) return { identity: config.identity, models: [...models.values()].sort((a, b) => a.id.localeCompare(b.id)), refreshedAt: new Date().toISOString() };
      cursor = result.data.at(-1)?.id;
      if (!cursor || cursors.has(cursor)) throw new CatalogError('模型目录分页未前进');
      cursors.add(cursor);
    }
    throw new CatalogError('模型目录超过 20 页，未替换已有目录');
  } catch (error) {
    if (deadline.aborted) throw new CatalogError(signal?.aborted ? '模型目录刷新已取消' : '模型目录刷新超过时限');
    // Do not relay provider bodies, fetch diagnostics, URLs or credentials.
    if (error instanceof CatalogError) throw error;
    if (error.message === '生成服务响应超过大小限制') throw new CatalogError('模型目录响应超过大小限制');
    throw new CatalogError('模型目录刷新失败，请检查服务地址、密钥与网络');
  }
}
