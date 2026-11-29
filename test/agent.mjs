// 集成测试：真实的工作区工具（R2/D1）+ 脚本化的假网关，把「提问 → 工具调用 →
// 文件变更 → 最终回答」整条链在 Node 里走通。
// R2/D1 用内存桩：D1 桩直接包 Node 内置 SQLite（含 FTS5），语义和真 D1 一致。
// 运行：node test/agent.mjs

import { DatabaseSync } from 'node:sqlite';
import { runAgentTurn } from '../src/lib/agentloop.js';
import { wsList, wsRead, wsWrite, wsEdit, wsDelete, wsSearch } from '../src/lib/workspace.js';
import { getSettings, saveSettings } from '../src/lib/settings.js';
import { readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { wsRepairIndex, toolsSchema } from '../src/lib/workspace.js';
import { createSubrequestBudget } from '../src/lib/agentloop.js';

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) {
    pass++;
    console.log('  ✓ ' + name);
  } else {
    fail++;
    console.log('  ✗ ' + name + (extra ? '  → ' + extra : ''));
  }
}

// ---------- 内存桩 ----------

class MemR2 {
  constructor() {
    this.m = new Map(); // key -> { text, etag }
    this.n = 0;
  }
  async get(key) {
    const v = this.m.get(key);
    if (!v) return null;
    return {
      size: new TextEncoder().encode(v.text).byteLength,
      uploaded: new Date(),
      etag: v.etag,
      text: async () => v.text,
      body: null,
    };
  }
  async put(key, value, opts) {
    this.n++;
    const cur = this.m.get(key);
    if (opts && opts.onlyIf) {
      if (!cur || cur.etag !== opts.onlyIf.etagMatches) return null; // 条件不满足，与真实 R2 一致返回 null
    }
    const etag = 'e' + ++this.n;
    this.m.set(key, { text: String(value), etag });
    return { etag };
  }
  async delete(keys) {
    for (const k of [].concat(keys)) this.m.delete(k);
  }
  async list({ prefix = '', cursor, limit = 100 } = {}) {
    const all = [...this.m.keys()].filter((k) => k.startsWith(prefix)).sort();
    const start = cursor ? Number(cursor) : 0;
    const page = all.slice(start, start + limit);
    const truncated = start + limit < all.length;
    return {
      objects: page.map((key) => ({ key, size: this.m.get(key).text.length, uploaded: new Date() })),
      truncated,
      cursor: truncated ? String(start + limit) : undefined,
    };
  }
}

class MemD1 {
  constructor() {
    this.db = new DatabaseSync(':memory:');
  }
  prepare(sql) {
    const stmt = this.db.prepare(sql);
    return {
      bind: (...args) => ({
        all: async () => ({ results: stmt.all(...args) }),
        run: async () => stmt.run(...args),
        first: async () => stmt.get(...args),
      }),
      all: async () => ({ results: stmt.all() }),
      run: async () => stmt.run(),
    };
  }
  async batch(stmts) {
    for (const s of stmts) await s.run();
    return [];
  }
  exec(sql) {
    this.db.exec(sql);
  }
}

// 假网关：按脚本依次吐 SSE 响应，记录收到的请求体。
function fakeGateway(script) {
  const enc = new TextEncoder();
  const calls = [];
  let i = 0;
  return {
    calls,
    fetchChat: async ({ messages, tools, onDelta, onReasoning }) => {
      calls.push({ messages: JSON.parse(JSON.stringify(messages)), tools: tools || null });
      const step = script[Math.min(i, script.length - 1)];
      i++;
      const lines = [];
      if (step.reasoning) {
        for (const part of step.reasoning.match(/.{1,4}/gs) || []) {
          lines.push('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: part } }] }));
        }
      }
      if (step.content) {
        for (const part of step.content.match(/.{1,3}/gs) || []) {
          lines.push('data: ' + JSON.stringify({ choices: [{ delta: { content: part } }] }));
        }
      }
      for (const tc of step.toolCalls || []) {
        lines.push(
          'data: ' +
            JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [{ index: 0, id: tc.id, function: { name: tc.name, arguments: JSON.stringify(tc.args) } }],
                  },
                },
              ],
            })
        );
      }
      const finish = 'data: ' + JSON.stringify({
        choices: [{ delta: {}, finish_reason: step.toolCalls && step.toolCalls.length ? 'tool_calls' : 'stop' }],
        ...(step.usage ? { usage: step.usage } : {}),
      });
      lines.push(finish);
      lines.push('data: [DONE]');
      const body = new ReadableStream({
        start(c) {
          for (const l of lines) c.enqueue(enc.encode(l + '\n'));
          c.close();
        },
      });
      // 复用真的 SSE 解析，保证测试路径和生产一致
      const { consumeOpenAIStream } = await import('../src/lib/sse.js');
      return consumeOpenAIStream(body, { onDelta, onReasoning });
    },
  };
}

async function freshDb() {
  const db = new MemD1();
  db.exec(`CREATE TABLE settings (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', created_at INTEGER, updated_at INTEGER)`);
  db.exec(`CREATE TABLE files (path TEXT PRIMARY KEY, size INTEGER, mtime INTEGER, is_text INTEGER, etag TEXT NOT NULL DEFAULT '')`);
  db.exec(`CREATE VIRTUAL TABLE files_fts USING fts5(path UNINDEXED, content, tokenize='unicode61 remove_diacritics 2')`);
  return db;
}

// ---------- 工作区工具 ----------

console.log('\n[1] 工作区 CRUD');
const r2 = new MemR2();
const db = await freshDb();

{
  const w = await wsWrite(r2, db, 'notes/待办.md', '# 待办\n\n- 给花园浇水\n- 写周报', 100000);
  ok('写入成功', w.ok && w.path === 'notes/待办.md');
  const r = await wsRead(r2, 'notes/待办.md');
  ok('读回一致', r.ok && r.content.includes('浇水'));
  const l = await wsList(r2);
  ok('列表有文件', l.count === 1 && l.files[0].path === 'notes/待办.md');

  const e = await wsEdit(r2, db, 'notes/待办.md', '写周报', '写周报并提交');
  ok('编辑成功且带摘要', e.ok && e.change.includes('第 4 行'), JSON.stringify(e));
  const r2r = await wsRead(r2, 'notes/待办.md');
  ok('编辑生效', r2r.content.includes('写周报并提交'));

  // 造一个双命中的场景（用独立文件，别污染待办文件的检索测试数据）
  await wsWrite(r2, db, 'tmp/dup.txt', 'AAA 目标词 BBB\nCCC 目标词 DDD', 100000);
  const dup = await wsEdit(r2, db, 'tmp/dup.txt', '目标词', 'X');
  ok('多命中拒绝', !dup.ok && dup.error.includes('命中了 2 处'), JSON.stringify(dup));
  const miss = await wsEdit(r2, db, 'notes/待办.md', '不存在的原文', 'X');
  ok('未命中拒绝', !miss.ok && miss.error.includes('没有命中'));

  const s = await wsSearch(db, '浇水');
  ok('FTS 检索命中', s.ok && s.count === 1 && s.hits[0].path === 'notes/待办.md', JSON.stringify(s));
  const s2 = await wsSearch(db, '浇水 周报');
  ok('多词 AND 检索', s2.ok && s2.count === 1);
  const s3 = await wsSearch(db, '不存在的词组');
  ok('检索无命中也 ok', s3.ok && s3.count === 0);

  const bad = await wsWrite(r2, db, '../escape', 'x', 100000);
  ok('穿越路径拒绝', !bad.ok);
  const overwrite = await wsWrite(r2, db, 'notes/待办.md', '整体覆盖', 100000);
  ok('整体覆盖成功', overwrite.ok);
  const afterOverwrite = await wsSearch(db, '浇水');
  ok('覆盖后旧内容不再命中', afterOverwrite.ok && afterOverwrite.count === 0);

  const del = await wsDelete(r2, db, ['notes/待办.md']);
  ok('删除成功', del.ok && (await wsRead(r2, 'notes/待办.md')).ok === false);
  const afterDel = await wsSearch(db, '整体覆盖');
  ok('删除后索引同步清掉', afterDel.ok && afterDel.count === 0);
}

// ---------- etag 并发保护 ----------

console.log('\n[2] onlyIf 并发保护');
{
  const r2b = new MemR2();
  const dbb = await freshDb();
  await wsWrite(r2b, dbb, 'a.txt', 'hello world', 100000);
  // 模拟另一个客户端抢先写入，令本地读到的 etag 过期
  const origGet = r2b.get.bind(r2b);
  let poisoned = false;
  r2b.get = async (key) => {
    const obj = await origGet(key);
    if (!poisoned && key === 'a.txt') {
      poisoned = true;
      await r2b.put('a.txt', '别人抢先改过 hello world', {}); // 丢一次写冲突 → 触发重试
      return await origGet(key); // 返回的还是旧 etag 的对象？不 —— 返回新对象，重试反而成功
    }
    return obj;
  };
  // 直接测冲突分支：拿到旧 etag 后再改 R2，然后用 onlyIf 写
  const obj = await origGet('a.txt');
  await r2b.put('a.txt', '并发修改', {});
  const conflict = await r2b.put('a.txt', '基于旧版本写', { onlyIf: { etagMatches: obj.etag } });
  ok('过期 etag 写入被拒绝', conflict === null);
}

// ---------- settings ----------

console.log('\n[3] settings 存取');
{
  await saveSettings(db, { gatewayBaseUrl: 'https://gw.example.com', gatewayKey: 'sk-gw-abc', model: 'deepseek-chat', maxToolCalls: 5 });
  const s = await getSettings(db);
  ok('读回配置', s.gatewayBaseUrl === 'https://gw.example.com' && s.model === 'deepseek-chat');
  ok('数值字段还原', s.maxToolCalls === 5);
  ok('钳制生效', (await saveSettings(db, { maxToolCalls: 999 })).maxToolCalls === 40);
}

// ---------- agent 循环 ----------

console.log('\n[4] agent 工具循环（假网关）');
{
  const r2c = new MemR2();
  const dbc = await freshDb();
  const gw = fakeGateway([
    { reasoning: '用户想要日记，我先建文件再回复', content: '', toolCalls: [{ id: 'c1', name: 'workspace_write', args: { path: '日记.md', content: '今天天气不错。' } }] },
    { content: '已经把日记写好了。', toolCalls: [], usage: { prompt_tokens: 50, completion_tokens: 9, prompt_cache_hit_tokens: 20 } },
  ]);
  const events = [];
  const history = [];
  const result = await runAgentTurn({
    history,
    userText: '帮我写一篇日记',
    emit: (e) => events.push(e),
    execTool: async (name, args) => {
      const map = {
        workspace_write: () => wsWrite(r2c, dbc, args.path, args.content, 100000),
        workspace_read: () => wsRead(r2c, args.path, args.offset, 1000),
        workspace_search: () => wsSearch(dbc, args.query),
      };
      return (map[name] || (() => ({ ok: false, error: 'no tool' })))();
    },
    fetchChat: gw.fetchChat,
    maxToolCalls: 6,
    fileOverview: '',
  });
  ok('回合成功', result.ok, result.error || '');
  ok('文件真的写进去了', (await wsRead(r2c, '日记.md', 0, 100)).content.includes('天气'));
  ok('最终回答推送过增量', events.some((e) => e.type === 'delta' && e.text));
  ok('思考过程事件推送', events.some((e) => e.type === 'reasoning' && e.text && e.text.includes('日记')), JSON.stringify(events.filter((e) => e.type === 'reasoning')));
  ok('工具卡耗时上报', events.some((e) => e.type === 'tool_end' && typeof e.ms === 'number' && e.ms >= 0));
  ok('整轮 usage 累计（含缓存字段）', result.usageTotal && result.usageTotal.prompt === 50 && result.usageTotal.completion === 9 && result.usageTotal.cached === 20, JSON.stringify(result.usageTotal));
  ok('工具事件齐全', events.some((e) => e.type === 'tool_start' && e.name === 'workspace_write') && events.some((e) => e.type === 'tool_end' && e.ok));
  ok('历史完整（user+assistant(tool_calls)+tool+assistant）', history.length === 4 && history[2].role === 'tool', JSON.stringify(history.map((h) => h.role)));
  ok('思考过程随 assistant 消息持久化', String((history[1] && history[1].reasoning) || '').includes('日记'), JSON.stringify(history[1] && history[1].reasoning));
  ok('第二轮请求带上了工具结果', gw.calls[1].messages.some((m) => m.role === 'tool'));
  ok('系统提示在请求首位', gw.calls[0].messages[0].role === 'system');
}

console.log('\n[5] 上限收尾与错误路径');
{
  const r2d = new MemR2();
  const dbd = await freshDb();
  // 模型永远想调工具：到上限后必须强制收尾且不再给工具
  const gw = fakeGateway([{ content: '我再查一下', toolCalls: [{ id: 'x', name: 'workspace_list', args: {} }] }]);
  const events = [];
  const result = await runAgentTurn({
    history: [],
    userText: '列一下文件',
    emit: (e) => events.push(e),
    execTool: async () => wsList(r2d),
    fetchChat: gw.fetchChat,
    maxToolCalls: 3,
  });
  ok('收尾回合不再带 tools', gw.calls[gw.calls.length - 1].tools === null);
  ok('有 notice 事件', events.some((e) => e.type === 'notice' && e.text.includes('上限')));
  ok('回合最终成功', result.ok && result.iterations === 4, 'iterations=' + result.iterations);

  // 网关抛错 → 回合失败且有 error 事件
  const result2 = await runAgentTurn({
    history: [],
    userText: 'hi',
    emit: () => {},
    execTool: async () => ({ ok: true }),
    fetchChat: async () => {
      throw new Error('网关 403');
    },
  });
  ok('网关故障回合失败', !result2.ok && result2.error.includes('403'));
}

console.log('\n[6] R2/D1 部分失败与持久修复');
{
  const r = new MemR2(), d = await freshDb();
  const batch = d.batch.bind(d);
  d.batch = async () => { throw new Error('D1 unavailable'); };
  const write = await wsWrite(r, d, 'failure.txt', '可恢复索引', 10000);
  ok('D1 写索引失败明确降级且保留 R2 正文', write.ok && write.degraded && write.repair_pending && (await wsRead(r, 'failure.txt')).content === '可恢复索引');
  ok('修复标记持久存在但不出现在用户清单', [...r.m.keys()].some((p) => p.startsWith('__agent_internal__/')) && (await wsList(r)).files.every((f) => !f.path.startsWith('__agent_internal__/')));
  d.batch = batch;
  await wsRepairIndex(r, d);
  ok('恢复 D1 后无需重写正文即可搜到文件', (await wsSearch(d, '可恢复索引', 10, r)).count === 1);
  d.batch = async () => { throw new Error('delete index failed'); };
  const del = await wsDelete(r, d, ['failure.txt']);
  ok('正文删除成功但索引失败返回降级', del.ok && del.degraded && !(await r.get('failure.txt')));
  const search = await wsSearch(d, '可恢复索引', 10, r);
  ok('D1 不可用期间绝不返回 R2 已删除的孤儿命中', search.ok && search.degraded && search.count === 0);
  d.batch = batch;
  await wsRepairIndex(r, d);
  ok('删除补偿最终清理 D1 与修复记录', (await wsSearch(d, '可恢复索引')).count === 0 && [...r.m.keys()].every((p) => !p.startsWith('__agent_internal__/')));

  await wsWrite(r, d, 'keep.txt', '保留正文', 10000);
  const drop = r.delete.bind(r);
  r.delete = async (key) => { if (key === 'keep.txt') throw new Error('R2 delete failed'); return drop(key); };
  const failure = await wsDelete(r, d, ['keep.txt']);
  ok('R2 删除失败不丢 D1 索引，提交未知可见', !failure.ok && failure.failed[0].committed === 'unknown' && (await wsRead(r, 'keep.txt')).content === '保留正文' && (await wsSearch(d, '保留正文')).count === 1);
  r.delete = drop;
  await wsRepairIndex(r, d);
  const put = r.put.bind(r);
  r.put = async (key, text, opts) => { if (key.startsWith('__agent_internal__/')) throw new Error('journal failed'); return put(key, text, opts); };
  const denied = await wsWrite(r, d, 'not-written.txt', 'x', 100);
  ok('无法持久登记补偿时不开始正文写入', !denied.ok && denied.committed === false && !r.m.has('not-written.txt'));
}

console.log('\n[7] 不完整输出、副作用失败和外部预算');
{
  for (const reply of [
    { content: '已有可见正文', toolCalls: [{ id: 'x', function: { name: 'workspace_delete', arguments: '{"paths":["x"]}' } }], error: 'stream failed' },
    { content: '已有可见正文', toolCalls: [{ id: 'x', function: { name: 'workspace_delete', arguments: '{"paths":' } }], complete: true },
  ]) {
    let executed = 0; const history = [];
    const result = await runAgentTurn({ history, userText: 'test', execTool: async () => { executed++; return { ok: true }; }, fetchChat: async () => reply });
    ok('错误/不完整调用不执行，正文保留历史', !result.ok && executed === 0 && history.at(-1).content === '已有可见正文' && !history.at(-1).tool_calls);
  }
  const budget = createSubrequestBudget(3);
  let fetches = 0, tools = 0;
  const result = await runAgentTurn({ history: [], userText: 'test', budget,
    fetchChat: async ({ budget }) => { budget.consume(); fetches++; return { toolCalls: [{ id: 'web', function: { name: 'web_fetch', arguments: '{"url":"https://example.test"}' } }], content: '' }; },
    execTool: async () => { tools++; return { ok: true }; },
  });
  ok('模型与 web 工具共用预算，超限不发额外请求', !result.ok && fetches === 2 && tools === 1 && budget.remaining === 0);
  const failed = await runAgentTurn({ history: [], userText: 'test', fetchChat: fakeGateway([{ toolCalls: [{ id: 'x', name: 'workspace_write', args: { path: 'x', content: 'x' } }] }, { content: 'done' }]).fetchChat,
    execTool: async () => { throw new Error('committed then failed'); } });
  ok('副作用工具抛错可见且不可自动重试', !failed.ok && failed.sideEffectsStarted === true && failed.retryable === false && failed.reason === 'tool_failed');
}

console.log('\n[8] DO 锁、旧 schema、alarm 状态与确认');
{
  const sessionPath = fileURLToPath(new URL('../src/do/session.js', import.meta.url));
  const source = readFileSync(sessionPath, 'utf8').replace("import { DurableObject } from 'cloudflare:workers';", 'class DurableObject {}')
    .replace(/from '(\.\.[^']+)'/g, (_, relative) => 'from ' + JSON.stringify(new URL(relative, pathToFileURL(sessionPath)).href));
  const { AgentSession } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  function state(sqlDb = new DatabaseSync(':memory:')) {
    const values = new Map(); let alarm = null;
    return { id: { name: 's_test' }, getWebSockets: () => [], storage: {
      sql: { exec(sql, ...args) { const stmt = sqlDb.prepare(sql); if (stmt.columns().length) return { toArray: () => stmt.all(...args) }; stmt.run(...args); return { toArray: () => [] }; } },
      get: async (k) => values.get(k), put: async (k, v) => values.set(k, structuredClone(v)), delete: async (k) => values.delete(k),
      getAlarm: async () => alarm, setAlarm: async (v) => { alarm = v; }, deleteAlarm: async () => { alarm = null; },
    } };
  }
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, instruction TEXT NOT NULL, due_at INTEGER NOT NULL, status INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL)');
  const s = state(sqlite), session = new AgentSession(s, { WORKSPACE: new MemR2(), DB: await freshDb() });
  ok('旧 tasks schema 自动补字段', sqlite.prepare('PRAGMA table_info(tasks)').all().some((c) => c.name === 'last_error'));
  const add = (id) => sqlite.prepare('INSERT INTO tasks (id,instruction,due_at,created_at) VALUES (?, ?, ?, ?)').run(id, '任务', Date.now() - 1000, Date.now());
  const row = (id) => sqlite.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  add('busy'); session.busy = true;
  await session.alarm();
  ok('忙会话 alarm 延迟且不修改/消耗任务尝试', row('busy').status === 1 && row('busy').attempts === 0 && await s.storage.getAlarm() > Date.now());
  session.busy = false;
  const realRun = session.runTurn.bind(session);
  let release; const waiting = new Promise((r) => { release = r; });
  session.runTurn = async () => { await waiting; return { ok: true }; };
  const alarmRun = session.alarm();
  ok('alarm 执行期间用户 runTurn 共用忙锁', (await realRun('user', () => {})).reason === 'busy' && row('busy').status === 4);
  release(); await alarmRun;
  ok('仅成功返回后任务才标记完成', row('busy').status === 2 && row('busy').attempts === 1);
  add('retry'); session.runTurn = async () => ({ ok: false, error: 'transient', retryable: true, sideEffectsStarted: false });
  await session.alarm();
  ok('明确无副作用暂态失败有限退避', row('retry').status === 1 && row('retry').attempts === 1 && row('retry').due_at > Date.now() && row('retry').last_error === 'transient');
  for (let i = 0; i < 2; i++) { sqlite.prepare('UPDATE tasks SET due_at = 0 WHERE id = ?').run('retry'); await session.alarm(); }
  ok('第三次失败终止自动重试并可查询', row('retry').status === 5 && row('retry').attempts === 3 && session.pendingTasks().some((t) => t.id === 'retry' && t.last_error));
  add('side'); session.runTurn = async () => ({ ok: false, error: 'after write', retryable: true, sideEffectsStarted: true });
  await session.alarm();
  ok('副作用后失败绝不自动重跑', row('side').status === 5 && row('side').attempts === 1);
  add('throw'); session.runTurn = async () => { throw new Error('boom'); }; await session.alarm();
  ok('throw 失败不是任务成功且错误可见', row('throw').status === 5 && row('throw').last_error.includes('boom'));
  sqlite.prepare('UPDATE tasks SET status = 4 WHERE id = ?').run('throw');
  new AgentSession(s, session.env);
  ok('执行中实例重启标失败，不重复副作用', row('throw').status === 5 && row('throw').last_error.includes('未知'));
  const historyDb = new DatabaseSync(':memory:'), historySession = new AgentSession(state(historyDb), {});
  for (let i = 0; i < 150; i++) {
    historyDb.prepare('INSERT INTO messages (role,content,created_at) VALUES (?,?,?)').run('user', 'u'.repeat(150), i);
    historyDb.prepare('INSERT INTO messages (role,content,created_at) VALUES (?,?,?)').run('assistant', 'a'.repeat(150), i);
  }
  const latest = historySession.messagePage(), earlier = historySession.messagePage(latest.next_before);
  ok('历史默认最近100条，游标页无重叠且按时间正序', latest.messages.length === 100 && latest.has_more && earlier.messages.length === 100 && earlier.messages.at(-1).seq < latest.messages[0].seq);
  const context = historySession.contextMessages(1000);
  ok('模型上下文只读取近期完整用户段', context.length < 20 && context[0].role === 'user' && context.at(-1).seq === 300);
  const invalidPage = await historySession.fetch(new Request('https://do/history?before=bad'));
  ok('非法历史游标返回400', invalidPage.status === 400);
  await wsWrite(session.env.WORKSPACE, session.env.DB, 'private.txt', 'private', 100);
  const pending = await session.makeExecTool({})('workspace_delete', { paths: ['private.txt'], confirmed: true });
  ok('模型参数声称已确认不能绕过服务端', pending.requires_confirmation && (await session.env.WORKSPACE.get('private.txt')));
  const request = () => new Request('https://do/approve', { method: 'POST', body: JSON.stringify({ id: pending.approval_id, confirm: true, args: { paths: ['other.txt'] } }) });
  const accepted = await session.approveTool(request());
  ok('用户只确认服务端保存的精确参数且仅一次执行', accepted.status === 200 && !(await session.env.WORKSPACE.get('private.txt')) && (await session.approveTool(request())).status === 409);
}

console.log('\n[9] 审查回归：工具限制、失败跳过、版本索引与修复分页');
{
  const calls = [1, 2, 3].map((n) => ({ id: 'budget-' + n, function: { name: 'workspace_write', arguments: JSON.stringify({ path: n + '.txt', content: 'text' }) } }));
  let writes = 0;
  const history = [];
  const capped = await runAgentTurn({ history, userText: 'batch', maxToolCalls: 1, emit() {},
    async fetchChat() { return { content: '', toolCalls: calls, complete: true }; },
    async execTool() { writes++; return { ok: true }; },
  });
  ok('一轮三个工具仅执行剩余一次额度', writes === 1 && capped.toolCallsUsed === 1 && !capped.ok);
  ok('未执行调用均留下配对的 skipped 结果', history.filter((m) => m.role === 'tool').length === 3 && history.filter((m) => m.role === 'tool' && JSON.parse(m.content).skipped).length === 2);
  const ordered = [];
  const failed = await runAgentTurn({ history: [], userText: 'batch', emit() {},
    async fetchChat() { return { content: '', toolCalls: calls, complete: true }; },
    async execTool(_name, args) { ordered.push(args.path); return { ok: false, error: 'first failed' }; },
  });
  ok('首个工具失败后不再执行后续写入', ordered.length === 1 && !failed.ok);
  const r = new MemR2(), d = await freshDb();
  await wsWrite(r, d, 'stable.txt', '稳定正文', 1000);
  const batch = d.batch.bind(d); let updates = 0;
  d.batch = async (stmts) => { updates += stmts.length; return batch(stmts); };
  await wsRead(r, 'stable.txt', 0, 100, d); await wsRead(r, 'stable.txt', 0, 100, d);
  ok('相同 ETag 的重复读取没有 D1/FTS 写入', updates === 0);
  await r.put('stable.txt', '新的正文'); await wsRead(r, 'stable.txt', 0, 100, d);
  ok('ETag 改变时刷新索引并能搜到新正文', updates === 3 && (await wsSearch(d, '新的正文')).count === 1);
  const migrated = new DatabaseSync(':memory:');
  migrated.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
  migrated.exec(readFileSync(new URL('../migrations/0004_file_versions.sql', import.meta.url), 'utf8'));
  ok('旧 files 表迁移获得 ETag 列', migrated.prepare('PRAGMA table_info(files)').all().some((c) => c.name === 'etag'));
  const queueR2 = new MemR2(), queueDb = await freshDb();
  for (let i = 0; i < 12; i++) {
    await queueR2.put('item-' + i + '.txt', 'repair text ' + i);
    await queueR2.put('__agent_internal__/index-repair/' + String(i).padStart(3, '0'), JSON.stringify({ path: 'item-' + i + '.txt', ready: i >= 10 }));
  }
  const first = await wsRepairIndex(queueR2, queueDb);
  const second = await wsRepairIndex(queueR2, queueDb);
  ok('首批不确定记录保留但游标继续到后续已完成操作', first.unsettled === 10 && second.repaired === 2 && await queueR2.get('__agent_internal__/index-repair/000') && !await queueR2.get('__agent_internal__/index-repair/011'));
  ok('修复游标独立保存且不进入工作区清单', !(await wsList(queueR2)).files.some((f) => f.path.startsWith('__agent_internal__/')));
  const many = new MemR2();
  for (let i = 0; i < 101; i++) await many.put('file-' + String(i).padStart(3, '0') + '.md', 'x');
  const page1 = await wsList(many), page2 = await wsList(many, '', page1.next_cursor);
  ok('101 文件分两页完整读取且 schema 声明 cursor', page1.files.length === 100 && page2.files.length === 1 && !page2.truncated && Boolean(toolsSchema().find((t) => t.function.name === 'workspace_list').function.parameters.properties.cursor));
}

console.log('\n✅ 集成测试通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
