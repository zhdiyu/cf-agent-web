// Optional real-browser regression: npm install --no-save --package-lock=false playwright
// BROWSER_EXECUTABLE may select an installed Chromium/Edge; PLAYWRIGHT_MODULE_PATH may
// point to a preinstalled Playwright entrypoint. No external services or credentials.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve, join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');
const { renderAppPage } = await import(process.argv[2] ? pathToFileURL(resolve(process.argv[2])).href : '../src/ui/html.js');
const base = process.argv[3] === 'embedded' ? '/agent' : '';
const writes = [], messages = [], errors = [];
let imageRecord = null;
const pictureBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAC0lEQVR42mNgQAcAABIAAeRVjecAAAAASUVORK5CYII=', 'base64');
let longHistory = false;
let settings = { model: 'auto', systemPrompt: '浏览器回归设置' };
let holdModelSave = false, pendingModelSave = null, modelSaveFail = false;
const modelConfigs = new Map([['s1', { model: 'auto', revision: 1 }], ['s2', { model: 'auto', revision: 1 }]]);

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost'), path = url.pathname;
  if (path === base + '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(renderAppPage({ basePath: base, embedded: Boolean(base) }));
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks);
  const body = raw.toString(), type = req.headers['content-type'] || '';
  const upload = type.startsWith('multipart/form-data') ? await new Response(raw, { headers: { 'Content-Type': type } }).formData() : null;
  if (req.method === 'POST' || req.method === 'PATCH') writes.push({ path, body, method: req.method, upload });
  const send = (data, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  if (path.endsWith('/api/session')) return send({ authed: true, hasPassword: true });
  if (path.endsWith('/api/state')) return send({
    embedded: Boolean(base), defaultModel: 'model-a',
    models: [{ id: 'model-a', kind: 'chat' }, { id: 'model-b', kind: 'chat' }, { id: 'embedding-only', kind: 'embedding' }],
    settings, defaults: {},
  });
  if (path.endsWith('/config')) {
    const id = path.split('/').at(-2);
    if (req.method === 'GET') return send({ config: modelConfigs.get(id) });
    if (modelSaveFail) return send({ error: { message: '模拟模型保存失败' } }, 503);
    const save = () => {
      const config = { model: JSON.parse(body).model, revision: modelConfigs.get(id).revision + 1 };
      modelConfigs.set(id, config);
      send({ config });
    };
    if (holdModelSave && id === 's1') { pendingModelSave = save; return; }
    return save();
  }
  if (path.endsWith('/api/settings')) { settings = { ...settings, ...JSON.parse(body).settings }; return send({ settings }); }
  if (path.endsWith('/api/sessions')) return send({ sessions: [
    { id: 's1', title: '浏览器回归会话', updated_at: Date.now() },
    ...(base ? [{ id: 's2', title: '另一个会话', updated_at: Date.now() }] : []),
  ] });
  if (path.endsWith('/imagefile')) {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Disposition': url.searchParams.get('download') === '1' ? 'attachment; filename="sample.png"' : 'inline' });
    return res.end(pictureBytes);
  }
  if (path.endsWith('/image')) {
    if (req.method === 'POST') {
      const record = upload ? { id: upload.get('id'), prompt: upload.get('prompt'), action: 'edit' } : JSON.parse(body);
      imageRecord = { ...record, status: 'ready', model: '测试生图模型', width: 2, height: 2 };
      return send({ image: { ...imageRecord, status: 'generating', model: '' } }, 202);
    }
    return send({ image: imageRecord });
  }
  if (path.endsWith('/messages')) {
    if (url.searchParams.has('before')) return send({ messages: [{ role: 'assistant', content: '更早历史\n'.repeat(30) }], has_more: false });
    if (imageRecord) return send({ messages: [{ role: 'image', image: imageRecord }] });
    return send(longHistory ? {
      messages: Array.from({ length: 30 }, (_, i) => ({ role: 'assistant', content: '历史消息 ' + (i + 1) + '\n' + '用于核验阅读位置。'.repeat(30) })),
      has_more: true, next_before: 101,
    } : { messages: [{ role: 'assistant', content: '你好。' }] });
  }
  if (path.endsWith('/tasks')) return send({ tasks: [] });
  if (path.endsWith('/approvals')) return send({ approvals: [] });
  if (path.endsWith('/usage')) return send({ usage: {} });
  if (path.endsWith('/message')) { messages.push({ send, body: JSON.parse(body) }); return; }
  if (path.endsWith('/stop')) return send({ ok: true });
  send({ ok: true });
});
const waitFor = async (condition) => {
  const deadline = Date.now() + 4000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for mock API request');
    await new Promise((r) => setTimeout(r, 10));
  }
};
let browser;
try {
  await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
  browser = await chromium.launch({ headless: true, executablePath: process.env.BROWSER_EXECUTABLE || undefined });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => { window.WebSocket = undefined; });
  await page.goto('http://127.0.0.1:' + server.address().port + base + '/');
  const input = page.getByRole('textbox', { name: '消息', exact: true });
  const sendButton = page.getByRole('button', { name: '发送消息', exact: true });
  await sendButton.waitFor();
  if (base) {
    const model = page.getByRole('combobox', { name: '模型', exact: true });
    await page.waitForFunction(() => !document.querySelector('#chatModel').disabled);
    assert.equal(await model.inputValue(), 'auto', 'auto must remain dynamic even with a gateway default alias');
    assert.deepEqual(await model.locator('option').evaluateAll((opts) => opts.map((el) => el.value)), ['', 'auto', 'model-a', 'model-b']);
    await input.fill('切换模型时保留的草稿');
    holdModelSave = true;
    await model.selectOption('model-b');
    await waitFor(() => pendingModelSave);
    assert.equal(await model.isDisabled(), true);
    assert.equal(await sendButton.isDisabled(), true);
    await input.press('Enter');
    assert.equal(messages.length, 0, 'Enter must not send with an unsaved model');
    assert.deepEqual(JSON.parse(writes.filter((r) => r.path.endsWith('/s1/config') && r.method === 'PATCH').at(-1).body), { model: 'model-b' });
    holdModelSave = false; pendingModelSave(); pendingModelSave = null;
    await page.waitForFunction(() => !document.querySelector('#chatModel').disabled);
    assert.equal(await model.inputValue(), 'model-b');
    assert.equal(await input.inputValue(), '切换模型时保留的草稿');
    assert.equal(await page.locator('#msglist').innerText(), '你好。');
    assert.deepEqual(settings, { model: 'auto', systemPrompt: '浏览器回归设置' }, 'session patch does not change global settings');
    modelSaveFail = true;
    await model.selectOption('model-a');
    await page.getByRole('status').filter({ hasText: '模拟模型保存失败' }).waitFor();
    assert.equal(await model.inputValue(), 'model-b', 'failed save reverts to the persisted model');
    assert.equal(await sendButton.isDisabled(), false);
    modelSaveFail = false;
    await model.selectOption('model-a');
    await page.waitForFunction(() => !document.querySelector('#chatModel').disabled);
    assert.equal(await model.inputValue(), 'model-a');
    assert.equal(await page.locator('#chatModelStatus').innerText(), '当前会话 · 下一轮生效');
    await page.reload(); await sendButton.waitFor();
    await page.waitForFunction(() => !document.querySelector('#chatModel').disabled);
    assert.equal(await model.inputValue(), 'model-a', 'model survives reload from persisted settings');
    // A pending change in A must not affect the selected model or controls in B.
    const choose = async (id) => {
      if (await page.locator('#sesscol').evaluate((el) => el.inert)) await page.locator('#sessRail').click();
      await page.locator('.sessitem[data-id="' + id + '"] .sess-select').click();
      await page.waitForFunction(() => !document.querySelector('#chatModel').disabled);
    };
    holdModelSave = true;
    await model.selectOption('model-b'); await waitFor(() => pendingModelSave);
    await choose('s2');
    assert.equal(await model.inputValue(), 'auto');
    await model.selectOption('model-a');
    await page.waitForFunction(() => !document.querySelector('#chatModel').disabled);
    const lateA = page.waitForResponse((res) => res.url().endsWith('/s1/config') && res.request().method() === 'PATCH');
    holdModelSave = false; pendingModelSave(); pendingModelSave = null; await lateA;
    assert.equal(await model.inputValue(), 'model-a', 'late save for A must not replace B’s independent model');
    assert.equal(await sendButton.isDisabled(), false);
    await choose('s1');
    assert.equal(await model.inputValue(), 'model-b');
    await page.locator('[data-tab="settings"]').click();
    await page.locator('#f_systemPrompt').fill('不能被迟到响应覆盖的设置草稿');
    assert.equal(await page.locator('#saveSet').isDisabled(), false);
    assert.equal(await page.locator('#f_systemPrompt').inputValue(), '不能被迟到响应覆盖的设置草稿');
    assert.equal(await page.locator('#f_model').count(), 0, 'embedded settings no longer duplicate the selector');
    assert.equal(await page.getByRole('heading', { name: '模型来源', exact: true }).count(), 0, 'embedded settings omit the model-source card');
    assert.equal(await page.locator('#openChatModels').count(), 0, 'model-source navigation button is removed');
    await page.locator('[data-tab="chat"]').click();
    await page.waitForFunction(() => !document.querySelector('#chatModel').disabled);
    assert.equal(await model.inputValue(), 'model-b');
  } else {
    assert.equal(await page.locator('#chatModelBar').isVisible(), false);
  }
  await input.fill('中文候选词');
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
  assert.equal(await input.inputValue(), '中文候选词');
  assert.equal(messages.length, 0, 'composition must not send');
  await input.press('Shift+Enter');
  assert.equal(messages.length, 0, 'Shift+Enter must only insert a newline');
  await input.fill('第一条消息');
  await input.press('Enter');
  await waitFor(() => messages.length === 1);
  assert.equal(await input.inputValue(), '');
  await page.getByRole('button', { name: '停止生成', exact: true }).waitFor();
  if (base) assert.equal(await page.locator('#chatModel').isDisabled(), true, 'busy turn locks model changes');
  await input.fill('下一条草稿');
  await input.press('Enter');
  assert.equal(messages.length, 1, 'Enter while busy must not send or stop');
  assert.equal(writes.filter((r) => r.path.endsWith('/stop')).length, 0);
  await page.getByRole('button', { name: '停止生成', exact: true }).click();
  await waitFor(() => writes.some((r) => r.path.endsWith('/stop')));
  assert.equal(await input.inputValue(), '下一条草稿');
  assert.equal(await page.getByRole('button', { name: '正在停止', exact: true }).isDisabled(), true);
  messages[0].send({ events: [{ type: 'busy', on: false }, { type: 'turn_done' }] });
  await sendButton.waitFor();
  await input.fill('空草稿停止');
  await sendButton.click();
  await waitFor(() => messages.length === 2);
  await page.getByRole('button', { name: '停止生成', exact: true }).click();
  await waitFor(() => writes.filter((r) => r.path.endsWith('/stop')).length === 2);
  messages[1].send({ error: { message: '模拟发送失败' } }, 503);
  await sendButton.waitFor();
  assert.equal(await input.inputValue(), '空草稿停止', 'failed send restores an untouched draft');
  longHistory = true;
  const streamPage = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  streamPage.on('pageerror', (e) => errors.push(e.message));
  await streamPage.addInitScript(() => {
    window.browserSockets = [];
    window.WebSocket = class {
      constructor() {
        this.readyState = 1; window.browserSockets.push(this);
        setTimeout(() => { if (this.onopen) this.onopen(); }, 0);
      }
      send() {}
      close() { this.readyState = 3; }
    };
  });
  await streamPage.goto('http://127.0.0.1:' + server.address().port + base + '/');
  await streamPage.getByRole('button', { name: '发送消息', exact: true }).waitFor();
  const box = streamPage.locator('#msgs');
  const emit = (event) => streamPage.evaluate((event) => window.browserSockets.at(-1).onmessage({ data: JSON.stringify(event) }), event);
  const paint = () => streamPage.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await box.evaluate((el) => { el.scrollTop = 250; });
  const latest = streamPage.getByRole('button', { name: '回到最新消息', exact: true });
  await latest.waitFor();
  const latestBounds = await latest.boundingBox(), composerBounds = await streamPage.locator('.composer').boundingBox();
  assert.ok(composerBounds.y - latestBounds.y - latestBounds.height >= 8 && composerBounds.y - latestBounds.y - latestBounds.height <= 24, 'latest action stays just above the composer');
  assert.ok(latestBounds.width < 400, 'latest action must not stretch across the message column');
  const readingTop = await box.evaluate((el) => el.scrollTop);
  await emit({ type: 'delta', text: '# 新回答\n\n' + '流式输出\n'.repeat(80) }); await paint();
  assert.ok(Math.abs(await box.evaluate((el) => el.scrollTop) - readingTop) <= 1, 'stream must preserve history reading position');
  await emit({ type: 'turn_done' }); await paint();
  assert.ok(Math.abs(await box.evaluate((el) => el.scrollTop) - readingTop) <= 1, 'Markdown conversion must preserve history reading position');
  await latest.click(); await paint();
  assert.equal(await latest.isVisible(), false);
  assert.ok(await box.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop <= 1), 'latest action must reach bottom');
  await emit({ type: 'delta', text: '继续跟随\n'.repeat(30) });
  await emit({ type: 'turn_done' }); await paint();
  assert.ok(await box.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop <= 1), 'following must survive Markdown height changes');
  await box.evaluate((el) => { el.scrollTop = 0; }); await latest.waitFor();
  const first = streamPage.locator('.msg').first();
  const beforeOlder = (await first.boundingBox()).y;
  await streamPage.getByRole('button', { name: '加载更早消息', exact: true }).click();
  await streamPage.getByRole('button', { name: '加载更早消息', exact: true }).waitFor({ state: 'hidden' });
  await paint();
  // first locator now matches inserted content; locate the original first message instead.
  const original = streamPage.locator('.msg').filter({ hasText: /^历史消息 1\n/ }).first();
  assert.ok(Math.abs((await original.boundingBox()).y - beforeOlder) <= 2, 'older history must preserve the current message position');
  for (const width of [320, 390, 768, 840, 841, 1024, 1280, 1440]) {
    await streamPage.setViewportSize({ width, height: 820 }); await paint();
    assert.ok(await streamPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no page overflow at ' + width);
    const composer = await streamPage.locator('.composer').boundingBox();
    assert.ok(composer.y + composer.height <= 821, 'composer fits viewport at ' + width);
    if (base) {
      const modelBounds = await streamPage.locator('#chatModel').boundingBox();
      assert.ok(modelBounds.x >= 0 && modelBounds.x + modelBounds.width <= width && modelBounds.height >= 44, 'model selector fits viewport and touch target at ' + width);
    }
    if (width <= 840) {
      await streamPage.getByRole('button', { name: '打开菜单', exact: true }).click();
      assert.equal(await streamPage.evaluate(() => document.activeElement.id), 'navClose', 'drawer focus at ' + width + ': ' + await streamPage.evaluate(() => JSON.stringify({open: document.body.classList.contains('nav-open'), visibility: getComputedStyle(document.querySelector('#agentNav')).visibility})));
      assert.ok(await streamPage.locator('main').evaluate((el) => el.inert));
      const controls = streamPage.locator('#agentNav button:visible');
      await controls.last().focus(); await streamPage.keyboard.press('Tab');
      assert.equal(await streamPage.evaluate(() => document.activeElement.id), 'navClose', 'Tab must stay inside mobile drawer');
      await streamPage.keyboard.press('Escape');
      assert.equal(await streamPage.evaluate(() => document.activeElement.id), 'menuBtn');
      assert.equal(await streamPage.locator('main').evaluate((el) => el.inert), false);
      await streamPage.locator('#agentNav').waitFor({ state: 'hidden' });
    }
    if (process.env.BROWSER_OUTPUT_DIR && [320, 390, 1280].includes(width)) {
      await mkdir(process.env.BROWSER_OUTPUT_DIR, { recursive: true });
      await streamPage.screenshot({ path: join(process.env.BROWSER_OUTPUT_DIR, 'agent' + (base ? '-embedded' : '') + '-' + width + '.png'), fullPage: true });
    }
  }
  await streamPage.setViewportSize({ width: 390, height: 820 }); await paint();
  await streamPage.getByRole('button', { name: '打开菜单', exact: true }).click();
  await streamPage.setViewportSize({ width: 390, height: 500 }); await paint();
  assert.equal(await streamPage.locator('main').evaluate((el) => el.inert), true, 'same-breakpoint resize must not unexpectedly dismiss the menu');
  await streamPage.keyboard.press('Escape');
  await streamPage.getByRole('textbox', { name: '消息', exact: true }).focus();
  await streamPage.setViewportSize({ width: 390, height: 420 }); await paint();
  const compactSend = await streamPage.locator('#sendBtn').boundingBox();
  assert.ok(compactSend.y + compactSend.height <= 421, 'send action stays inside a resized visible viewport');
  assert.ok(await streamPage.locator('#input').evaluate((el) => parseFloat(getComputedStyle(el).outlineWidth) >= 2), 'keyboard focus remains visible on the composer');
  assert.ok(compactSend.width >= 44 && compactSend.height >= 44, 'primary touch target stays usable');
  await streamPage.setViewportSize({ width: 840, height: 390 }); await paint();
  assert.ok(await streamPage.locator('#msgs').evaluate((el) => el.clientHeight > 60), 'landscape retains a usable message area');
  await streamPage.emulateMedia({ reducedMotion: 'reduce' });
  if (await streamPage.evaluate(() => document.documentElement.dataset.theme !== 'dark')) await streamPage.locator('#themeBtn').click();
  assert.equal(await streamPage.evaluate(() => document.documentElement.dataset.theme), 'dark');
  if (process.env.BROWSER_OUTPUT_DIR) {
    await streamPage.setViewportSize({ width: 390, height: 820 }); await paint();
    await streamPage.screenshot({ path: join(process.env.BROWSER_OUTPUT_DIR, 'agent' + (base ? '-embedded' : '') + '-dark-390.png'), fullPage: true });
  }
  assert.equal(await streamPage.locator('#sendBtn').evaluate((el) => getComputedStyle(el).animationName), 'none');
  await streamPage.close();
  const imagePage = await browser.newPage({ viewport: { width: 390, height: 820 }, acceptDownloads: true });
  imagePage.on('pageerror', (error) => errors.push(error.message));
  await imagePage.goto('http://127.0.0.1:' + server.address().port + base + '/');
  await imagePage.locator('#input').fill('聊天草稿保持原样');
  await imagePage.getByRole('button', { name: '生图', exact: true }).click();
  const imageDialog = imagePage.getByRole('dialog', { name: '生成图片' });
  await imageDialog.getByRole('textbox', { name: '图片提示词' }).fill('雨后的上海弄堂');
  assert.equal(await imageDialog.locator('#pictureModel').inputValue(), '');
  assert.ok(await imageDialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  await imageDialog.getByRole('button', { name: '生成图片', exact: true }).click();
  await imagePage.getByText('正在生成…', { exact: true }).waitFor();
  const previewImage = imagePage.getByRole('button', { name: '预览生成的图片', exact: true });
  await previewImage.waitFor();
  assert.equal(await imagePage.locator('#input').inputValue(), '聊天草稿保持原样');
  const posted = writes.filter(item => item.path.endsWith('/image'));
  assert.equal(posted.length, 1);
  assert.equal(JSON.parse(posted[0].body).model, undefined);
  assert.equal(JSON.parse(posted[0].body).prompt, '雨后的上海弄堂');
  await previewImage.click();
  const previewDialog = imagePage.getByRole('dialog', { name: '预览生成的图片' });
  await previewDialog.getByRole('img').waitFor();
  const download = imagePage.waitForEvent('download');
  await previewDialog.getByRole('link', { name: '下载 PNG' }).click();
  assert.equal((await download).suggestedFilename(), 'sample.png');
  await imagePage.reload();
  await previewImage.waitFor();
  assert.equal(writes.filter(item => item.path.endsWith('/image')).length, 1);
  await imagePage.getByRole('button', { name: '生图', exact: true }).click();
  const drop = imageDialog.locator('#pictureDrop');
  const transfer = await imagePage.evaluateHandle(bytes => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(bytes)], 'reference.png', { type: 'image/png' }));
    return transfer;
  }, [...pictureBytes]);
  await drop.dispatchEvent('dragenter', { dataTransfer: transfer });
  assert.ok(await drop.evaluate(el => el.classList.contains('drag-over')));
  await drop.dispatchEvent('drop', { dataTransfer: transfer });
  await imageDialog.getByRole('img', { name: '原图预览' }).waitFor();
  assert.ok(await imageDialog.locator('#pictureSourcePreview').evaluate(el => el.complete ? el.naturalWidth > 0 : el.src.startsWith('blob:')));
  await imageDialog.getByRole('button', { name: '清除原图' }).click();
  await imageDialog.getByRole('button', { name: '生成图片', exact: true }).waitFor();
  await imageDialog.locator('#pictureFile').setInputFiles({ name: 'invalid.txt', mimeType: 'text/plain', buffer: Buffer.from('not a picture') });
  await imageDialog.getByText('请选择 PNG、JPEG 或 WebP 图片。', { exact: true }).waitFor();
  await imageDialog.locator('#pictureFile').setInputFiles({ name: 'reference.png', mimeType: 'image/png', buffer: pictureBytes });
  await imageDialog.getByRole('textbox', { name: '图片提示词' }).fill('换成雪夜');
  await imageDialog.getByRole('button', { name: '修改图片', exact: true }).click();
  await imagePage.getByText('正在修图…', { exact: true }).waitFor();
  const edits = writes.filter(item => item.path.endsWith('/image') && item.upload);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].upload.get('prompt'), '换成雪夜');
  assert.equal(edits[0].upload.get('model'), null);
  assert.deepEqual(Buffer.from(await edits[0].upload.get('image').arrayBuffer()), pictureBytes);
  await imagePage.getByText('修图', { exact: true }).waitFor();
  assert.ok(await imagePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await imagePage.close();
  assert.deepEqual(errors, []);
  console.log('PASS: browser per-session model switching, persistence, save failure recovery, draft preservation, composition, Enter/Shift+Enter, pending send, draft preservation, empty-draft stop, failure recovery, streaming scroll, Markdown anchoring older-history pagination, viewport layout, drawer focus, dark theme and reduced motion' + (base ? ' (embedded)' : ''));
} finally {
  if (browser) await browser.close();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
}
