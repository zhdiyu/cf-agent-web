import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { SessionImages } from '../src/lib/session-images.js';
import { readGatewayImage } from '../src/lib/image-client.js';

const sqlite = new DatabaseSync(':memory:');
const sql = { exec(text, ...args) {
  const stmt = sqlite.prepare(text); stmt.setAllowBareNamedParameters(true);
  const bindings = args.length ? [Object.fromEntries(args.map((arg, i) => [String(i + 1), arg]))] : [];
  const rows = stmt.columns().length ? stmt.all(...bindings) : (stmt.run(...bindings), []);
  return { toArray: () => rows, one: () => rows[0] };
} };
sql.exec('CREATE TABLE messages (seq INTEGER PRIMARY KEY, role TEXT, content TEXT, created_at INTEGER)');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAC0lEQVR42mNgQAcAABIAAeRVjecAAAAASUVORK5CYII=';
const output = () => Response.json({ data: [{ b64_json: png }] }, { headers: { 'X-Gateway-Model': '%E7%BB%98%E5%9B%BE' } });
assert.equal((await readGatewayImage(output())).model, '绘图');
await assert.rejects(readGatewayImage(Response.json({ data: [{ url: 'https://example.invalid/' }] })), /PNG/);
const largePng = Buffer.from(png, 'base64'); largePng.writeUInt32BE(10000, 16);
await assert.rejects(readGatewayImage(Response.json({ data: [{ b64_json: largePng.toString('base64') }] })), /PNG/);
await assert.rejects(readGatewayImage(new Response('{}', { headers: { 'Content-Length': String(9 * 1024 * 1024) } })), /大小/);
const state = { storage: { sql }, id: { toString: () => 'session-id' } };
let failSave = true, calls = 0;
const data = new Map();
const env = { DB: { prepare: () => ({ all: async () => ({ results: [
  { k: 'gatewayBaseUrl', v: 'https://local.invalid' }, { k: 'gatewayKey', v: 'key' },
] }) }) }, WORKSPACE: {
  async put(key, bytes) { if (failSave) throw new Error('R2 not available'); data.set(key, bytes); },
  async head(key) { return data.get(key) || null; },
  async delete(keys) { for (const key of keys) data.delete(key); },
} };
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  calls++; assert.equal(url, 'https://local.invalid/v1/images/generations'); assert.equal(options.redirect, 'manual');
  assert.deepEqual(JSON.parse(options.body), { prompt: '先画一张图' }); return output();
};
const images = new SessionImages(state, env);
try {
  const waits = [];
  const options = { closing: () => false, waitUntil: (work) => waits.push(work) };
  const id = crypto.randomUUID();
  const request = (method, body) => new Request('https://do/image' + (method === 'GET' ? '?id=' + id : ''), { method, ...(body ? { body: JSON.stringify(body) } : {}) });
  const start = await images.handle(request('POST', { id, prompt: '先画一张图' }), options);
  assert.equal(start.status, 202);
  await Promise.all(waits);
  const failed = (await (await images.handle(request('GET'), options)).json()).image;
  assert.equal(failed.status, 'save_failed'); assert.equal(failed.can_retry_save, true); assert.equal(calls, 1);
  failSave = false;
  const ready = (await (await images.handle(request('PATCH', { id }), options)).json()).image;
  assert.equal(ready.status, 'ready'); assert.equal(ready.can_retry_save, false); assert.equal(calls, 1);
  assert.equal(Buffer.from(data.get(images.key(id))).toString('base64'), png);
  assert.equal((await images.handle(request('PATCH', { id }), options)).status, 409);
  // Recover an interrupted R2 write response by checking the same reserved object key.
  images.update(ready, { status: 'saving' });
  const reopened = new SessionImages(state, env);
  assert.equal((await (await reopened.handle(request('GET'), options)).json()).image.status, 'ready');
  // A restarted DO cannot infer whether a paid request was accepted; never replay it.
  images.update(ready, { status: 'generating' });
  const interrupted = new SessionImages(state, env);
  assert.match((await (await interrupted.handle(request('GET'), options)).json()).image.error, /未自动重试/);
  assert.equal((await interrupted.handle(request('POST', { id, prompt: '不应重新生图' }), options)).status, 200);
  assert.equal(calls, 1);
  console.log('PASS: image format bounds, save-only retry, uncertain write reconciliation and no replay across restart');
} finally { images.dropRetained(); globalThis.fetch = originalFetch; sqlite.close(); }
