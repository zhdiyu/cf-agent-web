// 环境里没有无头浏览器，用一个最小 DOM 桩把前端跑一遍：
// 逐个标签页触发渲染，校验标签配对，并覆盖会话重载、抽屉状态与旧异步回调。
// 桩不做布局：固定定位、动画、遮罩命中仍需真实浏览器验证。
// 手法与 cf-llm-gateway 的 test/ui.mjs 同源。
// 可选：node test/ui.mjs <app.js 路径> embedded，复用同一套回归测试内嵌副本。

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const embedded = process.argv[3] === 'embedded';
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

// ---------- 标签配对 ----------

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr', 'path', 'circle', 'rect', 'ellipse', 'line', 'polyline', 'polygon', 'use', 'stop']);
const TAG_RE = /<\/?([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*?(\/?)>/g;

function checkBalance(html) {
  const stack = [];
  let m;
  TAG_RE.lastIndex = 0;
  while ((m = TAG_RE.exec(html))) {
    const raw = m[0];
    const tag = m[1].toLowerCase();
    const selfClosed = m[2] === '/';
    if (raw.startsWith('</')) {
      if (VOID.has(tag)) continue;
      let top = stack.pop();
      while (top && top !== tag) {
        if (!VOID.has(top)) return '未闭合的 <' + top + '>（遇到 </' + tag + '> 时）';
        top = stack.pop();
      }
      if (top !== tag) return '多余的 </' + tag + '>';
    } else if (!selfClosed && !VOID.has(tag)) {
      stack.push(tag);
    }
  }
  const left = stack.filter((t) => !VOID.has(t));
  return left.length ? '未闭合：' + left.join(',') : '';
}

// ---------- DOM 桩 ----------

const captured = [];
function makeEl(tag) {
  const e = {
    tagName: (tag || 'div').toUpperCase(),
    children: [],
    dataset: {},
    style: { setProperty(k, v) { this[k] = v; } },
    value: '',
    textContent: '',
    className: '',
    innerHTML_set: false,
    files: [],
    _html: '',
    classList: {
      _s: new Set(),
      add(...c) { c.forEach((x) => this._s.add(x)); },
      remove(...c) { c.forEach((x) => this._s.delete(x)); },
      contains(c) { return this._s.has(c); },
      toggle(c, force) {
        const want = force === undefined ? !this._s.has(c) : Boolean(force);
        if (want) this._s.add(c); else this._s.delete(c);
        return want;
      },
    },
    offsetWidth: 1,
    offsetHeight: 100,
    isConnected: true,
    tabIndex: 0,
    hidden: false,
    attrs: {},
    _queries: new Map(),
    _events: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    removeAttribute(k) { delete this.attrs[k]; },
    getAttribute(k) { return this.attrs[k] ?? null; },
    focus() { document.activeElement = this; },
    remove() {
      this.isConnected = false;
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
    },
    closest() { return this.hidden || this.inert ? this : null; },
    matches() { return false; },
    contains(el) { return this === el || this.children.includes(el) || [...this._queries.values()].includes(el); },
    getClientRects() { return this.hidden ? [] : [{}]; },
    reportValidity() { return Boolean(this.value); },
    click() { if (this.onclick) this.onclick(); },
    showModal() { this.open = true; },
    close() { this.open = false; },
    addEventListener(name, fn) { (this._events[name] ||= []).push(fn); },
    removeEventListener(name, fn) { this._events[name] = (this._events[name] || []).filter((f) => f !== fn); },
    dispatch(name, props = {}) {
      const event = { target: this, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...props };
      for (const fn of [...(this._events[name] || [])]) fn(event);
      return event;
    },
    appendChild(child) {
      if (child.parentNode) child.parentNode.children = child.parentNode.children.filter((c) => c !== child);
      this.children.push(child); child.parentNode = this; child.isConnected = true; return child;
    },
    querySelector(sel) {
      if (this.tagName !== 'DIALOG' && !this.dataset.id && this !== singletons.get('#snack') && !this.attrs['aria-live']) return pick(sel);
      if (!this._queries.has(sel)) {
        const el = makeEl(sel.includes('input') ? 'input' : 'button');
        const needle = sel.startsWith('#') ? 'id="' + sel.slice(1) + '"' : sel.startsWith('.') ? 'class="' + sel.slice(1) + '"' : sel;
        const markup = this._html.split('<').find((s) => s.includes(needle)) || '';
        el.value = /value="([^"]*)"/.exec(markup)?.[1] || '';
        el.parentNode = this;
        el.disabled = /\bdisabled\b/.test(markup);
        this._queries.set(sel, el);
      }
      return this._queries.get(sel);
    },
    querySelectorAll(sel) {
      if (sel === '.sessitem') return this.children.filter((c) => c.dataset.id);
      if (this.tagName === 'DIALOG' && sel.includes('button,input')) {
        return ['.dialog-close', ...[...this._html.matchAll(/<(?:button|input|textarea|a)\b[^>]*id="([^"]+)"/g)].map((m) => '#' + m[1])].map((s) => this.querySelector(s));
      }
      if (['[data-del]', '[data-open]'].includes(sel)) {
        const attr = sel.slice(1, -1);
        return [...this._html.matchAll(new RegExp('<button[^>]*' + attr + '="([^"]+)"[^>]*>', 'g'))].map((m) => {
          const key = attr + ':' + m[1];
          if (!this._queries.has(key)) {
            const b = makeEl('button'); b.dataset[attr.slice(5)] = m[1]; this._queries.set(key, b);
          }
          return this._queries.get(key);
        });
      }
      return [];
    },
  };
  Object.defineProperty(e, 'innerHTML', {
    get() {
      if (this === singletons.get('#sesslist')) return this.children.map((c) => {
        if (!c.dataset.id) return c.hidden ? '' : c._html;
        return '<div class="sessitem" data-id="' + c.dataset.id + '"' + (c.attrs['aria-current'] ? ' aria-current="true"' : '') + '>' + c._html + [...c._queries.values()].map((q) => q.textContent).join('') + '</div>';
      }).join('');
      return this._html;
    },
    set(v) {
      this._html = String(v);
      this._queries.clear();
      this._sessions = this._status = null;
      for (const child of this.children) child.isConnected = false;
      this.children = [];
      captured.push(String(v));
      if (this === singletons.get('#root')) {
        const old = singletons.get('#sesslist');
        if (old) old.isConnected = false;
        singletons.delete('#sesslist');
      }
      // pane 换页后旧消息容器不再可查询，返回 Chat 时创建新实例。
      if (this === singletons.get('#pane')) {
        for (const id of ['#msglist', '#msgs', '#input', '#sendBtn', '#taskchips', '#sessUsage', '#chatModelBar', '#chatModel', '#chatModelStatus', '#retryChatModels']) {
          singletons.delete(id);
          if (this._html.includes('id="' + id.slice(1) + '"')) pick(id);
        }
      }
    },
  });
  return e;
}

const singletons = new Map();
function pick(sel) {
  if (!singletons.has(sel)) singletons.set(sel, makeEl());
  return singletons.get(sel);
}

const themeState = {};
globalThis.document = {
  documentElement: { dataset: themeState },
  body: makeEl('body'),
  querySelector: pick,
  querySelectorAll: () => [],
  createElement: (t) => makeEl(t),
  addEventListener() {},
};
globalThis.location = { origin: 'https://ag.example.com', hostname: 'ag.example.com', protocol: 'https:' };
const events = {};
const storage = new Map();
const drawerMedia = {
  matches: false,
  addEventListener(name, fn) { this.onchange = fn; },
};
globalThis.localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
if (!globalThis.navigator) globalThis.navigator = {};
const reducedMedia = { matches: false };
let motionMs = 0;
globalThis.matchMedia = (query) => query.includes('840px') ? drawerMedia : query.includes('reduced-motion') ? reducedMedia : { matches: false };
globalThis.window = { matchMedia: globalThis.matchMedia, localStorage: globalThis.localStorage,
  getComputedStyle: () => ({ animationDuration: motionMs + 'ms', animationDelay: '0ms' }) };
document.addEventListener = (name, fn) => { events[name] = fn; };
document.body.dataset.base = embedded ? '/agent' : '';
document.body.dataset.embedded = embedded ? '1' : '';
globalThis.confirm = globalThis.prompt = globalThis.alert = () => { throw new Error('Native popup must not be used'); };
// 故意不提供 WebSocket：测 REST 降级路径
if (!globalThis.Response) globalThis.Response = class {};

// ---------- 假后端 ----------

const NOW = Date.now();
const STATE = {
  ok: true,
  embedded,
  models: [{ id: 'auto', kind: 'chat' }, { id: 'model-a', kind: 'chat' }, { id: 'model-b' }, { id: 'embed-only', kind: 'embedding' }],
  defaultModel: 'model-a',
  settings: {
    gatewayBaseUrl: 'https://gw.example.com', hasKey: true, keyMask: 'sk-gw-ab****wxyz',
    model: 'auto', systemPrompt: '', maxToolCalls: 12, maxHistoryChars: 96000,
    readMaxChars: 48000, writeMaxChars: 400000, scheduleEnabled: true,
  },
  defaults: {},
  sessions: [{ id: 's1', title: '测试会话', created_at: NOW, updated_at: NOW }],
};

const observers = [];
globalThis.ResizeObserver = class {
  constructor(fn) { this.fn = fn; observers.push(this); }
  observe(el) { this.el = el; }
  disconnect() { this.disconnected = true; }
};

let sessionsFail = false;
let holdSession = null;
let holdState = null;
let stateFail = false;
let holdSessions = null;
let holdCreate = null;
let createFail = false;
let newId = 0;
let sessionsData = null;
let holdHistory = null;
let holdTasks = null;
let holdUsage = null;
let holdMessage = null;
let holdSettings = null;
let modelSaveFail = false, modelLoadFail = false, holdModelSave = null;
const modelConfigs = new Map();
const modelConfig = (id) => {
  if (!modelConfigs.has(id)) modelConfigs.set(id, { model: STATE.settings.model, revision: 1 });
  return modelConfigs.get(id);
};
const storeModel = (id, model) => {
  const config = { model, revision: modelConfig(id).revision + 1 };
  modelConfigs.set(id, config);
  return jsonRes({ config });
};
let holdFile = null;
let filePages = false, pagedHistory = false, holdFileList = null;
let fileSaveFail = false;
let truncated = false;
const requests = [];
const writes = [];
globalThis.fetch = async (url, options = {}) => {
  if (options.method) writes.push({ url: String(url), ...options });
  const u = String(url);
  requests.push(u);
  if (u.endsWith('/api/session')) return holdSession ? holdSession.promise : jsonRes({ authed: true, hasPassword: true });
  if (u.endsWith('/api/sessions')) {
    if (options.method === 'POST') {
      if (createFail) return jsonRes({ error: { message: '新建失败测试' } }, 503);
      if (holdCreate) return holdCreate.promise;
      const id = 'new' + (++newId);
      sessionsData = [{ id, title: '', updated_at: NOW }, ...(sessionsData || STATE.sessions)];
      return jsonRes({ ok: true, id });
    }
    if (holdSessions) return holdSessions.promise.then((r) => r.clone());
    if (sessionsFail) return jsonRes({ error: { message: 'D1 暂不可用' } }, 503);
    return jsonRes({ sessions: sessionsData || STATE.sessions });
  }
  if (/\/api\/sessions\/[A-Za-z0-9_-]+$/.test(u) && options.method === 'PATCH') {
    let body = {};
    try { body = JSON.parse(options.body || '{}'); } catch { body = {}; }
    const id = u.split('/').at(-1);
    const title = String(body.title || '').trim().slice(0, 60);
    if (!title) return jsonRes({ error: { message: '会话名不能为空。' } }, 400);
    sessionsData = (sessionsData || STATE.sessions).map((s) => s.id === id ? { ...s, title, updated_at: NOW } : s);
    return jsonRes({ ok: true, title });
  }
  if (u.endsWith('/config')) {
    const id = u.split('/').at(-2);
    if (options.method === 'GET') return modelLoadFail ? jsonRes({ error: { message: '模拟会话配置读取失败' } }, 503) : jsonRes({ config: modelConfig(id) });
    if (holdModelSave) return holdModelSave.promise;
    if (modelSaveFail) return jsonRes({ error: { message: '模拟模型保存失败' } }, 503);
    return storeModel(id, JSON.parse(options.body).model);
  }
  if (u.endsWith('/api/settings')) {
    if (holdSettings) return holdSettings.promise;
    STATE.settings = { ...STATE.settings, ...JSON.parse(options.body || '{}').settings };
    return jsonRes({ settings: STATE.settings });
  }
  if (u.includes('/api/state')) return holdState ? holdState.promise : stateFail ? jsonRes({ error: { message: '设置失败测试' } }, 503) : jsonRes(STATE);
  if (/\/api\/sessions\/new\d+\/message$/.test(u)) {
    sessionsData = sessionsData.map((s) => s.id === u.split('/').at(-2) ? { ...s, title: '首条消息标题' } : s);
    return jsonRes({ events: [{ type: 'turn_done' }] });
  }
  if (u.endsWith('/api/sessions/s1/message') && holdMessage) return holdMessage.promise;
  if (u.endsWith('/api/sessions/s1/usage')) return holdUsage ? holdUsage.promise : jsonRes({ usage: { prompt: 10, completion: 5 } });
  if (u.match(/\/api\/sessions\/s1\/messages/)) {
    if (holdHistory) return holdHistory.promise;
    if (pagedHistory) return jsonRes(u.includes('?before=') ? { messages: [{ seq: 1, role: 'user', content: '更早的一页' }], has_more: false } : { messages: [{ seq: 101, role: 'user', content: '最近的一页' }], has_more: true, next_before: 101 });
    return jsonRes({
      messages: [
        { seq: 1, role: 'user', content: '帮我建个文件', created_at: NOW },
        {
          seq: 2, role: 'assistant', content: '', created_at: NOW,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'workspace_write', arguments: '{"path":"a.md"}' } }],
        },
        { seq: 3, role: 'tool', tool_call_id: 'c1', content: '{"ok":true}', created_at: NOW },
        { seq: 4, role: 'assistant', content: '写好了。', created_at: NOW },
      ],
    });
  }
  if (u.match(/\/api\/sessions\/s1\/tasks/)) return holdTasks ? holdTasks.promise : jsonRes({ tasks: [{ id: 't1', instruction: '提醒浇水', due_at: NOW + 60000, created_at: NOW }] });
  if (u.includes('/api/files') && holdFileList) return holdFileList.promise;
  if (u.includes('/api/files') && filePages) return jsonRes(u.includes('cursor=next') ? { files: [{ path: 'file-100.md', size: 1 }], truncated: false } : { files: Array.from({ length: 100 }, (_, i) => ({ path: 'file-' + i + '.md', size: 1 })), truncated: true, next_cursor: 'next' });
  if (u.includes('/api/files')) return jsonRes({ ok: true, files: [{ path: 'notes/a.md', size: 1234, mtime: Math.floor(NOW / 1000) }] });
  if (u.includes('/api/file')) {
    if (options.method === 'PUT' && fileSaveFail) return jsonRes({ error: '保存失败测试' }, 500);
    if (holdFile && !options.method) return holdFile.promise;
    return jsonRes({ ok: true, path: 'notes/a.md', content: '# hello', truncated });
  }
  if (u.includes('/api/search')) return jsonRes({ ok: true, count: 1, hits: [{ path: 'notes/a.md', snippet: 'hello world' }] });
  return jsonRes({ ok: true });
};
function jsonRes(o, status = 200) {
  return new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
}
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}
const settle = () => new Promise((r) => setTimeout(r, 10));
const messageText = () => pick('#msglist').children.map((e) => e.textContent + e.innerHTML).join('\n');

// ---------- 跑起来 ----------

const src = readFileSync(process.argv[2] || join(here, '../src/ui/app.js'), 'utf8');
const body = src.replace(/^export function uiApp\(\)\s*\{/m, '(function uiApp(){').replace(/\}\s*$/, '})');
const uiApp = new Function('return (\n' + body + '\n);')();

// 导航按钮必须在 uiApp() 之前就位：render() 绑 onclick 时会查询它们
const navBtns = ['chat', 'files', 'settings'].map((id) => {
  const b = makeEl('button');
  b.dataset.tab = id;
  return b;
});
pick('#root').querySelectorAll = (sel) => {
  if (String(sel).indexOf('.navitem[data-tab]') >= 0) return navBtns;
  return [];
};

console.log('\n[1] 启动');
holdSession = deferred();
holdState = deferred();
holdSessions = deferred();
uiApp();
ok('认证请求未返回时已有可见加载骨架', pick('#root').innerHTML.includes('Agent Workspace') && pick('#root').innerHTML.includes('加载中'));
holdSession.resolve(jsonRes({ authed: true, hasPassword: true }));
holdSession = null;
await settle();
ok('state/列表未返回时外壳与 composer 已渲染', pick('#root').innerHTML.includes('class="topbar"') && pick('#pane').innerHTML.includes('id="input"'));
ok('内嵌模型选择器在会话尚未选中时禁用', !embedded || (!pick('#chatModelBar').hidden && pick('#chatModel').disabled && pick('#chatModelStatus').textContent.includes('请先新建或选择会话')));
ok('列表未返回时显示加载中而非空会话', pick('#sesslist').innerHTML.includes('加载中') && !pick('#sesslist').innerHTML.includes('还没有会话'));
navBtns[2].onclick();
ok('state 未返回时设置显示加载状态而非可保存空表单', pick('#pane').innerHTML.includes('加载中') && !pick('#pane').innerHTML.includes('id="saveSet"'));
navBtns[0].onclick();
holdState.resolve(jsonRes(STATE));
holdState = null;
holdSessions.resolve(jsonRes({ sessions: STATE.sessions }));
holdSessions = null;
await new Promise((r) => setTimeout(r, 30));
ok('迟到 state 不覆盖 Chat/选中会话', pick('#pane').innerHTML.includes('id="input"') && pick('#sesslist').innerHTML.includes('data-id="s1" aria-current="true"'));
ok('渲染出了内容', captured.length > 0);
const shellHtml = captured.find((h) => h.includes('class="topbar"'));
ok('外壳（顶栏+导航）渲染出来了', Boolean(shellHtml));
if (shellHtml) {
  // railfoot 的会话入口也是 .navitem 但无 data-tab，导航项按 data-tab 计数
  ok('有三个导航项', (shellHtml.match(/class="navitem" data-tab="/g) || []).length === 3);
  ok('顶栏有主题切换和退出', shellHtml.includes('id="themeBtn"') && shellHtml.includes('id="logoutBtn"'));
  const err = checkBalance(shellHtml);
  ok('外壳标签配对正确', !err, err);
}

console.log('\n[2] 逐页渲染 + 标签配对');
const seen = {};
for (const btn of navBtns) {
  captured.length = 0;
  try { btn.onclick && btn.onclick(); } catch (e) { /* 桩环境下个别绑定不可用 */ }
  await new Promise((r) => setTimeout(r, 10));
  // 取第一笔：pane 本体；后续异步刷新（会话列表/文件列表）会有额外的 innerHTML 写入
  seen[btn.dataset.tab] = captured.filter((h) => !h.includes('class="topbar"'))[0] || '';
}

for (const tab of ['chat', 'files', 'settings']) {
  const html = seen[tab] || '';
  if (!html) {
    ok(tab + ' 页渲染出内容', false, '空');
    continue;
  }
  const err = checkBalance(html);
  ok(tab + ' 页标签配对正确', !err, err);
}

console.log('\n[3] 关键内容');
ok('会话列位于 shell 下、main/#pane 之外', shellHtml.includes('</nav><aside class="sesscol"') && shellHtml.indexOf('</aside>') < shellHtml.indexOf('<main>'));
ok('会话页有输入框、不会在 pane 内嵌套抽屉', (seen.chat || '').includes('id="input"') && !(seen.chat || '').includes('sesscol'));
ok('会话页有工具提示', (seen.chat || '').includes('读写/编辑/删除/检索'));
ok('文件页有上传与检索', (seen.files || '').includes('id="uploadBtn"') && (seen.files || '').includes('id="fileSearch"'));
ok('内嵌设置页不再显示模型来源卡片，独立版仍保留网关配置', embedded
  ? !(seen.settings || '').includes('模型来源') && !(seen.settings || '').includes('openChatModels') && !(seen.settings || '').includes('id="f_model"') && !(seen.settings || '').includes('gatewayKey')
  : (seen.settings || '').includes('gatewayBaseUrl') && (seen.settings || '').includes('gatewayKey'));
ok('设置页有定时任务开关', (seen.settings || '').includes('scheduleEnabled'));
ok('设置页有附加系统提示', (seen.settings || '').includes('systemPrompt'));
const css = readFileSync(join(dirname(process.argv[2] || join(here, '../src/ui/app.js')), 'css.js'), 'utf8');
ok('抽屉遮罩显示（静态 CSS）', css.includes('body.nav-open .scrim{opacity:1;visibility:visible}'));
ok('折叠用负 margin 平滑过渡且仅限桌面（静态 CSS）', /@media\(min-width:841px\)\{\s*(?:\/\*[\s\S]*?\*\/\s*)?\.sesscol\{transition:margin-left[^}]*\}\s*body\.sess-collapsed \.sesscol\{margin-left:-272px;opacity:0;pointer-events:none\}/.test(css));
ok('会话列表入口只在 Chat 可见、移动端并入抽屉（静态 CSS）',
  css.includes('.topbar .sessbtn{display:none}') && !css.includes('body.view-chat .topbar .sessbtn{display:grid}')
  && css.includes('body:not(.view-chat) .railfoot{display:none}')
  && /@media\(max-width:840px\)\{\s*\.chatwrap\{height:auto;min-height:calc\(100vh - 64px\)\}\s*\.sesscol\{[^}]*position:static/.test(css));

console.log('\n[4] 设置 → 会话：重载历史与列表');
const beforeHistory = requests.filter((u) => u.endsWith('/messages')).length;
const beforeSessions = requests.filter((u) => u.endsWith('/api/sessions')).length;
sessionsData = [...STATE.sessions, { id: 's2', title: '另一会话', updated_at: NOW }];
navBtns[0].onclick();
await settle();
ok('返回会话重新请求选中 s1 历史', requests.filter((u) => u.endsWith('/messages')).length === beforeHistory + 1);
ok('返回会话刷新列表', requests.filter((u) => u.endsWith('/api/sessions')).length === beforeSessions + 1);
ok('返回后历史消息恢复', messageText().includes('帮我建个文件') && messageText().includes('写好了。'));
ok('返回后列表保持选中并包含新会话', pick('#sesslist').innerHTML.includes('data-id="s1" aria-current="true"') && pick('#sesslist').innerHTML.includes('另一会话'));
ok('返回后任务与用量恢复', pick('#taskchips').innerHTML.includes('提醒浇水') && pick('#sessUsage').innerHTML.includes('tokens'));
navBtns[2].onclick();
await pick('#saveSet').onclick();
navBtns[0].onclick();
await settle();
ok('保存设置后返回仍恢复历史与选中项', messageText().includes('写好了。') && pick('#sesslist').innerHTML.includes('data-id="s1" aria-current="true"'));
holdSettings = deferred();
navBtns[2].onclick();
pick('#saveSet').onclick();
navBtns[0].onclick();
await settle();
holdSettings.resolve(jsonRes({ settings: STATE.settings }));
holdSettings = null;
await settle();
ok('延迟保存响应不覆盖已返回的 Chat DOM', pick('#pane').innerHTML.includes('id="input"') && messageText().includes('写好了。'));

console.log('\n[模型切换] 模型持久化到当前会话');
if (embedded) {
  const select = pick('#chatModel');
  ok('state 返回后只更新工具栏且模型选择可用', !select.disabled && !pick('#chatModelBar').hidden);
  ok('auto 保持跟随网关而不是固化网关当前默认别名', select.value === 'auto');
  ok('只列聊天模型，auto 去重', select.innerHTML.includes('model-a') && select.innerHTML.includes('model-b') && !select.innerHTML.includes('embed-only') && (select.innerHTML.match(/value="auto"/g) || []).length === 1);
  const modelDraft = pick('#input');
  modelDraft.value = '模型切换时保留草稿';
  const modelMessages = writes.filter((w) => w.url.endsWith('/message')).length;
  holdModelSave = deferred();
  select.value = 'model-b';
  const saving = select.onchange();
  ok('保存期间锁定选择与发送', select.disabled && pick('#sendBtn').disabled && select.value === 'model-b');
  await pick('#input').onkeydown({ key: 'Enter', preventDefault() {} });
  ok('保存期间 Enter 不通过 REST 发送', writes.filter((w) => w.url.endsWith('/message')).length === modelMessages);
  const patch = writes.filter((w) => w.url.endsWith('/s1/config')).at(-1);
  ok('只 PATCH 当前会话模型，不写 Agent 全局设置', patch.method === 'PATCH' && patch.body === '{"model":"model-b"}' && STATE.settings.model === 'auto');
  holdModelSave.resolve(storeModel('s1', 'model-b')); holdModelSave = null;
  await saving;
  ok('成功后选中持久化值并解锁，保留草稿与消息', select.value === 'model-b' && !select.disabled && !pick('#sendBtn').disabled && modelDraft.value === '模型切换时保留草稿' && messageText().includes('写好了。'));
  modelSaveFail = true;
  select.value = 'model-a';
  await select.onchange();
  ok('保存失败回退旧模型且显示可读错误', select.value === 'model-b' && !select.disabled && !pick('#sendBtn').disabled && pick('#chatModelStatus').textContent.includes('模拟模型保存失败'));
  modelSaveFail = false;
  select.value = 'model-a';
  await select.onchange();
  ok('保存失败后可重试并清除错误', select.value === 'model-a' && !pick('#chatModelStatus').textContent.includes('失败'));
  navBtns[2].onclick(); navBtns[0].onclick(); await settle();
  ok('换页后选中值不丢失', pick('#chatModel').value === 'model-a');
  holdModelSave = deferred();
  pick('#chatModel').value = 'model-b';
  const lateModelSave = pick('#chatModel').onchange();
  const selectRow = async (id) => {
    pick('#sesslist').querySelectorAll('.sessitem').find((el) => el.dataset.id === id).onclick({ target: {} });
    await settle();
  };
  await selectRow('s2');
  ok('会话 A 保存中仍可在会话 B 选模型和发送', pick('#chatModel').value === 'auto' && !pick('#chatModel').disabled && !pick('#sendBtn').disabled);
  holdModelSave.resolve(storeModel('s1', 'model-b')); holdModelSave = null;
  await lateModelSave;
  ok('A 的迟到响应不覆盖 B', pick('#chatModel').value === 'auto' && pick('#chatModelStatus').textContent === '当前会话 · 下一轮生效');
  pick('#chatModel').value = 'model-a'; await pick('#chatModel').onchange();
  await selectRow('s1');
  ok('A 和 B 持久化不同模型，Agent 默认值不变', pick('#chatModel').value === 'model-b' && modelConfig('s2').model === 'model-a' && STATE.settings.model === 'auto');
  pick('#input').value = '';
} else {
  ok('独立部署隐藏内嵌模型工具栏并保留手填配置', pick('#chatModelBar').hidden && (seen.settings || '').includes('id="f_model"'));
}

sessionsFail = true;
navBtns[2].onclick();
navBtns[0].onclick();
await settle();
ok('列表失败保留缓存、显示错误和重试', pick('#sesslist').innerHTML.includes('D1 暂不可用') && pick('#sesslist').innerHTML.includes('id="retrySess"') && pick('#sesslist').innerHTML.includes('另一会话'));
sessionsFail = false;
pick('#retrySess').onclick();
await settle();
ok('重试成功清除列表错误', !pick('#sesslist').innerHTML.includes('sesserror'));
// 无缓存的启动失败也不能伪装成「还没有会话」。
navBtns[2].onclick();
STATE.sessions = [];
sessionsFail = true;
uiApp();
await settle();
ok('无缓存时失败不显示空列表文案', pick('#sesslist').innerHTML.includes('id="retrySess"') && !pick('#sesslist').innerHTML.includes('还没有会话'));
sessionsFail = false;
pick('#retrySess').onclick();
await settle();
ok('无缓存重试恢复列表和首个会话', messageText().includes('写好了。'));

console.log('\n[5] 抽屉重置 / 桌面折叠（默认折叠，桌面入口在左下角 railfoot；移动并入导航抽屉）');
ok('默认折叠会话列且未写偏好', document.body.classList.contains('sess-collapsed') && storage.get('agent-sessions-collapsed') == null && pick('#sesscol').inert);
ok('左下角保留可发现的展开入口', pick('#sessRail').getAttribute('aria-expanded') === 'false' && pick('#sessRail').title === '展开会话列表');
pick('#sessRail').onclick();
ok('桌面 railfoot 展开列并持久化', !document.body.classList.contains('sess-collapsed') && storage.get('agent-sessions-collapsed') === '0' && !pick('#sesscol').inert);
navBtns[2].onclick();
pick('#sessRail').onclick();
ok('设置页 railfoot 不打开虚空抽屉', pick('#sesscol').hidden && !document.body.classList.contains('nav-open'));
navBtns[0].onclick();
await settle();
ok('切页保留桌面展开偏好', !document.body.classList.contains('sess-collapsed'));
uiApp();
await settle();
ok('重新启动从 localStorage 恢复偏好', !document.body.classList.contains('sess-collapsed') && storage.get('agent-sessions-collapsed') === '0');
pick('#sessRail').onclick();
ok('桌面 railfoot 重新折叠并持久化', document.body.classList.contains('sess-collapsed') && storage.get('agent-sessions-collapsed') === '1' && pick('#sesscol').inert);
drawerMedia.matches = true;
drawerMedia.onchange();
ok('移动端会话列并入导航抽屉', pick('#sesscol').parentNode === pick('.rail'));
pick('#menuBtn').onclick();
ok('汉堡统一展开导航与会话列', document.body.classList.contains('nav-open') && !pick('.rail').inert && !pick('#sesscol').inert);
ok('打开移动导航把焦点移入且背景不可交互', document.activeElement === pick('#navClose') && pick('main').inert && pick('.topbar').inert);
pick('#sesslist').querySelectorAll('.sessitem')[0].onclick({ target: {} });
await settle();
ok('选择会话自动关闭抽屉', !document.body.classList.contains('nav-open') && pick('.rail').inert);
pick('#menuBtn').onclick();
pick('#collapseSess').onclick();
ok('会话列头部按钮关闭整个抽屉', !document.body.classList.contains('nav-open'));
pick('#menuBtn').onclick();
events.keydown({ key: 'Escape', preventDefault() {} });
ok('Escape 关闭抽屉', !document.body.classList.contains('nav-open'));
ok('关闭导航恢复入口焦点与背景交互', document.activeElement === pick('#menuBtn') && !pick('main').inert && !pick('.topbar').inert);
pick('#menuBtn').onclick();
pick('#scrim').onclick();
ok('遮罩关闭抽屉', !document.body.classList.contains('nav-open'));
navBtns[1].onclick();
ok('切标签隐藏会话列', pick('#sesscol').hidden);
navBtns[0].onclick();
await settle();
ok('回到会话页恢复会话列', !pick('#sesscol').hidden && pick('#sesscol').parentNode === pick('.rail'));
drawerMedia.matches = false;
drawerMedia.onchange();
ok('跨断点移回 shell、保留桌面折叠', pick('#sesscol').parentNode === pick('.shell') && document.body.classList.contains('sess-collapsed'));

console.log('\n[5b] 会话重命名（行内编辑）');
const renItem = pick('#sesslist').querySelectorAll('.sessitem')[0];
const renBtn = renItem.querySelector('[data-ren]');
renBtn.onclick();
ok('铅笔进入行内编辑态', renItem.classList.contains('renaming') && Boolean(renItem.children.find((c) => c.tagName === 'INPUT')));
const renInput = renItem.children.find((c) => c.tagName === 'INPUT');
ok('编辑框预填原标题', renInput.value === '测试会话');
renInput.value = '改名的会话';
await renInput.onkeydown({ key: 'Enter', preventDefault() {} });
await settle();
ok('Enter 提交走 PATCH', writes.some((w) => w.url.endsWith('/api/sessions/s1') && w.method === 'PATCH'));
ok('列表标题实时更新并退出编辑态', pick('#sesslist').innerHTML.includes('改名的会话') && !renItem.classList.contains('renaming'));
renBtn.onclick();
renItem.children.find((c) => c.tagName === 'INPUT').value = '';
await renItem.children.find((c) => c.tagName === 'INPUT').onblur();
ok('空标题取消编辑不发请求', !renItem.classList.contains('renaming') && !writes.some((w) => w.url.endsWith('/api/sessions/s1') && w.method === 'PATCH' && w.body && JSON.parse(w.body).title === ''));
renBtn.onclick();
const escInput = renItem.children.find((c) => c.tagName === 'INPUT');
escInput.value = '草稿标题';
await escInput.onkeydown({ key: 'Escape', preventDefault() {} });
ok('Escape 取消不落库', !renItem.classList.contains('renaming') && pick('#sesslist').innerHTML.includes('改名的会话'));

console.log('\n[6] 延迟响应 / 已断开 WS 不写旧 DOM');
holdHistory = deferred();
navBtns[0].onclick();
const selectedS2 = pick('#sesslist').querySelectorAll('.sessitem')[1];
selectedS2.onclick({ target: {} });
await settle();
holdHistory.resolve(jsonRes({ messages: [{ role: 'user', content: '过期 s1 历史' }] }));
holdHistory = null;
await settle();
ok('快速切会话忽略旧历史、保持 s2 选中', !messageText().includes('过期 s1 历史') && pick('#sesslist').innerHTML.includes('data-id="s2" aria-current="true"'));
pick('#sesslist').querySelectorAll('.sessitem')[0].onclick({ target: {} });
await settle();
holdHistory = deferred();
navBtns[2].onclick();
navBtns[0].onclick();
navBtns[2].onclick();
holdHistory.resolve(jsonRes({ messages: [{ role: 'user', content: '过期历史' }] }));
holdHistory = null;
await settle();
ok('离开会话后延迟历史不重建消息 DOM', !singletons.has('#msglist'));
navBtns[0].onclick();
await settle();
holdTasks = deferred();
holdUsage = deferred();
navBtns[0].onclick();
await settle();
const oldTasks = holdTasks, oldUsage = holdUsage;
holdTasks = holdUsage = null;
navBtns[2].onclick();
navBtns[0].onclick();
await settle();
oldTasks.resolve(jsonRes({ tasks: [{ instruction: '过期任务' }] }));
oldUsage.resolve(jsonRes({ usage: { prompt: 99999, completion: 99999 } }));
await settle();
ok('旧任务/用量响应不会污染新会话视图', !pick('#taskchips').innerHTML.includes('过期任务') && !pick('#sessUsage').innerHTML.includes('100.0k'));
holdMessage = deferred();
pick('#input').value = 'REST 请求';
pick('#sendBtn').onclick();
navBtns[2].onclick();
navBtns[0].onclick();
await settle();
holdMessage.resolve(jsonRes({ events: [{ type: 'delta', text: '过期 REST 增量' }] }));
holdMessage = null;
await settle();
ok('旧 REST 响应不回放到新消息视图', !messageText().includes('过期 REST 增量'));

const sockets = [];
globalThis.WebSocket = class {
  constructor(url) { this.url = url; this.readyState = 1; sockets.push(this); }
  send() {}
  close() { this.readyState = 3; this.closed = true; }
};
navBtns[0].onclick();
await settle();
const oldWs = sockets.at(-1);
oldWs.onopen();
oldWs.onmessage({ data: JSON.stringify({ type: 'delta', text: '原视图流' }) });
const oldList = pick('#msglist');
const oldStream = oldList.children.at(-1).children[0];
const queuedDelta = oldWs.onmessage;
const queuedOpen = oldWs.onopen;
navBtns[2].onclick();
queuedDelta({ data: JSON.stringify({ type: 'delta', text: '不该追加' }) });
queuedOpen();
ok('离开会话关闭 WS 并解绑回调', oldWs.closed && oldWs.onmessage === null && oldWs.onopen === null);
ok('已排队旧 WS 回调不写脱离 DOM', oldStream.textContent === '原视图流' && !singletons.has('#msglist'));
navBtns[0].onclick();
await settle();
const newWs = sockets.at(-1);
newWs.onmessage({ data: JSON.stringify({ type: 'hello', busy: true }) });
ok('返回重连读取服务端 busy 状态', pick('#input').placeholder.includes('正在干活'));
newWs.onmessage({ data: JSON.stringify({ type: 'delta', text: '新视图流' }) });
ok('新 WS 流绑定新消息 DOM', pick('#msglist') !== oldList && pick('#msglist').children.at(-1).children[0].textContent === '新视图流');
newWs.onmessage({ data: JSON.stringify({ type: 'turn_done' }) });
await settle();
ok('重连中的回合完成后补全落盘历史', messageText().includes('写好了。') && newWs.closed && sockets.at(-1) !== newWs);
ok('API / WS 保留部署路径前缀', requests.every((u) => u.startsWith((embedded ? '/agent' : '') + '/api/')) && sockets.every((ws) => ws.url.includes((embedded ? '/agent' : '') + '/ws?session=')));
navBtns[2].onclick(); // 关闭 ping 定时器

console.log('\n[7] MD3 对话框 / 键盘 / 动效');
const currentDialog = () => document.body.children.find((el) => el.tagName === 'DIALOG' && el.open);
const delSession = () => pick('#sesslist').querySelectorAll('.sessitem')[0].querySelector('[data-del]');
navBtns[0].onclick();
await settle();
const opener = delSession();
opener.focus();
const beforeDelete = writes.filter((w) => w.method === 'DELETE').length;
let confirmation = opener.onclick({ stopPropagation() {} });
let dlg = currentDialog();
ok('删除会话使用有标题/描述的 modal 与关闭按钮', dlg && dlg.attrs['aria-labelledby'] && dlg.attrs['aria-describedby'] === 'dialog-description' && dlg.attrs['aria-modal'] === 'true' && dlg.innerHTML.includes('dialog-close'));
ok('删除初始焦点位于安全的取消按钮', document.activeElement === dlg.querySelector('#dialog-cancel'));
ok('modal 打开期间锁定页面滚动', document.body.classList.contains('dialog-open'));
const focusables = dlg.querySelectorAll('button,input,select,textarea,a[href],[tabindex]');
focusables.at(-1).focus();
const forward = dlg.dispatch('keydown', { key: 'Tab' });
ok('Tab 从末尾循环到第一个按钮', forward.prevented && document.activeElement === focusables[0]);
const backward = dlg.dispatch('keydown', { key: 'Tab', shiftKey: true });
ok('Shift+Tab 从首项循环到末尾', backward.prevented && document.activeElement === focusables.at(-1));
dlg.dispatch('keydown', { key: 'Escape' });
await confirmation;
ok('Escape 关闭、归还焦点、取消不发送 DELETE', !currentDialog() && !document.body.classList.contains('dialog-open') && document.activeElement === opener && writes.filter((w) => w.method === 'DELETE').length === beforeDelete);
confirmation = opener.onclick({ stopPropagation() {} });
dlg = currentDialog();
const cancel = dlg.dispatch('cancel');
await confirmation;
ok('原生 cancel 事件走统一清理', cancel.prevented && !dlg.isConnected && !currentDialog());
confirmation = opener.onclick({ stopPropagation() {} });
currentDialog().querySelector('.dialog-close').onclick();
await confirmation;
ok('显式 X 关闭按钮取消确认', !currentDialog());
confirmation = opener.onclick({ stopPropagation() {} });
currentDialog().querySelector('#dialog-accept').onclick();
await confirmation;
ok('确认删除只发送一次、使用正确会话路径', writes.filter((w) => w.method === 'DELETE').length === beforeDelete + 1 && writes.filter((w) => w.method === 'DELETE').at(-1).url.endsWith('/api/sessions/s1'));
confirmation = delSession().onclick({ stopPropagation() {} });
dlg = currentDialog();
navBtns[1].onclick();
await confirmation;
await settle();
ok('切页立即关闭对话框、不执行过期删除', !dlg.isConnected && !currentDialog() && writes.filter((w) => w.method === 'DELETE').length === beforeDelete + 1);

const fileOpen = pick('#filelist').querySelectorAll('[data-open]')[0];
await fileOpen.onclick();
dlg = currentDialog();
ok('文件预览复用 modal，内容安全使用 textContent', dlg && dlg.querySelector('#pvView').textContent === '# hello' && !checkBalance(dlg.innerHTML));
dlg.querySelector('#pvToggle').onclick();
ok('编辑模式移动焦点到带标签的 textarea', document.activeElement === dlg.querySelector('#pvEdit') && dlg.innerHTML.includes('label for="pvEdit"'));
fileSaveFail = true;
await dlg.querySelector('#pvToggle').onclick();
ok('保存失败保留编辑状态，错误可在 top layer 内阅读', !dlg.querySelector('#pvEditField').hidden && !dlg.querySelector('.dialog-status').hidden);
fileSaveFail = false;
await dlg.querySelector('#pvToggle').onclick();
ok('保存成功切到预览并在 modal 内提示', dlg.querySelector('#pvEditField').hidden && !dlg.querySelector('#pvView').hidden && !dlg.querySelector('.dialog-status').hidden);
dlg.querySelector('#pvClose').onclick();
ok('预览关闭恢复仍连接的打开按钮焦点', !currentDialog() && document.activeElement === fileOpen);
truncated = true;
await pick('#filelist').querySelectorAll('[data-open]')[0].onclick();
dlg = currentDialog();
ok('截断预览禁用编辑，避免保存不完整内容', dlg.querySelector('#pvToggle').disabled);
dlg.querySelector('.dialog-close').onclick();
truncated = false;
holdFile = deferred();
const pendingPreview = pick('#filelist').querySelectorAll('[data-open]')[0].onclick();
navBtns[2].onclick();
holdFile.resolve(jsonRes({ content: '过期预览' }));
holdFile = null;
await pendingPreview;
ok('离开文件页后延迟响应不会打开幽灵 modal', !currentDialog());
navBtns[1].onclick();
await settle();
holdFile = deferred();
const stalePreview = pick('#filelist').querySelectorAll('[data-open]')[0].onclick();
const previewResponse = holdFile;
holdFile = null;
await pick('#filelist').querySelectorAll('[data-open]')[0].onclick();
const latestDialog = currentDialog();
previewResponse.resolve(jsonRes({ content: '旧文件预览' }));
await stalePreview;
ok('乱序预览响应不会替换最新 modal', currentDialog() === latestDialog && latestDialog.querySelector('#pvView').textContent === '# hello');
latestDialog.querySelector('.dialog-close').onclick();
const inputFile = pick('#fileInput');
inputFile.files = [{ name: 'upload.md', size: 10, text: async () => 'hello' }];
const pendingUpload = inputFile.onchange();
dlg = currentDialog();
ok('上传路径 prompt 已换成带标签的 modal 输入', dlg && document.activeElement === dlg.querySelector('#dialog-input') && dlg.querySelector('#dialog-input').value === 'upload.md');
dlg.querySelector('#dialog-input').value = '';
dlg.querySelector('#dialog-accept').onclick();
ok('空路径不关闭 modal', currentDialog() === dlg);
dlg.querySelector('#dialog-input').value = 'notes/upload.md';
dlg.querySelector('#dialog-input').onkeydown({ key: 'Enter', preventDefault() {} });
await pendingUpload;
ok('Enter 确认上传路径并请求上传接口', writes.some((w) => w.url.endsWith('/api/upload?path=notes%2Fupload.md')));
const snack = pick('#snack');
ok('toast 是非模态 status snackbar，带键盘可达关闭按钮', snack.attrs.role === 'status' && snack.attrs['aria-live'] === 'polite' && snack.innerHTML.includes('snack-close'));
snack.querySelector('.snack-close').onclick();
ok('关闭提示不会留下可聚焦隐藏按钮', snack.hidden);
const fileDel = pick('#filelist').querySelectorAll('[data-del]')[0];
const pendingFileDelete = fileDel.onclick();
dlg = currentDialog();
ok('文件删除也使用同一明确的确认 modal', dlg && dlg.innerHTML.includes('notes/a.md'));
dlg.querySelector('#dialog-cancel').onclick();
await pendingFileDelete;

motionMs = 250;
navBtns[2].onclick();
ok('切 tab 重启动画钩子', pick('#pane').classList.contains('enter'));
pick('#pane').dispatch('animationend');
ok('页动画结束释放 enter 类', !pick('#pane').classList.contains('enter'));
navBtns[0].onclick();
await settle();
const kept = pick('#sesslist').querySelectorAll('.sessitem')[0];
pick('#refreshSess').onclick();
await settle();
ok('刷新列表复用节点、不重复入场', pick('#sesslist').querySelectorAll('.sessitem')[0] === kept);
sessionsData = [...sessionsData, { id: 's3', title: '动效会话', updated_at: NOW }];
pick('#refreshSess').onclick();
await settle();
const entering = pick('#sesslist').querySelectorAll('.sessitem').find((el) => el.dataset.id === 's3');
ok('仅新增会话挂 enter 动画', entering.classList.contains('enter'));
entering.dispatch('animationend');
sessionsData = sessionsData.filter((s) => s.id !== 's3');
pick('#refreshSess').onclick();
await settle();
ok('移除会话先退出并 inert，再结束后移除', entering.classList.contains('leaving') && entering.inert && entering.isConnected);
entering.dispatch('animationend');
ok('退出结束确实清理节点', !entering.isConnected);
const leavingAgain = { id: 's4', title: '回归会话', updated_at: NOW };
sessionsData = [...sessionsData, leavingAgain];
pick('#refreshSess').onclick();
await settle();
const returning = pick('#sesslist').querySelectorAll('.sessitem').find((el) => el.dataset.id === 's4');
sessionsData = sessionsData.filter((s) => s.id !== 's4');
pick('#refreshSess').onclick();
await settle();
sessionsData = [...sessionsData, leavingAgain];
pick('#refreshSess').onclick();
await settle();
returning.dispatch('animationend');
ok('退出途中重新出现的 id 取消删除/解除 inert', returning.isConnected && !returning.inert && !returning.classList.contains('leaving'));
const selectFocus = kept.querySelector('.sess-select');
selectFocus.focus();
sessionsData = [...sessionsData].reverse();
pick('#refreshSess').onclick();
await settle();
ok('排序变化仍保留列表选择按钮焦点', document.activeElement === selectFocus && pick('#sesslist').querySelectorAll('.sessitem')[0].dataset.id === sessionsData[0].id);
confirmation = delSession().onclick({ stopPropagation() {} });
dlg = currentDialog();
dlg.querySelector('#dialog-cancel').onclick();
ok('modal 退出期间保持 top layer 和 scrim', dlg.open && dlg.classList.contains('leaving'));
dlg.dispatch('animationcancel');
dlg.dispatch('animationend', { pseudoElement: '::backdrop' });
ok('入场取消/backdrop 结束不会提前清理 modal', dlg.open && dlg.isConnected);
dlg.dispatch('animationend');
await confirmation;
ok('modal 退出结束清理并归还焦点', !dlg.open && !dlg.isConnected);
reducedMedia.matches = true;
navBtns[2].onclick();
ok('reduced-motion 不重启页入场', !pick('#pane').classList.contains('enter'));
navBtns[0].onclick();
await settle();
confirmation = delSession().onclick({ stopPropagation() {} });
dlg = currentDialog();
dlg.querySelector('#dialog-cancel').onclick();
await confirmation;
ok('reduced-motion 关闭不等待动画', !dlg.open);
const liveWs = sockets.at(-1);
liveWs.onmessage({ data: JSON.stringify({ type: 'delta', text: '动效流' }) });
const live = pick('#msglist').children.at(-1);
ok('流式消息只在首次创建时有 entering 钩子', live.className.includes('entering'));
liveWs.onmessage({ data: JSON.stringify({ type: 'delta', text: '追加' }) });
ok('后续流式增量复用原节点、不重新插入', pick('#msglist').children.at(-1) === live);
ok('历史重载不让每条消息重复入场', !pick('#msglist').children.filter((e) => e.textContent === '帮我建个文件').some((e) => e.className.includes('entering')));
ok('pane 使用无 transform 的 fadeIn（静态 CSS）', css.includes('#pane.enter{animation:fadeIn var(--dur-m) var(--ease-emph-out)}'));
ok('dialog scrim / exit 使用现有时长令牌（静态 CSS）', css.includes('dialog::backdrop{background:var(--md-sys-color-scrim)') && css.includes('dialog.leaving{animation:dlgOut var(--dur-s)'));
ok('reduced-motion 去除延迟及滚动动画（静态 CSS）', css.includes('animation-delay:0ms!important') && css.includes('scroll-behavior:auto!important'));
ok('没有原生 alert/confirm/prompt 调用（静态源码）', !/\b(?:alert|confirm|prompt)\s*\(/.test(src));
navBtns[2].onclick();

console.log('\n[8] 新建立即可见 / 首条消息去重 / 非阻塞加载');
motionMs = 0;
reducedMedia.matches = false;
delete globalThis.WebSocket;
navBtns[0].onclick();
await settle();
const savedSessions = [...sessionsData];
const savedSelection = pick('#sesslist').querySelectorAll('.sessitem').find((el) => el.attrs['aria-current'] === 'true').dataset.id;
holdSessions = deferred();
const staleSessions = holdSessions;
pick('#refreshSess').onclick();
const beforeCreate = writes.filter((w) => w.url.endsWith('/api/sessions') && w.method === 'POST').length;
const creation = pick('#newSess').onclick();
pick('#newSess').onclick();
await creation;
await settle();
const newRow = pick('#sesslist').querySelectorAll('.sessitem')[0];
ok('新建不等待列表 GET，立即在顶部且选中', newRow.dataset.id === 'new1' && newRow.attrs['aria-current'] === 'true' && pick('#sesslist').scrollTop === 0);
ok('重复点击待定新建仅发一次 POST', writes.filter((w) => w.url.endsWith('/api/sessions') && w.method === 'POST').length === beforeCreate + 1);
staleSessions.resolve(jsonRes({ sessions: savedSessions }));
holdSessions = null;
await settle();
ok('早于创建的旧列表响应不移除/取消选中新行', pick('#sesslist').querySelectorAll('.sessitem')[0] === newRow && newRow.attrs['aria-current'] === 'true');
navBtns[2].onclick();
navBtns[0].onclick();
await settle();
ok('发送前空会话从设置返回仍选中且只有一个条目', pick('#sesslist').querySelectorAll('.sessitem').filter((el) => el.dataset.id === 'new1').length === 1 && newRow.attrs['aria-current'] === 'true');
pick('#input').value = '首条消息';
await pick('#sendBtn').onclick();
await settle();
ok('发送首条消息沿用已创建 id，不重复 POST 创建', writes.some((w) => w.url.endsWith('/api/sessions/new1/message')) && writes.filter((w) => w.url.endsWith('/api/sessions') && w.method === 'POST').length === beforeCreate + 1);
ok('发送后列表仅一个同 id 行并原地更新标题/选中', pick('#sesslist').querySelectorAll('.sessitem').filter((el) => el.dataset.id === 'new1').length === 1 && newRow.querySelector('.t').textContent === '首条消息标题' && newRow.attrs['aria-current'] === 'true');
navBtns[2].onclick();
navBtns[0].onclick();
await settle();
ok('发送后的新会话设置返回仍恢复其选中态', pick('#sesslist').querySelectorAll('.sessitem')[0].attrs['aria-current'] === 'true');
const activeObserver = observers.at(-1);
activeObserver.el.offsetHeight = 260;
activeObserver.fn();
ok('composer 高度变化更新 snackbar 避让高度', document.body.style['--composer-height'] === '260px');
ok('snackbar 避让含入场位移且保留 MD3 动效（静态 CSS）', css.includes('body.view-chat #snack{bottom:calc(var(--composer-height,280px) + 24px)}') && css.includes('transform:translate(-50%,16px)') && css.includes('transform var(--dur-m) var(--ease-emph-out)'));
navBtns[2].onclick();
ok('离开 Chat 释放 composer 观察器', activeObserver.disconnected);
navBtns[0].onclick();
await settle();
createFail = true;
const rowsBeforeFailure = pick('#sesslist').querySelectorAll('.sessitem').length;
await pick('#newSess').onclick();
ok('创建失败无幽灵行，解除按钮禁用并保留错误', pick('#sesslist').querySelectorAll('.sessitem').length === rowsBeforeFailure && !pick('#newSess').disabled && snack.querySelector('.snack-text').textContent === '新建失败测试');
createFail = false;
holdCreate = deferred();
const pendingCreation = pick('#newSess').onclick();
navBtns[2].onclick();
holdCreate.resolve(jsonRes({ id: 'new2' }));
holdCreate = null;
await pendingCreation;
navBtns[0].onclick();
await settle();
ok('离开 Chat 后迟到新建不抢占返回的选中会话', pick('#sesslist').querySelectorAll('.sessitem').find((el) => el.dataset.id === 'new1').attrs['aria-current'] === 'true');
// 启动失败必须可重试；state 失败不能让用户保存空设置。
holdSession = deferred();
uiApp();
holdSession.resolve(jsonRes({ error: { message: '认证网络失败测试' } }, 503));
holdSession = null;
await settle();
ok('认证加载失败保留重试而非伪装未登录', pick('#root').innerHTML.includes('id="retryBoot"') && pick('#root').innerHTML.includes('认证网络失败测试'));
stateFail = true;
await pick('#retryBoot').onclick();
await settle();
navBtns[2].onclick();
ok('state 加载失败显示错误与重试，不可保存空值', pick('#pane').innerHTML.includes('id="retryState"') && pick('#pane').innerHTML.includes('设置失败测试') && !pick('#pane').innerHTML.includes('id="saveSet"'));
if (embedded) {
  navBtns[0].onclick(); await settle();
  ok('Chat 模型加载失败时禁用选择并显示重试', pick('#chatModel').disabled && !pick('#retryChatModels').hidden && pick('#chatModelStatus').textContent.includes('设置失败测试'));
  stateFail = false;
  pick('#input').value = '加载失败重试时的草稿';
  await pick('#retryChatModels').onclick();
  ok('Chat 模型加载重试不重绘草稿并恢复选择', !pick('#chatModel').disabled && pick('#retryChatModels').hidden && pick('#input').value === '加载失败重试时的草稿');
  const activeId = pick('#sesslist').querySelectorAll('.sessitem').find((el) => el.attrs['aria-current'] === 'true').dataset.id;
  storeModel(activeId, 'removed-model<&>');
  modelLoadFail = true;
  navBtns[2].onclick(); navBtns[0].onclick(); await settle();
  ok('会话配置不可读取时不允许用未知模型发送', pick('#chatModel').disabled && pick('#sendBtn').disabled && pick('#chatModelStatus').textContent.includes('模拟会话配置读取失败'));
  modelLoadFail = false; await pick('#retryChatModels').onclick();
  ok('重试会话配置成功后可正常发送', !pick('#sendBtn').disabled);
  ok('已失效模型保留当前值并转义而非悄悄显示 auto', pick('#chatModel').value === 'removed-model<&>' && pick('#chatModel').innerHTML.includes('removed-model&lt;&amp;&gt;') && pick('#chatModel').innerHTML.includes('已停用或不适用于对话'));
  pick('#chatModel').value = 'auto'; await pick('#chatModel').onchange();
  navBtns[2].onclick();
}
stateFail = false;
await pick('#retryState').onclick();
ok('state 重试成功填充可保存设置', pick('#pane').innerHTML.includes('id="saveSet"'));
sessionsData = savedSessions;
navBtns[0].onclick();
await settle();
pick('#sesslist').querySelectorAll('.sessitem').find((el) => el.dataset.id === savedSelection).onclick({ target: {} });
await settle();
navBtns[2].onclick();

console.log('\n[9] 逐项敏感操作确认 UI');
navBtns[0].onclick();
await settle();
globalThis.WebSocket = class { constructor() { this.readyState = 1; sockets.push(this); } send() {} close() { this.readyState = 3; } };
navBtns[0].onclick(); await settle();
const approvalWs = sockets.at(-1);
approvalWs.onmessage({ data: JSON.stringify({ type: 'approvals', approvals: [{ id: 'approval_1', name: 'web_fetch', args: { url: 'https://external.test/?secret=full-value' }, expires_at: NOW + 600000 }] }) });
const approvalButton = pick('#approvalchips').children[0];
ok('敏感操作以可点击的待确认卡显示', approvalButton && approvalButton.textContent.includes('web_fetch'));
const approvePending = approvalButton.onclick();
const approveDialog = document.body.children.find((el) => el.tagName === 'DIALOG' && el.open);
ok('确认显示完整外传参数，默认焦点在拒绝按钮', approveDialog.innerHTML.includes('secret=full-value') && document.activeElement === approveDialog.querySelector('#approval-cancel'));
approveDialog.querySelector('#approval-accept').onclick();
await approvePending;
ok('明确点击只发送保存的授权 id，不转传工具参数', writes.some((w) => w.url.endsWith('/approve') && JSON.parse(w.body).id === 'approval_1' && JSON.parse(w.body).confirm === true && !JSON.parse(w.body).args));
navBtns[2].onclick();

console.log('\n[10] 文件与历史分页、迟到响应');
filePages = true; navBtns[1].onclick(); await settle();
ok('首100文件显示加载更多按钮', pick('#filelist').innerHTML.includes('id="moreFiles"') && !pick('#filelist').innerHTML.includes('file-100.md'));
await pick('#moreFiles').onclick(); await settle();
ok('点击更多携带游标并保留前页文件', requests.some((u) => u.endsWith('/api/files?cursor=next')) && pick('#filelist').innerHTML.includes('file-0.md') && pick('#filelist').innerHTML.includes('file-100.md') && !pick('#filelist').innerHTML.includes('id="moreFiles"'));
holdFileList = deferred();
const staleFiles = pick('#refreshFiles').onclick(); navBtns[2].onclick();
holdFileList.resolve(jsonRes({ files: [{ path: 'stale-page.md' }] })); holdFileList = null; await staleFiles; await settle();
ok('离开文件页后旧列表不覆盖新页面', !pick('#pane').innerHTML.includes('stale-page.md'));
filePages = false; pagedHistory = true;
navBtns[0].onclick(); await settle();
// Select s1 explicitly after previous test sessions.
pick('#sesslist').querySelectorAll('.sessitem').find((el) => el.dataset.id === 's1').onclick({ target: {} }); await settle();
const olderButton = pick('#msglist').children.find((el) => el.id === 'olderMessages');
ok('历史较多时显示更早消息入口', Boolean(olderButton));
await olderButton.onclick(); await settle();
ok('更早历史携带 before 游标且末页隐藏按钮', requests.some((u) => u.includes('/messages?before=101')) && olderButton.hidden);
pagedHistory = false; navBtns[2].onclick();

console.log('\n[11] 聊天输入与操作状态');
globalThis.WebSocket = undefined;
navBtns[0].onclick(); await settle();
pick('#sesslist').querySelectorAll('.sessitem').find((el) => el.dataset.id === 's1').onclick({ target: {} }); await settle();
holdMessage = deferred();
const beforeCompose = writes.length;
pick('#input').value = '正在确认中文候选词';
pick('#input').onkeydown({ key: 'Enter', isComposing: true, preventDefault() {} });
await settle();
ok('组字期间 Enter 不发送且保留草稿', writes.length === beforeCompose && pick('#input').value === '正在确认中文候选词');
holdMessage.resolve(jsonRes({ events: [] })); holdMessage = null; await settle();
const operationSockets = [];
globalThis.WebSocket = class {
  constructor() { this.readyState = 1; this.sent = []; operationSockets.push(this); }
  send(raw) { this.sent.push(JSON.parse(raw)); }
  close() { this.readyState = 3; }
};
navBtns[0].onclick(); await settle();
const operationWs = operationSockets.at(-1); operationWs.onopen();
if (embedded) {
  const activeId = pick('#sesslist').querySelectorAll('.sessitem').find((el) => el.attrs['aria-current'] === 'true').dataset.id;
  const wsEvent = (event) => operationWs.onmessage({ data: JSON.stringify(event) });
  const rev = modelConfig(activeId).revision;
  wsEvent({ type: 'hello', busy: false, config: { model: 'model-a', revision: rev + 1 } });
  ok('重连 hello 同步当前会话模型', pick('#chatModel').value === 'model-a');
  holdModelSave = deferred();
  pick('#chatModel').value = 'model-b';
  const wsModelSave = pick('#chatModel').onchange();
  pick('#input').value = '保存完成前不得经 WS 发送';
  await pick('#sendBtn').onclick();
  await pick('#input').onkeydown({ key: 'Enter', preventDefault() {} });
  ok('模型保存期间 WS 按钮与 Enter 都不发送消息', operationWs.sent.length === 0 && pick('#input').value === '保存完成前不得经 WS 发送');
  const latest = { model: 'auto', revision: rev + 3 };
  wsEvent({ type: 'session_config', config: latest });
  modelConfigs.set(activeId, latest);
  holdModelSave.resolve(jsonRes({ config: { model: 'model-b', revision: rev + 2 } })); holdModelSave = null;
  await wsModelSave;
  ok('多页面广播优先于较旧的保存响应并恢复可发送', pick('#chatModel').value === 'auto' && !pick('#sendBtn').disabled && !pick('#chatModel').disabled);
}

operationWs.onmessage({ data: JSON.stringify({ type: 'busy', on: true }) });
pick('#input').value = '';
await pick('#sendBtn').onclick();
ok('生成中空草稿也可以点击停止', operationWs.sent.some((msg) => msg.type === 'stop'));
operationWs.onmessage({ data: JSON.stringify({ type: 'busy', on: false }) });
operationWs.onmessage({ data: JSON.stringify({ type: 'busy', on: true }) });
pick('#input').value = '下一条草稿';
const beforeBusyEnter = operationWs.sent.length;
pick('#input').onkeydown({ key: 'Enter', preventDefault() {} });
ok('生成中 Enter 不停止也不发送下一条草稿', operationWs.sent.length === beforeBusyEnter && pick('#input').value === '下一条草稿');
await pick('#sendBtn').onclick();
ok('停止不清空正在编辑的草稿', pick('#input').value === '下一条草稿');
operationWs.onmessage({ data: JSON.stringify({ type: 'busy', on: false }) });
pick('#input').value = '立即发送';
await pick('#sendBtn').onclick();
pick('#input').value = '等待下一轮';
pick('#input').onkeydown({ key: 'Enter', preventDefault() {} });
ok('WS 等待服务端确认时不会重复发送', operationWs.sent.filter((msg) => msg.type === 'user_message').length === 1 && pick('#input').value === '等待下一轮');
ok('生成中按钮名称与停止动作一致', pick('#sendBtn').getAttribute('aria-label') === '停止生成');
operationWs.onmessage({ data: JSON.stringify({ type: 'turn_done' }) });
ok('回合完成恢复发送按钮名称', pick('#sendBtn').getAttribute('aria-label') === '发送消息' && !pick('#sendBtn').disabled);
operationWs.onmessage({ data: JSON.stringify({ type: 'busy', on: true }) });
operationWs.onclose();
pick('#input').value = '断线后仍保留的草稿';
await pick('#sendBtn').onclick(); await settle();
ok('WS 断线后 REST 停止会重新读取会话而非永久等待事件', operationSockets.length === 2 && !pick('#sendBtn').disabled && pick('#input').value === '断线后仍保留的草稿');
navBtns[2].onclick(); delete globalThis.WebSocket;
navBtns[0].onclick(); await settle();
pick('#sesslist').querySelectorAll('.sessitem').find((el) => el.dataset.id === 's1').onclick({ target: {} }); await settle();
holdMessage = deferred();
pick('#input').value = '网络失败可恢复的草稿';
const sendingBefore = writes.filter((w) => w.url.endsWith('/s1/message')).length;
const pendingSend = pick('#sendBtn').onclick();
pick('#input').value = '下一条先写着';
pick('#input').onkeydown({ key: 'Enter', preventDefault() {} });
ok('REST 待定时 Enter 不重复提交且显示停止动作', writes.filter((w) => w.url.endsWith('/s1/message')).length === sendingBefore + 1 && pick('#sendBtn').getAttribute('aria-label') === '停止生成');
await pick('#sendBtn').onclick();
const beforeRepeatedStop = writes.filter((w) => w.url.endsWith('/s1/stop')).length;
await pick('#sendBtn').onclick();
ok('REST 生成时可停止且待确认停止不重复提交', beforeRepeatedStop > 0 && writes.filter((w) => w.url.endsWith('/s1/stop')).length === beforeRepeatedStop && pick('#input').value === '下一条先写着');
holdMessage.resolve(jsonRes({ error: { message: '发送失败测试' } }, 503)); holdMessage = null;
await pendingSend;
ok('发送失败恢复操作状态且不覆盖新草稿', pick('#sendBtn').getAttribute('aria-label') === '发送消息' && !pick('#sendBtn').disabled && pick('#input').value === '下一条先写着');
holdMessage = deferred();
pick('#input').value = '需要重试的原草稿';
const retrySend = pick('#sendBtn').onclick();
holdMessage.resolve(jsonRes({ error: { message: '发送失败测试' } }, 503)); holdMessage = null;
await retrySend;
ok('发送失败且未继续输入时恢复原草稿', pick('#input').value === '需要重试的原草稿');
navBtns[2].onclick();

console.log('\n[12] 消息滚动跟随');
const scrollSockets = [];
globalThis.WebSocket = class {
  constructor() { this.readyState = 1; scrollSockets.push(this); }
  send() {}
  close() { this.readyState = 3; }
};
navBtns[0].onclick(); await settle();
const scrollWs = scrollSockets.at(-1), scrollBox = pick('#msgs');
scrollBox.scrollHeight = 2000; scrollBox.clientHeight = 400; scrollBox.scrollTop = 600;
if (scrollBox.onscroll) scrollBox.onscroll();
scrollWs.onmessage({ data: JSON.stringify({ type: 'delta', text: '不应抢走阅读位置' }) });
ok('上翻历史后流式增量不拉到底部', scrollBox.scrollTop === 600);
ok('离开底部后显示回到最新消息入口', !pick('#latestMessages').hidden && Boolean(pick('#latestMessages').onclick));
if (pick('#latestMessages').onclick) pick('#latestMessages').onclick();
ok('点击最新消息恢复跟随并隐藏入口', scrollBox.scrollTop === 2000 && pick('#latestMessages').hidden);
scrollBox.scrollHeight = 2400;
scrollWs.onmessage({ data: JSON.stringify({ type: 'delta', text: '继续跟随' }) });
ok('恢复跟随后新输出继续贴底', scrollBox.scrollTop === 2400);
navBtns[2].onclick(); delete globalThis.WebSocket;

console.log('\n' + (fail ? '❌' : '✅') + ' 通过 ' + pass + ' 项，失败 ' + fail + ' 项\n');
process.exit(fail ? 1 : 0);
