// Optional wire-level test. Uses real workerd DO SQLite, D1 and R2, and a loopback-only upstream.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAC0lEQVR42mNgQAcAABIAAeRVjecAAAAASUVORK5CYII=';
const key = 'local-only-agent-image-key', password = 'local-only-agent-password';
const calls = [];
let failUpstream = false, hold;
const mock = createServer(async (req, res) => {
  const chunks = []; for await (const part of req) chunks.push(part);
  const raw = Buffer.concat(chunks), type = req.headers['content-type'];
  let body, original;
  if (type.startsWith('multipart/form-data')) {
    const form = await new Response(raw, { headers: { 'Content-Type': type } }).formData();
    original = Buffer.from(await form.get('image').arrayBuffer()).toString('base64');
    body = Object.fromEntries([...form].filter(([field]) => field !== 'image'));
  } else body = JSON.parse(raw.toString());
  calls.push({ url: req.url, auth: req.headers.authorization, body, original });
  if (hold) await hold;
  res.writeHead(failUpstream ? 502 : 200, { 'Content-Type': 'application/json', 'X-Gateway-Model': 'remote-image' });
  res.end(JSON.stringify(failUpstream ? { error: { message: key } } : req.url === '/v1/responses'
    ? { created_at: 7, status: 'completed', output: [{ type: 'image_generation_call', status: 'completed', result: png }] }
    : { created: 7, data: [{ b64_json: png }] }));
});
await new Promise((done, reject) => { mock.once('error', reject); mock.listen(0, '127.0.0.1', done); });
const remote = 'http://127.0.0.1:' + mock.address().port + '/v1';
try {
  for (const embedded of [false, true]) {
    calls.length = 0;
    const base = embedded ? '/agent' : '';
    const scriptPath = new URL(embedded ? '../../cf-llm-gateway/src/combined.js' : '../src/index.js', import.meta.url).pathname;
    const modulesRoot = dirname(scriptPath);
    const rest = (await readdir(modulesRoot, { recursive: true })).filter(name => name.endsWith('.js')).map(name => join(modulesRoot, name)).filter(path => path !== scriptPath);
    const modules = [scriptPath, ...rest].map(path => ({ type: 'ESModule', path }));
    const mf = new Miniflare(convertV4MiniflareOptions({ name: 'agent-workspace-images', modules, modulesRoot,
      compatibilityDate: '2026-07-01', durableObjects: { SESSIONS: { className: 'AgentSession', useSQLite: true } },
      d1Databases: { DB: 'image-test-db' }, r2Buckets: ['WORKSPACE'], ...(embedded ? { kvNamespaces: ['KV'] } : {}),
      bindings: { admin_password: password, SILENCE_ERRORS: '1' }, cf: false, telemetry: { enabled: false } }));
    try {
      const db = await mf.getD1Database('DB');
      for (const file of ['0001_init.sql', '0002_settings.sql', '0004_file_versions.sql']) {
        const sql = (await readFile(new URL('../migrations/' + file, import.meta.url), 'utf8')).replace(/^\s*--.*$/gm, '');
        await db.batch(sql.split(';').filter(part => part.trim()).map(part => db.prepare(part.trim())));
      }
      const bucket = await mf.getR2Bucket('WORKSPACE');
      if (embedded) {
        const kv = await mf.getKVNamespace('KV');
        await kv.put('gw:config', JSON.stringify({ providers: [{ id: 'provider', baseUrl: remote, name: 'loopback', apiKey: key },
          { id: 'responses', baseUrl: remote, name: 'loopback-responses', apiKey: key, protocol: 'responses' }],
          models: [{ id: 'first', alias: 'first-image', model: 'first-upstream', kind: 'image', providerId: 'provider' },
            { id: 'selected', alias: 'selected-image', model: 'selected-upstream', kind: 'image', providerId: 'provider' },
            { id: 'responses-image', alias: 'responses-picture', model: 'responses-main', imageToolModel: 'picture-tool', kind: 'image', providerId: 'responses' }],
          settings: { imageModelId: 'selected', trackUsage: false }, defaultModel: '' }));
      }
      let cookie = '';
      const send = (path, { method = 'GET', body, headers = {} } = {}) => mf.dispatchFetch('http://localhost' + base + '/api/' + path, {
        method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const login = await send('login', { method: 'POST', body: { password } });
      assert.equal(login.status, 200); cookie = login.headers.get('Set-Cookie').split(';')[0];
      if (!embedded) assert.equal((await send('settings', { method: 'POST', body: { settings: { gatewayBaseUrl: remote, gatewayKey: key, model: 'chat-only' } } })).status, 200);
      const make = async () => (await (await send('sessions', { method: 'POST', body: {} })).json()).id;
      const sid = await make(), other = await make();
      const path = 'sessions/' + sid + '/image', uuid = crypto.randomUUID();
      const body = { id: uuid, prompt: '雨后的弄堂' };
      const post = (data = body, p = path) => send(p, { method: 'POST', body: data });
      const status = async (id = uuid) => (await (await send(path + '?id=' + id)).json()).image;
      const wait = async (id = uuid) => {
        for (let i = 0; i < 100; i++) {
          const image = await status(id);
          if (image && !['saving', 'generating'].includes(image.status)) return image;
          await new Promise(done => setTimeout(done, 20));
        }
        throw new Error('Timed out waiting for the image status');
      };
      assert.equal((await post(body, 'sessions/unknown/image')).status, 404);
      assert.equal((await send(path, { method: 'POST', body, headers: { Origin: 'https://cross-site.invalid' } })).status, 403);
      assert.equal(calls.length, 0);
      let release; hold = new Promise(done => { release = done; });
      const started = await post(); assert.equal(started.status, 202, await started.clone().text());
      assert.equal((await started.json()).image.status, 'generating');
      assert.equal((await post()).status, 200, 'duplicate returns existing job');
      assert.equal((await post({ ...body, id: crypto.randomUUID() })).status, 409, 'one image at a time');
      assert.equal((await send('sessions/' + sid + '/reset', { method: 'POST' })).status, 409);
      assert.equal((await send('sessions/' + sid, { method: 'DELETE' })).status, 409);
      release(); hold = null;
      const image = await wait(); assert.equal(image.status, 'ready', JSON.stringify(image));
      assert.equal(image.width, 2); assert.equal(image.height, 2);
      assert.equal(image.model, embedded ? 'selected-image' : 'remote-image');
      assert.equal(calls.length, 1); assert.equal(calls[0].url, '/v1/images/generations'); assert.equal(calls[0].auth, 'Bearer ' + key);
      assert.deepEqual(calls[0].body, embedded ? { model: 'selected-upstream', prompt: body.prompt, n: 1, output_format: 'png' } : { prompt: body.prompt });
      const history = await (await send('sessions/' + sid + '/messages')).text();
      assert.ok(history.includes('"role":"image"') && history.includes(uuid) && !history.includes(png), history);
      const filePath = path + 'file?id=' + uuid;
      const preview = await send(filePath);
      assert.equal(preview.headers.get('Content-Type'), 'image/png'); assert.match(preview.headers.get('Cache-Control'), /no-store/);
      assert.equal(Buffer.from(await preview.arrayBuffer()).toString('base64'), png);
      assert.match((await send(filePath + '&download=1')).headers.get('Content-Disposition'), /^attachment/);
      assert.equal((await send('sessions/' + other + '/imagefile?id=' + uuid)).status, 404);
      assert.equal((await send(filePath, { headers: { Cookie: 'not-authenticated' } })).status, 401);
      const objects = await bucket.list(); assert.equal(objects.objects.length, 1);
      assert.match(objects.objects[0].key, /^__agent_internal__\/session-images\//);
      assert.deepEqual((await (await send('files')).json()).files, []);
      assert.notEqual((await send('download?path=' + encodeURIComponent(objects.objects[0].key))).status, 200);
      failUpstream = true;
      const id = crypto.randomUUID();
      assert.equal((await post({ id, prompt: '生成失败', model: 'first-image' })).status, 202);
      const failed = await wait(id); assert.equal(failed.status, 'failed'); assert.ok(!failed.error.includes(key));
      assert.equal(calls.length, 2); assert.equal(calls[1].body.model, embedded ? 'first-upstream' : 'first-image');
      await post({ id, prompt: '不能自动重发' }); assert.equal(calls.length, 2);
      failUpstream = false;
      const upload = async ({ id, model, bytes = Buffer.from(png, 'base64'), duplicate = false, headers = {} }) => {
        const form = new FormData();
        form.set('id', id); form.set('prompt', '保留主体，背景换成雪夜');
        if (model) form.set('model', model);
        form.set('image', new Blob([bytes], { type: 'image/png' }), 'private-original.png');
        if (duplicate) form.append('image', form.get('image'));
        const encoded = new Response(form);
        return mf.dispatchFetch('http://localhost' + base + '/api/' + path, { method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': encoded.headers.get('Content-Type'), ...headers }, body: await encoded.arrayBuffer() });
      };
      const editId = crypto.randomUUID();
      assert.equal((await upload({ id: editId, headers: { Origin: 'https://cross-site.invalid' } })).status, 403);
      assert.equal((await upload({ id: editId, headers: { Cookie: 'not-authenticated' } })).status, 401);
      assert.equal((await upload({ id: editId, bytes: Buffer.from('not a png') })).status, 400);
      assert.equal((await upload({ id: editId, duplicate: true })).status, 400);
      assert.equal((await upload({ id: editId, bytes: Buffer.alloc(4_000_001) })).status, 413);
      assert.equal(calls.length, 2);
      for (const [id, model, expected] of [[editId, undefined, embedded ? 'selected-upstream' : 'auto'], [crypto.randomUUID(), 'first-image', embedded ? 'first-upstream' : 'first-image']]) {
        const started = await upload({ id, model });
        assert.equal(started.status, 202, await started.clone().text());
        const edited = await wait(id);
        assert.equal(edited.status, 'ready', JSON.stringify(edited)); assert.equal(edited.action, 'edit');
        assert.equal(calls.at(-1).url, '/v1/images/edits'); assert.equal(calls.at(-1).body.model, expected);
        assert.equal(calls.at(-1).original, png);
        const image = await send(path + 'file?id=' + id);
        assert.equal(Buffer.from(await image.arrayBuffer()).toString('base64'), png);
        assert.equal((await upload({ id, model })).status, 200);
      }
      assert.equal(calls.length, 4);
      // Three outputs (one generated, two edits), no original or rejected-upload object.
      assert.equal((await bucket.list()).objects.length, 3);
      if (embedded) {
        const viaResponses = crypto.randomUUID();
        const submitted = await upload({ id: viaResponses, model: 'responses-picture' });
        assert.equal(submitted.status, 202, await submitted.clone().text());
        const ready = await wait(viaResponses);
        assert.equal(ready.status, 'ready', JSON.stringify(ready));
        assert.equal(ready.model, 'responses-picture');
        assert.equal(calls.length, 5); assert.equal(calls[4].url, '/v1/responses');
        assert.equal(calls[4].body.tools[0].model, 'picture-tool');
        assert.equal(calls[4].body.input[0].content[1].image_url, 'data:image/png;base64,' + png);
        const image = await send(path + 'file?id=' + viaResponses);
        assert.equal(Buffer.from(await image.arrayBuffer()).toString('base64'), png);
      }
      assert.equal((await send('sessions/' + sid + '/reset', { method: 'POST' })).status, 200);
      assert.equal((await send(filePath)).status, 404); assert.equal((await bucket.list()).objects.length, 0);
      const newId = crypto.randomUUID(); assert.equal((await post({ id: newId, prompt: '确认删除图片' })).status, 202);
      assert.equal((await wait(newId)).status, 'ready'); assert.equal((await bucket.list()).objects.length, 1);
      assert.equal((await send('sessions/' + sid, { method: 'DELETE' })).status, 200);
      assert.equal((await bucket.list()).objects.length, 0);
      assert.equal((await send(path + '?id=' + newId)).status, 404);
      console.log('PASS: ' + (embedded ? 'embedded' : 'standalone') + ' workerd image generation and uploads/edits, gateway default and override, private R2, history, dedupe, failures and cleanup');
    } finally { await mf.dispose(); }
  }
} finally { mock.closeAllConnections(); await new Promise(done => mock.close(done)); }
