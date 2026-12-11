import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright';
import { createEngine } from '../src/engine.mjs';
import { startServer } from '../src/server.mjs';
import { createRemoteEngine } from '../plugin/host.mjs';
import { browserLaunchOptions } from '../src/browser.mjs';
import { FAL_BASE, falMediaUrl, generateFalMedia } from '../src/fal-generation.mjs';
import { modelCatalogConfig, refreshModelCatalog } from '../src/generation-models.mjs';
import { prepareVideoGeneration } from '../src/video-generation.mjs';
import { prepareImageGeneration } from '../src/image-generation.mjs';
import { createMotionComposition, createMotionLayer } from '../src/motion-composition.mjs';

const IMAGE_MODEL = 'fal-ai/flux/schnell', VIDEO_MODEL = 'fal-ai/wan-25-preview/text-to-video';
const imageParams = { prompt: 'Local fal fixture', count: 1, size: '1024x1024', model: IMAGE_MODEL, base: FAL_BASE };
const videoParams = { prompt: 'Local fal fixture', seconds: 5, size: '720p-16:9', model: VIDEO_MODEL, base: FAL_BASE };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'eac-fal-'));
  for (const [name, args] of [['image.png', ['-f', 'lavfi', '-i', 'testsrc2=s=1024x1024', '-frames:v', '1']],
    ['video.mp4', ['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=12:d=5', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '30', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest']]]) {
    const encoded = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', ...args, join(directory, name)], { windowsHide: true });
    assert.equal(encoded.status, 0, encoded.stderr?.toString());
  }
  const image = await readFile(join(directory, 'image.png')), video = await readFile(join(directory, 'video.mp4'));
  const requests = [], polls = new Map(); let failure = '', block;
  const request = async (value, init = {}) => {
    const url = new URL(value), record = { url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null };
    requests.push(record);
    if (url.hostname === 'api.fal.ai') {
      if (failure === 'catalog') return json({ error: 'private fixture body' }, 503);
      if (failure === 'bad-catalog') return json({ models: [], next_cursor: 'Mg' });
      return json({ models: [{ endpoint_id: url.searchParams.get('category') === 'text-to-image' ? IMAGE_MODEL : VIDEO_MODEL }, { endpoint_id: 'fal-ai/unknown/model' }], next_cursor: null, has_more: false });
    }
    if (url.hostname === 'v3.fal.media') {
      assert.equal(record.headers.authorization, undefined, 'media downloads must not receive a provider credential');
      if (block) return block(init);
      if (failure === 'invalid-media') return new Response('invalid fixture media');
      if (failure === 'oversize') return new Response('x', { headers: { 'content-length': String(300 * 1024 * 1024) } });
      return new Response(url.pathname.endsWith('.png') ? image : video);
    }
    assert.equal(url.origin, FAL_BASE);
    if (record.method === 'POST') {
      const isImage = url.pathname.includes('/flux/');
      const id = isImage ? 'image_fixture' : 'video_fixture', app = isImage ? 'fal-ai/flux' : 'fal-ai/wan-25-preview';
      const root = `${FAL_BASE}/${app}/requests/${id}`;
      return json({ request_id: id, status_url: failure === 'foreign-status' ? 'https://other.example/stolen' : `${root}/status`, response_url: root, cancel_url: `${root}/cancel` });
    }
    const isImage = url.pathname.includes('/flux/');
    if (url.pathname.endsWith('/status')) {
      if (failure === 'state-error') return json({ status: 'COMPLETED', error: 'fixture-secret-body', error_type: 'input_validation_error' });
      const n = (polls.get(url.pathname) || 0) + 1; polls.set(url.pathname, n);
      return json({ status: failure === 'poll' ? 'IN_PROGRESS' : n === 1 ? 'IN_QUEUE' : n === 2 ? 'IN_PROGRESS' : 'COMPLETED' });
    }
    if (failure === 'result') return json({ detail: 'fixture-secret-body' }, 422);
    if (failure === 'result-error') return json({ error_type: 'runner_failed', video: { url: 'https://v3.fal.media/files/ignored.mp4' } });
    const media = `https://v3.fal.media/files/fixture/candidate.${isImage ? 'png' : 'mp4'}`;
    return json(isImage ? { images: Array.from({ length: requests.find(r => r.method === 'POST' && r.url.includes('/flux/')).body.num_images }, () => ({ url: media })) }
      : { video: { url: failure === 'foreign-media' ? 'https://other.example/stolen' : media } });
  };
  let engine = await createEngine({ dataDir: join(directory, 'data'), falGenerationOptions: { request, pollIntervalMs: 1, ...options }, modelCatalogOptions: { request } });
  await engine.settingsUpdate({ imageApiBase: FAL_BASE, imageModel: IMAGE_MODEL, imageApiKey: 'image-fal-secret', videoApiBase: FAL_BASE, videoModel: VIDEO_MODEL, videoApiKey: 'video-fal-secret' });
  const project = await engine.handle('project_create', { title: 'Fal video fixture', width: 1280, height: 720, fps: 12 });
  const design = await engine.handle('design_project_create', { title: 'Fal image fixture', kind: 'motion' });
  let app, browser, passed = false;
  t.after(async () => {
    await browser?.close(); await app?.close(); await engine.close();
    if (passed) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    else console.error(`Retained fal failure: ${directory}`);
  });
  return { directory, image, video, requests, project, design, request, get engine() { return engine; },
    setFailure(value) { failure = value; }, setDownload(handler) { block = handler; },
    async app() { return app ||= await startServer({ engine, port: 0 }); },
    async browser() { return browser ||= await chromium.launch(browserLaunchOptions(chromium)); },
    async reopen() { await app?.close(); app = null; await engine.close(); engine = await createEngine({ dataDir: join(directory, 'data'), falGenerationOptions: { request, pollIntervalMs: 1 }, modelCatalogOptions: { request } }); },
    done() { passed = true; } };
}
async function finished(engine, id) {
  const end = Date.now() + 20000;
  while (Date.now() < end) { const job = await engine.handle('job_status', { jobId: id }); if (!['running', 'queued'].includes(job.status)) return job; await new Promise(resolve => setTimeout(resolve, 20)); }
  assert.fail('fal fixture did not settle');
}
const submit = (f, kind, params = {}) => f.engine.handle('job_submit', { projectId: kind === 'image' ? f.design.id : f.project.id, type: `${kind}-generate`, params: { prompt: 'Local fal fixture only', ...(kind === 'image' ? { count: 1 } : {}), ...params } });

test('fal public catalog uses categories and cursor pagination without credentials and marks actual adapter support', async t => {
  const f = await fixture(t);
  const before = await f.engine.handle('generation_models', { kind: 'image', action: 'list' });
  assert.ok(before.providers.some(p => p.id === 'fal' && p.base === FAL_BASE));
  assert.equal(before.models.find(m => m.id === IMAGE_MODEL).supported, true);
  const listed = await f.engine.handle('generation_models', { kind: 'image', action: 'refresh' });
  assert.equal(listed.models.find(m => m.id === 'fal-ai/unknown/model').supported, false);
  assert.equal(f.requests[0].headers.authorization, undefined);
  assert.equal(new URL(f.requests[0].url).searchParams.get('category'), 'text-to-image');
  const urls = [];
  const paged = await refreshModelCatalog(modelCatalogConfig({ videoApiBase: FAL_BASE }, 'video'), { request: async (url, init) => {
    urls.push(String(url)); assert.equal(init.headers.authorization, undefined);
    return json({ models: [{ endpoint_id: urls.length === 1 ? VIDEO_MODEL : 'fal-ai/wan/v2.2-a14b/text-to-video' }], has_more: urls.length === 1, next_cursor: urls.length === 1 ? 'cursor/with + sign=' : null });
  } });
  assert.equal(paged.models.length, 2);
  assert.ok(paged.models.some(model => model.id === 'fal-ai/wan/v2.2-a14b/text-to-video'));
  assert.equal(prepareVideoGeneration({ seconds: 10, size: '720p-9:16', prompt: 'portrait' }, f.engine.store.state.settings).size, '720p-9:16');
  assert.equal(new URL(urls[1]).searchParams.get('cursor'), 'cursor/with + sign=');
  assert.equal(new URL(urls[1]).searchParams.get('category'), 'text-to-video');
  f.setFailure('catalog');
  await assert.rejects(f.engine.handle('generation_models', { kind: 'image', action: 'refresh' }), /HTTP 503/);
  assert.deepEqual(await f.engine.handle('generation_models', { kind: 'image', action: 'list' }), listed);
  f.done();
});

test('fal jobs use native JSON/Key auth, root-app status paths and real decoded candidates without auto-adoption', async t => {
  const f = await fixture(t), app = await f.app(), proxy = createRemoteEngine(app.url);
  const originalDesign = await f.engine.designStore.state();
  const image = await finished(f.engine, (await submit(f, 'image', { count: 2 })).id);
  assert.equal(image.status, 'completed', image.error); assert.equal(image.result.candidates.length, 2);
  const video = await finished(f.engine, (await submit(f, 'video')).id);
  assert.equal(video.status, 'completed', video.error); assert.deepEqual(await readFile(video.result.path), f.video);
  assert.equal(video.params.seconds, 5); assert.equal(video.remote.id, 'video_fixture');
  assert.equal(image.remote.id, 'image_fixture');
  const posts = f.requests.filter(r => r.method === 'POST');
  assert.deepEqual(posts[0].body, { prompt: 'Local fal fixture only', num_images: 2, image_size: { width: 1024, height: 1024 }, output_format: 'png' });
  assert.equal(posts[0].headers.authorization, 'Key image-fal-secret');
  assert.deepEqual(posts[1].body, { prompt: 'Local fal fixture only', duration: '5', resolution: '720p', aspect_ratio: '16:9' });
  assert.equal(posts[1].url, `${FAL_BASE}/${VIDEO_MODEL}`); assert.equal(posts[1].headers.authorization, 'Key video-fal-secret');
  assert.ok(f.requests.some(r => r.url === `${FAL_BASE}/fal-ai/wan-25-preview/requests/video_fixture/status`));
  assert.ok(!f.requests.some(r => /text-to-video\/requests/.test(r.url)));
  assert.deepEqual(await f.engine.handle('project_get', { projectId: f.project.id }), f.project);
  assert.deepEqual(await f.engine.designStore.state(), originalDesign);
  const read = await proxy.handle('motion_images', { action: 'read', projectId: f.design.id, candidateId: image.result.candidates[0].id });
  assert.match(read.src, /^data:image\/png;base64,/);
  const adopted = await proxy.handle('video_generations', { action: 'import', projectId: f.project.id, jobId: video.id, revision: f.project.revision });
  assert.equal(adopted.assets.length, 1); assert.equal(adopted.clips.length, 0);
  const again = await proxy.handle('video_generations', { action: 'import', projectId: f.project.id, jobId: video.id, revision: adopted.revision });
  assert.equal(again.revision, adopted.revision);
  assert.ok(!JSON.stringify(await f.engine.state({ includeTemplates: false })).includes('fal-secret'));
  await f.reopen();
  assert.equal((await f.engine.handle('job_status', { jobId: video.id })).remote.id, 'video_fixture');
  f.done();
});

test('fal admission rejects unsupported models, reference edits and wrong duration before a paid request', async t => {
  const f = await fixture(t);
  const referenceImage = `data:image/png;base64,${f.image.toString('base64')}`;
  await assert.rejects(submit(f, 'image', { referenceImage }), /参考图/);
  await assert.rejects(submit(f, 'video', { seconds: 4 }), /5、10/);
  await assert.rejects(submit(f, 'video', { size: '1792x1024' }), /尺寸/);
  await assert.rejects(submit(f, 'video', { prompt: 'a'.repeat(1501) }), /1500/);
  await f.engine.settingsUpdate({ imageModel: 'fal-ai/unknown/model' });
  await assert.rejects(submit(f, 'image'), /已适配/);
  assert.equal((await f.engine.handle('motion_images', { action: 'list', projectId: f.design.id })).provider.available, false);
  assert.equal(f.requests.length, 0); assert.equal(f.engine.store.state.jobs.length, 0);
  assert.equal(prepareVideoGeneration({ ...videoParams, seconds: 10 }, f.engine.store.state.settings).seconds, 10);
  assert.throws(() => prepareImageGeneration({ ...imageParams, reference: {} }, { ...f.engine.store.state.settings, imageModel: IMAGE_MODEL }), /参考图/);
  f.done();
});

test('fal failures and hostile task/media URLs never publish or forward credentials', async t => {
  const f = await fixture(t);
  for (const failure of ['foreign-status', 'foreign-media', 'state-error', 'result', 'result-error', 'invalid-media', 'oversize']) {
    f.setFailure(failure);
    const job = await finished(f.engine, (await submit(f, 'video')).id);
    assert.equal(job.status, 'failed', failure); assert.ok(job.error); assert.ok(!job.error.includes('fixture-secret-body'));
    assert.deepEqual(await readdir(job.videoOutputDir), []);
    assert.deepEqual(await f.engine.handle('project_get', { projectId: f.project.id }), f.project);
  }
  assert.ok(!f.requests.some(r => new URL(r.url).hostname === 'other.example'));
  for (const url of ['https://evil.fal.media.evil.example/asset', 'https://fal.media:8443/asset', 'http://fal.media/asset', 'https://storage.googleapis.com/another-bucket/file', 'https://user:pass@fal.media/asset']) assert.throws(() => falMediaUrl(url));
  assert.match(falMediaUrl('https://storage.googleapis.com/falserverless/example.mp4?signature=test').href, /falserverless/);
  const params = { ...imageParams };
  await assert.rejects(generateFalMedia({ kind: 'image', params, key: 'private-key', signal: new AbortController().signal, request: async () => { throw new Error('private-key transport URL'); } }), error => /连接失败/.test(error.message) && !error.message.includes('private-key'));
  f.done();
});

test('fal local cancel retains task IDs, stops downloads/polls and shutdown drains without claiming provider cancellation', async t => {
  const f = await fixture(t);
  f.setFailure('poll');
  const job = await submit(f, 'video');
  while (!(await f.engine.handle('job_status', { jobId: job.id })).remote) await new Promise(resolve => setTimeout(resolve, 5));
  const queued = await submit(f, 'image');
  await f.engine.handle('job_cancel', { jobId: queued.id }); await f.engine.handle('job_cancel', { jobId: job.id });
  const cancelled = await finished(f.engine, job.id); assert.equal(cancelled.status, 'cancelled'); assert.equal(cancelled.remote.id, 'video_fixture');
  assert.deepEqual(await readdir(cancelled.videoOutputDir), []);
  assert.equal(f.requests.filter(r => r.method === 'POST').length, 1);
  f.setFailure(''); const started = Promise.withResolvers(), closed = Promise.withResolvers();
  f.setDownload(({ signal }) => { signal.addEventListener('abort', () => closed.resolve(), { once: true }); return new Response(new ReadableStream({ start(controller) { controller.enqueue(f.video.subarray(0, 64)); started.resolve(); signal.addEventListener('abort', () => controller.error(signal.reason), { once: true }); } })); });
  const partial = await submit(f, 'video'); await started.promise;
  await f.engine.close(); await closed.promise;
  assert.equal(f.engine.store.state.jobs.find(j => j.id === partial.id).status, 'cancelled');
  assert.deepEqual(await readdir(f.engine.store.state.jobs.find(j => j.id === partial.id).videoOutputDir), []);
  assert.ok(!f.requests.some(r => r.url.endsWith('/cancel')), 'local cancellation does not falsely claim remote cancellation');
  f.done();
});

// This fixture maps only official hostnames to deterministic local Responses. It
// does not contact a cloud provider, consume credits, or establish model quality.
test('browser selects fal catalog models, previews generated media and explicitly adopts image and video candidates', { timeout: 90000 }, async t => {
  const f = await fixture(t), app = await f.app(), browser = await f.browser(), context = await browser.newContext({ viewport: { width: 1500, height: 1100 } });
  const page = await context.newPage(), errors = [];
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  await f.engine.settingsUpdate({ imageApiBase: '', imageModel: '', imageApiKey: '', videoApiBase: '', videoModel: '', videoApiKey: '' });
  await page.goto(`${app.url}/?view=settings`);
  for (const [label, model, key] of [['图像', IMAGE_MODEL, 'image-fal-secret'], ['视频', VIDEO_MODEL, 'video-fal-secret']]) {
    await page.getByLabel(`${label}服务商`, { exact: true }).selectOption('fal');
    assert.equal(await page.getByLabel(`${label} API 地址`, { exact: true }).inputValue(), FAL_BASE);
    await page.getByLabel(`${label} API Key`, { exact: true }).fill(key);
    await page.getByRole('button', { name: '保存设置', exact: true }).click(); await page.getByText('配置与服务保持同步', { exact: true }).waitFor();
    await page.getByRole('button', { name: `刷新${label}模型目录`, exact: true }).click();
    await page.getByText(`${label}目录已刷新 · 2 个模型`, { exact: true }).waitFor();
    await page.getByLabel(`${label}目录模型`, { exact: true }).selectOption(model);
    await page.getByRole('button', { name: '保存设置', exact: true }).click(); await page.getByText('配置与服务保持同步', { exact: true }).waitFor();
    assert.equal(await page.getByLabel(`${label} API Key`, { exact: true }).inputValue(), '');
  }
  const composition = createMotionComposition(); composition.layers.push(createMotionLayer('text', composition, 'unchanged-text'));
  const artifact = await f.engine.handle('motion_composition', { action: 'save', projectId: f.design.id, name: 'fal-motion.html', revision: 0, composition });
  await page.goto(`${app.url}/?view=design&panel=motion&project=${f.design.id}&artifact=${artifact.id}`);
  await page.getByLabel('选择动效文件', { exact: true }).selectOption(artifact.id);
  await page.getByRole('button', { name: '图像候选', exact: true }).click();
  const images = page.getByRole('region', { name: '图像候选', exact: true });
  await images.getByLabel('图像候选数量', { exact: true }).selectOption('1');
  await images.getByLabel('图像生成描述', { exact: true }).fill('Local fal browser image fixture');
  await images.getByRole('button', { name: '生成图像候选', exact: true }).click();
  await images.getByRole('button', { name: '预览候选 1', exact: true }).click();
  await images.getByRole('figure', { name: '候选预览', exact: true }).waitFor();
  assert.equal((await f.engine.designStore.readContent(artifact.id)).revision, 1);
  await images.getByRole('button', { name: '加入图层', exact: true }).click();
  const saveResponse = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/design/projects/${f.design.id}/motion`);
  await page.getByRole('button', { name: '保存动效', exact: true }).click();
  assert.equal((await saveResponse).status(), 201);
  const read = await f.engine.handle('motion_composition', { action: 'read', projectId: f.design.id, artifactId: artifact.id });
  assert.equal(read.revision, 2); assert.equal(read.composition.layers.length, 2); assert.equal(read.composition.layers[0].id, composition.layers[0].id);
  await page.goto(`${app.url}/?view=design&panel=video`);
  await page.getByRole('combobox', { name: '选择剪辑项目', exact: true }).selectOption(f.project.id);
  const panel = page.getByRole('region', { name: '视频生成候选', exact: true });
  await panel.getByLabel('视频生成描述', { exact: true }).fill('Local fal browser video fixture');
  assert.deepEqual(await panel.getByLabel('视频生成时长', { exact: true }).locator('option').evaluateAll(nodes => nodes.map(n => n.value)), ['5', '10']);
  await panel.getByRole('button', { name: '生成视频候选', exact: true }).click();
  const adopt = panel.getByRole('button', { name: '采纳为项目素材', exact: true }); await adopt.waitFor();
  assert.deepEqual(await f.engine.handle('project_get', { projectId: f.project.id }), f.project);
  const preview = panel.getByLabel('生成视频预览', { exact: true });
  await preview.evaluate(video => { video.currentTime = 1; });
  await page.waitForFunction(() => { const video = document.querySelector('[data-video-generation] video'); return video?.readyState >= 2 && !video.seeking; });
  assert.equal(await preview.evaluate(v => v.videoWidth === 1280 && v.videoHeight === 720 && v.duration === 5), true);
  await adopt.click(); await panel.getByRole('button', { name: '已导入项目', exact: true }).waitFor();
  const adopted = await f.engine.handle('project_get', { projectId: f.project.id }); assert.equal(adopted.assets.length, 1); assert.equal(adopted.clips.length, 0);
  await page.setViewportSize({ width: 390, height: 844 }); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
  assert.deepEqual(errors, []);
  if (process.env.EAC_FAL_EVIDENCE) {
    await page.screenshot({ path: join(process.env.EAC_FAL_EVIDENCE, 'fal-browser-mobile.png'), fullPage: true });
    await page.setViewportSize({ width: 1500, height: 1100 });
    await page.screenshot({ path: join(process.env.EAC_FAL_EVIDENCE, 'fal-browser-video.png'), fullPage: true });
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(process.env.EAC_FAL_EVIDENCE, 'fal-browser-receipt.json'), JSON.stringify({ at: new Date().toISOString(), cloud: false, provider: 'official-host deterministic Response fixture', selectedModels: [IMAGE_MODEL, VIDEO_MODEL], videoParams: f.requests.find(r => r.method === 'POST' && r.url.endsWith(VIDEO_MODEL)).body, imageAndVideoPreviewsDecoded: true, explicitAdoptionVerified: true, mobileWidth: 390, pageErrors: errors }, null, 2));
  }
  await context.close();
  f.done();
});

test('fal catalog rejects malformed cursors and endpoints, excess bytes, stalled pagination and timeout', async () => {
  const config = modelCatalogConfig({ imageApiBase: FAL_BASE }, 'image');
  for (const body of [
    { models: [{ endpoint_id: IMAGE_MODEL }], has_more: true },
    { models: [{ endpoint_id: IMAGE_MODEL }], has_more: true, next_cursor: 'bad\ncursor' },
    { models: [{ endpoint_id: 'fal-ai/../../stolen' }], has_more: false },
    { models: [{ endpoint_id: IMAGE_MODEL }], has_more: 'false' },
    { models: [], has_more: false, next_cursor: 'contradictory' },
  ]) await assert.rejects(refreshModelCatalog(config, { request: async () => json(body) }), /分页|ID/);
  await assert.rejects(refreshModelCatalog(config, { request: async () => json({ models: [{ endpoint_id: IMAGE_MODEL }], has_more: true, next_cursor: 'same' }) }), /未前进/);
  await assert.rejects(refreshModelCatalog(config, { request: async () => new Response('x', { headers: { 'content-length': String(2 * 1024 * 1024 + 1) } }) }), /大小限制/);
  const hanging = createServer(() => {});
  await new Promise(resolve => hanging.listen(0, '127.0.0.1', resolve));
  try {
    await assert.rejects(refreshModelCatalog(config, { timeoutMs: 10, request: async (_url, options) => fetch(`http://127.0.0.1:${hanging.address().port}`, options) }), /时限/);
  } finally { hanging.closeAllConnections(); await new Promise(resolve => hanging.close(resolve)); }
});

test('fal task errors, malformed responses and transport failures stay private and never retry submission', async () => {
  for (const response of [() => json({ private: 'provider-private' }, 401), () => json(null), () => json({ request_id: '../stolen' }), () => new Response('not JSON')]) {
    let requests = 0;
    await assert.rejects(generateFalMedia({ kind: 'image', params: imageParams, key: 'provider-private', signal: new AbortController().signal, request: async (_url, init) => { requests++; assert.equal(init.redirect, 'error'); return response(); } }));
    assert.equal(requests, 1);
  }
  const controller = new AbortController(); let requests = 0;
  await assert.rejects(generateFalMedia({ kind: 'video', params: videoParams, key: 'provider-private', signal: controller.signal, request: async (_url, { signal }) => {
    requests++; controller.abort(new Error('bounded local cancellation')); signal.throwIfAborted();
  } }), /bounded local cancellation/);
  assert.equal(requests, 1);
});
test('malformed fal pagination fails refresh and preserves the previous complete catalog', async t => {
  const f = await fixture(t);
  const good = await f.engine.handle('generation_models', { kind: 'image', action: 'refresh' });
  f.setFailure('bad-catalog');
  await assert.rejects(f.engine.handle('generation_models', { kind: 'image', action: 'refresh' }), /分页/);
  assert.deepEqual(await f.engine.handle('generation_models', { kind: 'image', action: 'list' }), good);
  await f.reopen();
  assert.deepEqual(await f.engine.handle('generation_models', { kind: 'image', action: 'list' }), good);
  f.done();
});
test('fal validates requested aspect, duration and square-pixel geometry from decoded media', async t => {
  const f = await fixture(t);
  for (const params of [{ size: '720p-9:16' }, { seconds: 10 }]) {
    const job = await finished(f.engine, (await submit(f, 'video', params)).id);
    assert.equal(job.status, 'failed'); assert.match(job.error, /比例与时长/);
    assert.deepEqual(await readdir(job.videoOutputDir), []);
  }
  const alteredPath = join(f.directory, 'non-square.mp4');
  const encoded = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', join(f.directory, 'video.mp4'), '-vf', 'setsar=2/1', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'copy', alteredPath], { windowsHide: true });
  assert.equal(encoded.status, 0, encoded.stderr?.toString());
  const bytes = await readFile(alteredPath); f.setDownload(() => new Response(bytes));
  const job = await finished(f.engine, (await submit(f, 'video')).id);
  assert.equal(job.status, 'failed'); assert.match(job.error, /比例与时长/);
  assert.deepEqual(await readdir(job.videoOutputDir), []);
  assert.deepEqual(await f.engine.handle('project_get', { projectId: f.project.id }), f.project);
  f.done();
});