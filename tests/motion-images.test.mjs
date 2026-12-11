import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright';
import { createEngine } from '../src/engine.mjs';
import { startServer } from '../src/server.mjs';
import { browserLaunchOptions } from '../src/browser.mjs';
import { createMotionComposition, createMotionLayer, motionFromHtml, replaceMotionImage } from '../src/motion-composition.mjs';
import { createRemoteEngine, createToolRegistrations } from '../plugin/host.mjs';
import { toolDefinitions } from '../src/tools.mjs';
import { mcpRoute } from '../src/mcp.mjs';

async function fixture(t, handler) {
  const directory = await mkdtemp(join(tmpdir(), 'eac-image-candidates-'));
  const images = [];
  for (const color of ['red', 'blue']) {
    const path = join(directory, `${color}.png`);
    const process = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', `color=${color}:s=64x64`, '-frames:v', '1', path], { windowsHide: true });
    assert.equal(process.status, 0, process.stderr?.toString());
    images.push(await readFile(path));
  }
  const requests = [];
  const provider = http.createServer(async (request, response) => {
    const body = [];
    for await (const chunk of request) body.push(chunk);
    const record = { path: request.url, authorization: request.headers.authorization, body: body.length ? JSON.parse(Buffer.concat(body)) : null };
    requests.push(record);
    if (handler) return handler({ request, response, record, images, provider });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ data: Array.from({ length: record.body.n }, (_, n) => ({ b64_json: images[n % 2].toString('base64') })) }));
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  let engine = await createEngine({ dataDir: join(directory, 'data') });
  const project = await engine.handle('design_project_create', { title: 'Image candidates fixture', kind: 'motion' });
  const composition = createMotionComposition();
  composition.layers = [{ ...createMotionLayer('image', composition, 'picture'), name: '原图片', src: `data:image/png;base64,${images[0].toString('base64')}`,
    start: 0.5, duration: 4, x: 51, y: 72, width: 300, height: 220, rotation: 13, opacity: 0.8,
    keyframes: { x: [{ time: 0, value: 51, easing: 'ease-in' }, { time: 2, value: 200, easing: 'linear' }], opacity: [{ time: 0, value: 0, easing: 'linear' }, { time: 0.4, value: 0.8, easing: 'linear' }] } },
  createMotionLayer('text', composition, 'title')];
  const artifact = await engine.handle('motion_composition', { action: 'save', projectId: project.id, name: 'motion.html', revision: 0, composition });
  const base = `http://127.0.0.1:${provider.address().port}/v1`;
  await engine.settingsUpdate({ imageApiBase: base, imageModel: 'fixture-images', imageApiKey: 'fixture-image-secret' });
  let app, browser, passed = false;
  t.after(async () => {
    await browser?.close(); await app?.close(); await engine.close();
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    if (passed) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    else console.error(`Retained image candidate failure: ${directory}`);
  });
  return { directory, images, project, composition, artifact, requests, base,
    get engine() { return engine; },
    async app() { app = await startServer({ engine, port: 0 }); return app; },
    async browser() { browser = await chromium.launch(browserLaunchOptions(chromium)); return browser; },
    async reopen() { await app?.close(); app = null; await engine.close(); engine = await createEngine({ dataDir: join(directory, 'data') }); },
    done() { passed = true; } };
}
async function finished(engine, id) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const job = await engine.handle('job_status', { jobId: id });
    if (!['queued', 'running'].includes(job.status)) return job;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('Image job did not settle');
}
const submit = (f, params = {}) => f.engine.handle('job_submit', { projectId: f.project.id, type: 'image-generate', params: { prompt: 'Fixture image request', count: 2, ...params } });

test('image candidates use the real queue, HTTP, raster decoding, project ownership and persisted history', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const app = await f.app();
  const original = await f.engine.designStore.readContent(f.artifact.id);
  const proxy = createRemoteEngine(app.url);
  const queued = await proxy.handle('job_submit', { projectId: f.project.id, type: 'image-generate', params: { prompt: 'Blue poster', count: 2, apiKey: 'must-not-persist' } });
  const job = await finished(f.engine, queued.id);
  assert.equal(job.status, 'completed', job.error);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].path, '/v1/images/generations');
  assert.equal(f.requests[0].authorization, 'Bearer fixture-image-secret');
  assert.deepEqual(f.requests[0].body, { model: 'fixture-images', prompt: 'Blue poster', n: 2, size: '1024x1024' });
  assert.deepEqual(await f.engine.designStore.readContent(f.artifact.id), original, 'generation is not acceptance');
  const tool = createToolRegistrations(f.engine, toolDefinitions).find(item => item.name === 'eac_motion_images');
  assert.equal(tool.isConcurrencySafe(), true);
  const native = await tool.execute({ action: 'list', projectId: f.project.id });
  const remote = await proxy.handle('motion_images', { action: 'list', projectId: f.project.id });
  assert.deepEqual(remote, native);
  assert.equal(native.jobs[0].result.candidates.length, 2);
  assert.ok(!JSON.stringify(native).includes('fixture-image-secret'));
  assert.ok(!JSON.stringify(native).includes('must-not-persist'));
  const candidate = job.result.candidates[1];
  const read = await proxy.handle('motion_images', { action: 'read', projectId: f.project.id, candidateId: candidate.id });
  assert.equal(read.src, `data:image/png;base64,${f.images[1].toString('base64')}`);
  assert.equal(candidate.width, 64); assert.equal(candidate.height, 64);
  const file = await fetch(`${app.url}/api/files?path=${encodeURIComponent(candidate.path)}`);
  assert.equal(file.status, 200); assert.deepEqual(Buffer.from(await file.arrayBuffer()), f.images[1]);
  const other = await f.engine.handle('design_project_create', { title: 'Other project', kind: 'motion' });
  await assert.rejects(proxy.handle('motion_images', { action: 'read', projectId: other.id, candidateId: candidate.id }), /不属于|不存在/);
  const generic = await fetch(`${app.url}/api/tools/motion_images`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'list', projectId: f.project.id }) });
  assert.equal(generic.status, 404, 'generic mutation/read whitelist stays explicit');
  assert.deepEqual(mcpRoute('motion_images', { action: 'read', projectId: 'p /1', candidateId: 'c /2' }), ['GET', '/api/design/projects/p%20%2F1/images/c%20%2F2']);
  assert.throws(() => mcpRoute('motion_images', { action: 'delete' }), /list.*read/);
  assert.throws(() => proxy.handle('motion_images', { action: 'delete' }), /list.*read/);
  const updated = replaceMotionImage(f.composition, 'picture', read.src);
  assert.deepEqual({ ...updated.layers[0], src: f.composition.layers[0].src }, f.composition.layers[0]);
  assert.deepEqual(updated.layers[1], f.composition.layers[1]);
  const saved = await proxy.handle('motion_composition', { action: 'save', projectId: f.project.id, name: 'motion.html', revision: 1, composition: updated });
  assert.equal(saved.revision, 2);
  await assert.rejects(proxy.handle('motion_composition', { action: 'save', projectId: f.project.id, name: 'motion.html', revision: 1, composition: updated }), /其他保存更新/);
  assert.equal((await f.engine.designStore.readContent(f.artifact.id, 1)).content, original.content);
  await f.reopen();
  assert.equal((await f.engine.handle('motion_images', { action: 'list', projectId: f.project.id })).jobs[0].status, 'completed');
  assert.equal((await f.engine.handle('motion_images', { action: 'read', projectId: f.project.id, candidateId: candidate.id })).src, read.src);
  assert.equal((await f.engine.state({ includeTemplates: false })).settings.imageApiKeyConfigured, true);
  await writeFile(candidate.path, f.images[0]);
  await assert.rejects(f.engine.handle('motion_images', { action: 'read', projectId: f.project.id, candidateId: candidate.id }), /已变化/);
  assert.equal((await f.engine.designStore.readContent(f.artifact.id)).revision, 2, 'candidate tampering cannot mutate the saved source');
  f.done();
});

test('URL image responses download without forwarding provider credentials', { timeout: 30000 }, async t => {
  const f = await fixture(t, ({ response, record, images, provider }) => {
    response.writeHead(200, { 'content-type': record.path === '/image.png?signature=fixture' ? 'image/png' : 'application/json' });
    response.end(record.path === '/image.png?signature=fixture' ? images[1] : JSON.stringify({ data: [{ url: `http://127.0.0.1:${provider.address().port}/image.png?signature=fixture` }] }));
  });
  const job = await finished(f.engine, (await submit(f, { count: 1 })).id);
  assert.equal(job.status, 'completed', job.error);
  assert.equal(f.requests[1].authorization, undefined);
  assert.equal(job.result.candidates.length, 1);
  f.done();
});

test('provider errors and malformed batches fail visibly, preserve revisions and publish no partial candidates', { timeout: 30000 }, async t => {
  let failHttp = true;
  const f = await fixture(t, ({ response, images }) => {
    response.writeHead(failHttp ? 401 : 200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(failHttp ? { error: 'fixture-image-secret reflected by provider' } : { data: [{ b64_json: images[0].toString('base64') }, { b64_json: Buffer.from('invalid image').toString('base64') }] }));
  });
  const failed = await finished(f.engine, (await submit(f)).id);
  assert.equal(failed.status, 'failed'); assert.match(failed.error, /HTTP 401/);
  assert.ok(!JSON.stringify(await f.engine.state({ includeTemplates: false })).includes('fixture-image-secret'));
  failHttp = false;
  const invalid = await finished(f.engine, (await submit(f)).id);
  assert.equal(invalid.status, 'failed'); assert.match(invalid.error, /PNG|JPEG|WebP/);
  assert.deepEqual(await readdir(join(f.engine.store.state.settings.outputRoot, f.project.id, invalid.id, 'images')), []);
  assert.equal((await f.engine.designStore.readContent(f.artifact.id)).revision, 1);
  assert.throws(() => replaceMotionImage({ ...f.composition, layers: f.composition.layers.map(layer => ({ ...layer, locked: true })) }, 'picture', 'data:image/png;base64,YQ=='), /解锁/);
  assert.throws(() => replaceMotionImage(f.composition, 'title', 'data:image/png;base64,YQ=='), /图片图层/);
  f.done();
});

test('cancelling an active image response aborts the HTTP stream and cleans its private stage', { timeout: 30000 }, async t => {
  const started = Promise.withResolvers(), closed = Promise.withResolvers();
  const f = await fixture(t, ({ response }) => {
    response.on('close', () => closed.resolve());
    response.writeHead(200, { 'content-type': 'application/json' }); response.write('{"data":['); started.resolve();
  });
  const queued = await submit(f);
  await started.promise;
  await f.engine.handle('job_cancel', { jobId: queued.id });
  const cancelled = await finished(f.engine, queued.id);
  assert.equal(cancelled.status, 'cancelled'); assert.equal(cancelled.result, undefined);
  await closed.promise;
  assert.deepEqual(await readdir(join(f.engine.store.state.settings.outputRoot, f.project.id, queued.id, 'images')), []);
  assert.equal((await f.engine.designStore.readContent(f.artifact.id)).revision, 1);
  f.done();
});

test('image settings remain write-only, validate atomically and reject unavailable generation before queuing', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const original = { ...f.engine.store.state.settings };
  await assert.rejects(f.engine.settingsUpdate({ imageApiBase: 'https://key:secret@example.com/v1', quality: 'draft' }), /凭据/);
  assert.deepEqual(f.engine.store.state.settings, original);
  await assert.rejects(f.engine.settingsUpdate({ imageApiBase: 'https://example.com/v1?key=secret' }), /查询参数/);
  await assert.rejects(f.engine.settingsUpdate({ imageApiBase: 'http://example.com/v1' }), /HTTPS/);
  await assert.rejects(f.engine.settingsUpdate({ imageApiKey: 42 }), /无效设置/);
  await assert.rejects(submit(f, { count: 5 }), /1 至 4/);
  await assert.rejects(submit(f, { prompt: '' }), /描述/);
  await assert.rejects(submit(f, { size: '8192x8192' }), /尺寸/);
  await f.engine.settingsUpdate({ imageApiBase: '', imageApiKey: '' });
  assert.equal((await f.engine.settingsUpdate({})).imageApiKeyConfigured, false);
  await assert.rejects(submit(f), /设置/);
  assert.equal(f.engine.store.state.jobs.length, 0);
  assert.equal(f.requests.length, 0);
  f.done();
});

test('real browser previews and adopts image candidates with undo, draft reload, immutable save and preserved animation', { timeout: 90000 }, async t => {
  const f = await fixture(t);
  const app = await f.app(), browser = await f.browser();
  const page = await browser.newPage({ viewport: { width: 1500, height: 1200 } });
  const errors = []; page.on('pageerror', failure => errors.push(failure.message));
  page.setDefaultTimeout(10000);
  const url = `${app.url}/?view=design&panel=motion&project=${f.project.id}&artifact=${f.artifact.id}`;
  await page.goto(`${app.url}/?view=settings`);
  const imageKey = page.getByLabel('图像 API Key', { exact: true });
  await imageKey.waitFor();
  assert.equal(await imageKey.getAttribute('type'), 'password');
  assert.equal(await imageKey.inputValue(), '', 'configured image keys never populate the browser');
  await page.getByLabel('图像 API 地址', { exact: true }).fill(f.base);
  await page.getByLabel('图像模型', { exact: true }).fill('browser-fixture-images');
  await imageKey.fill('browser-image-secret');
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await page.getByText('配置与服务保持同步', { exact: true }).waitFor();
  assert.equal(await imageKey.inputValue(), '');
  assert.equal(f.engine.store.state.settings.imageModel, 'browser-fixture-images');
  await page.goto(url);
  await page.locator('.me-layer-name').filter({ hasText: '原图片' }).click();
  await page.getByRole('button', { name: '图像候选', exact: true }).click();
  await page.getByRole('textbox', { name: '图像生成描述' }).fill('A blue poster candidate');
  await page.getByRole('button', { name: '生成图像候选', exact: true }).click();
  await page.locator('[data-image-candidate]').nth(1).waitFor();
  assert.equal(f.requests[0].authorization, 'Bearer browser-image-secret');
  assert.equal(f.requests[0].body.model, 'browser-fixture-images');
  const candidate = page.locator('[data-image-candidate]').nth(1);
  await page.waitForFunction(() => [...document.querySelectorAll('[data-image-candidate] img')].length === 2 && [...document.querySelectorAll('[data-image-candidate] img')].every(image => image.complete && image.naturalWidth === 64));
  await candidate.getByRole('button', { name: '预览候选 2', exact: true }).click();
  await page.getByRole('figure', { name: '候选预览', exact: true }).waitFor();
  assert.equal(await page.locator('[data-layer-id="picture"] img').getAttribute('src'), f.composition.layers[0].src);
  assert.equal((await f.engine.designStore.readContent(f.artifact.id)).revision, 1);
  await page.getByRole('button', { name: '关闭候选预览', exact: true }).click();
  await candidate.getByRole('button', { name: '替换所选图片', exact: true }).click();
  const blue = `data:image/png;base64,${f.images[1].toString('base64')}`;
  await page.waitForFunction(src => document.querySelector('[data-layer-id="picture"] img')?.src === src, blue);
  const draftKey = `eac:motion-draft:${f.project.id}:${f.artifact.id}`;
  await page.waitForFunction(key => sessionStorage.getItem(key)?.includes('data:image/png'), draftKey);
  const adopted = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)).composition, draftKey);
  assert.equal(adopted.layers[0].src, blue);
  assert.deepEqual({ ...adopted.layers[0], src: f.composition.layers[0].src }, f.composition.layers[0]);
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  assert.equal(await page.locator('[data-layer-id="picture"] img').getAttribute('src'), f.composition.layers[0].src);
  await page.getByRole('button', { name: '重做', exact: true }).click();
  page.on('dialog', dialog => dialog.accept());
  await page.reload();
  await page.waitForFunction(src => document.querySelector('[data-layer-id="picture"] img')?.src === src, blue);
  await page.getByRole('button', { name: '图像候选', exact: true }).click();
  await page.locator('[data-image-candidate]').nth(1).waitFor();
  assert.equal(await page.locator('[data-image-candidate]').count(), 2);
  await page.getByRole('button', { name: '保存动效', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.me-toolbar [role=status]')?.textContent === 'v2');
  const saved = await f.engine.designStore.readContent(f.artifact.id);
  const composition = motionFromHtml(saved.content);
  assert.equal(composition.layers[0].src, blue);
  assert.deepEqual({ ...composition.layers[0], src: f.composition.layers[0].src }, f.composition.layers[0]);
  assert.equal(motionFromHtml((await f.engine.designStore.readContent(f.artifact.id, 1)).content).layers[0].src, f.composition.layers[0].src);
  await page.locator('.me-layer-name').filter({ hasText: '原图片' }).click();
  await page.getByRole('button', { name: '锁定 原图片', exact: true }).click();
  assert.equal(await page.locator('[data-image-candidate]').nth(1).getByRole('button', { name: '替换所选图片', exact: true }).isDisabled(), true);
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 1100 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(errors, []);
  if (process.env.EAC_IMAGE_EVIDENCE) {
    await mkdir(process.env.EAC_IMAGE_EVIDENCE, { recursive: true });
    await page.screenshot({ path: join(process.env.EAC_IMAGE_EVIDENCE, 'candidate-mobile.png'), fullPage: true });
    await page.setViewportSize({ width: 1500, height: 1200 });
    await page.screenshot({ path: join(process.env.EAC_IMAGE_EVIDENCE, 'candidate-desktop.png'), fullPage: true });
    await writeFile(join(process.env.EAC_IMAGE_EVIDENCE, 'browser-receipt.json'), JSON.stringify({ fixtureProvider: true, cloudModelInvoked: false, generatedCandidates: 2,
      settingsThroughUi: true, secretWriteOnly: true, previewKeptOriginal: true, animationAndTimingPreserved: true, undoRedo: true, draftReload: true, savedRevision: saved.revision, oldRevisionRetained: true,
      lockedLayerProtected: true, mobileNoOverflow: true, pageErrors: errors, providerRequests: f.requests.length }, null, 2));
  }
  f.done();
});
