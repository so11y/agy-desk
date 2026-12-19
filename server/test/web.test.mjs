import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';

const source = file => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const tick = () => new Promise(setImmediate);
function element() {
  const classes = new Set();
  return {
    style: { setProperty() {} }, dataset: {}, value: '', children: [], events: {},
    classList: {
      add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c),
      toggle: (c, on = !classes.has(c)) => on ? classes.add(c) : classes.delete(c),
    },
    addEventListener(event, fn) { this.events[event] = fn; },
    querySelectorAll: () => [], setAttribute(k, v) { this[k] = v; },
    replaceChildren() { this.children = []; },
    appendChild(child) { this.children.push(child); child.parent = this; },
    append(...nodes) { for (const node of nodes) this.appendChild(node); },
    remove() { this.parent.children = this.parent.children.filter(n => n !== this); },
    click() { this.clicked = true; this.onclick?.(); }, blur() {},
  };
}

function browser(width = 400, storage = new Map()) {
  const elements = {}, requests = [], sockets = [], uploads = [], revoked = [], events = {};
  const context = {
    document: {
      body: element(), documentElement: element(), createElement: element,
      getElementById: id => elements[id] ??= element(), addEventListener(name, fn) { events[name] = fn; },
    },
    location: { protocol: 'https:', host: 'example.invalid' },
    window: { innerHeight: 300, innerWidth: width, scrollY: 0, addEventListener() {} },
    localStorage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) },
    URL: { createObjectURL: file => 'blob:' + file.name, revokeObjectURL: url => revoked.push(url) },
    XMLHttpRequest: class {
      constructor() { this.upload = {}; this.headers = {}; uploads.push(this); }
      open(method, path) { Object.assign(this, { method, path }); }
      setRequestHeader(k, v) { this.headers[k] = v; }
      send(file) { this.file = file; }
      abort() { this.aborted = true; this.onloadend(); }
      reply(status, id) { this.status = status; this.response = { attachment: { id } }; this.onloadend(); }
    },
    createTimeline: () => ({ clear() {}, renderMessages() {} }),
    AbortController, setTimeout() {}, clearTimeout() {}, setInterval() {}, requestAnimationFrame() {},
    WebSocket: class { constructor() { sockets.push(this); } close() {} },
    fetch: (path, opts) => new Promise(resolve => requests.push({
      path, opts, reply: (data, status = 200) => resolve({ status, ok: status === 200, json: async () => data }),
    })),
  };
  vm.runInNewContext(source('public/js/app.js').replace(/^import .*$/gm, '') +
    '\n globalThis.state = () => ({ authRequired, snapshot, drafts });', context);
  elements.attachMenu.hidden = true;
  return { elements, requests, sockets, uploads, revoked, events, state: context.state };
}

const snapshot = revision => ({ instanceId: 'server', revision, agents: [],
  agy: { status: 'busy', sessionId: 'session', activeTurnId: 'turn', projects: [], pendingPermissions: [] } });

test('desktop sidebar preference survives reload and leaves the mobile drawer independent', () => {
  const storage = new Map();
  const desktop = browser(1024, storage).elements;
  desktop.menuBtn.onclick();
  assert.equal(desktop.appShell.classList.contains('sidebar-collapsed'), true);
  assert.equal(desktop.sidebar.inert, true);
  const mobile = browser(768, storage).elements;
  mobile.menuBtn.onclick();
  assert.equal(mobile.sidebar.classList.contains('open'), true);
  assert.equal(mobile.backdrop.classList.contains('show'), true);
  const restored = browser(769, storage).elements;
  assert.equal(restored.menuBtn['aria-expanded'], 'false');
  restored.menuBtn.onclick();
  assert.equal(restored.menuBtn['aria-expanded'], 'true');
});

const photo = { name: '截图.png', size: 450, type: 'image/png' };
test('upload retries and sends only IDs, shows queued count, and aborts on revoked pairing', async () => {
  const { elements, requests, uploads, revoked, state, sockets } = browser(1024);
  requests.shift().reply({ snapshot: snapshot(1) });
  await tick();
  elements.attachBtn.onclick();
  assert.equal(elements.filePicker.clicked, true);
  elements.filePicker.files = [photo];
  elements.filePicker.onchange();
  assert.equal(elements.sendBtn.disabled, true);
  assert.equal(uploads[0].headers['X-Upload-Name'], encodeURIComponent(photo.name));
  assert.equal(uploads[0].headers['X-Session-Id'], 'session');
  uploads[0].upload.onprogress({ lengthComputable: true, loaded: 1, total: 2 });
  assert.match(state().drafts[0].status.textContent, /50%/);
  uploads[0].reply(0);
  assert.equal(state().drafts[0].retry.hidden, false);
  state().drafts[0].retry.onclick();
  uploads[1].reply(201, 'photo');
  assert.equal(elements.sendBtn.disabled, false);
  elements.sendBtn.onclick();
  const send = requests.shift();
  assert.deepEqual(JSON.parse(send.opts.body), { text: '', sessionId: 'session', attachmentIds: ['photo'] });
  const next = snapshot(2);
  next.agy.queuedPrompts = [{ id: 'q', text: '', attachments: [{ name: photo.name }] }];
  send.reply({ snapshot: next });
  await tick();
  assert.deepEqual(revoked, ['blob:截图.png']);
  assert.equal(elements.attachmentTray.hidden, true);
  assert.match(elements.queueTray.children[1].children[0].textContent, /1 个附件/);
  elements.filePicker.onchange();
  sockets[0].onclose({ code: 4001 });
  assert.ok(uploads[2].aborted);
  assert.equal(state().drafts.length, 0);
  assert.equal(revoked.length, 2);
});

test('expired drafts retry with their original files and leave ready attachments intact', async () => {
  const { elements, requests, uploads, state, revoked } = browser();
  requests.shift().reply({ snapshot: snapshot(1) });
  await tick();
  const other = { name: 'keep.txt', size: 3, type: 'text/plain' };
  elements.filePicker.files = [photo, other];
  elements.filePicker.onchange();
  uploads[0].reply(201, 'expired');
  uploads[1].reply(201, 'valid');
  elements.promptInput.value = 'keep this';
  elements.sendBtn.onclick();
  requests.shift().reply({ ok: false, code: 'ATTACHMENT_EXPIRED', expiredIds: ['expired'] }, 409);
  await tick();
  const [stale, ready] = state().drafts;
  assert.equal(stale.id, null);
  assert.equal(stale.retry.hidden, false);
  assert.equal(stale.status.textContent, '已过期 · 点击重试');
  assert.equal(ready.id, 'valid');
  assert.equal(ready.retry.hidden, true);
  assert.equal(elements.sendBtn.disabled, true);
  assert.equal(elements.promptInput.value, 'keep this');
  assert.deepEqual(revoked, []);
  stale.retry.onclick();
  assert.equal(uploads.length, 3);
  assert.equal(uploads[2].file, photo);
  uploads[2].reply(201, 'fresh');
  assert.equal(elements.sendBtn.disabled, false);
  elements.sendBtn.onclick();
  const send = requests.shift();
  assert.deepEqual(JSON.parse(send.opts.body).attachmentIds, ['fresh', 'valid']);
  send.reply({ ok: true });
  await tick();
  assert.equal(state().drafts.length, 0);
  assert.equal(elements.promptInput.value, '');
  assert.deepEqual(revoked, ['blob:截图.png']);
});

test('expiry without individual IDs offers retry on every submitted draft', async () => {
  const { elements, requests, uploads, state } = browser();
  requests.shift().reply({ snapshot: snapshot(1) });
  await tick();
  elements.filePicker.files = [photo, photo];
  elements.filePicker.onchange();
  uploads[0].reply(201, 'a');
  uploads[1].reply(201, 'b');
  elements.sendBtn.onclick();
  requests.shift().reply({ code: 'ATTACHMENT_EXPIRED', expiredIds: [] }, 409);
  await tick();
  assert.equal(state().drafts.length, 2);
  assert.ok(state().drafts.every(d => d.id === null && !d.retry.hidden));
  assert.equal(elements.sendBtn.disabled, true);
});

test('mixed clipboard keeps native text insertion and disabled attachment intake never consumes paste', async () => {
  const { elements, requests, uploads } = browser();
  requests.shift().reply({ snapshot: snapshot(1) });
  await tick();
  const paste = elements.promptInput.events.paste;
  const mixed = {
    clipboardData: { files: [photo], getData(type) { assert.equal(type, 'text/plain'); return 'caption'; } },
    preventDefault() { assert.fail('text paste should remain native'); },
  };
  paste(mixed);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].file, photo);
  elements.attachBtn.disabled = true;
  paste(mixed);
  paste({ clipboardData: { files: [photo] }, preventDefault: mixed.preventDefault });
  assert.equal(uploads.length, 1);
});

test('touch menu, text paste, file paste, drop, remove, session change and upload 401', async () => {
  const { elements, events, requests, sockets, uploads, revoked, state } = browser();
  requests.shift().reply({ snapshot: snapshot(1) });
  await tick();
  elements.attachBtn.onclick();
  assert.equal(elements.attachMenu.hidden, false);
  elements.takePhoto.onclick();
  assert.equal(elements.cameraPicker.clicked, true);
  elements.promptInput.events.paste({ clipboardData: { files: [] } });
  let prevented = false;
  elements.promptInput.events.paste({ clipboardData: { files: [photo] }, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  uploads[0].reply(201, 'remove');
  state().drafts[0].remove.onclick();
  assert.equal(requests[0].path, '/api/attachments/remove');
  assert.deepEqual(JSON.parse(requests.shift().opts.body), { id: 'remove' });
  const drop = { dataTransfer: { types: ['Files'], files: [photo, photo, photo] }, preventDefault() {} };
  events.dragenter(drop);
  assert.equal(elements.dropOverlay.hidden, false);
  events.drop(drop);
  assert.equal(elements.dropOverlay.hidden, true);
  assert.equal(uploads.length, 3);
  uploads[1].reply(201, 'ok');
  assert.equal(uploads.length, 4);
  const next = snapshot(2);
  next.agy.sessionId = 'new';
  sockets[0].onmessage({ data: JSON.stringify({ snapshot: next }) });
  assert.ok(uploads[2].aborted && uploads[3].aborted);
  assert.equal(revoked.length, 4);
  events.drop(drop);
  uploads[4].reply(401);
  assert.equal(state().authRequired, true);
  assert.ok(uploads[5].aborted);
  assert.equal(revoked.length, 7);
});

test('timeline renders attachment-only messages and diffs attachment summaries safely', () => {
  const ctx = { document: { createElement: element } };
  vm.runInNewContext(source('public/js/timeline.js').replace(/^import .*$/gm, '').replace(/^export /gm, ''), ctx);
  const msg = { role: 'user', text: '', attachments: [{ name: '<img>.png' }] };
  const refs = ctx.createMessageDom(msg, () => {});
  assert.ok(ctx.updateMessageDom(refs, msg));
  assert.equal(refs.attachments.children[0].textContent, '<img>.png');
  assert.equal(refs.copyBtn.hidden, true);
  assert.equal(ctx.updateMessageDom(refs, msg), false);
  msg.attachments[0].name = 'other.pdf';
  assert.ok(ctx.updateMessageDom(refs, msg));
  assert.equal(refs.attachments.children[0].textContent, 'other.pdf');
});

test('browser binds sends and stops and discards a delayed 401 after re-pairing', async () => {
  const { elements, requests, state, sockets } = browser();
  requests.shift().reply({ snapshot: snapshot(1) });
  await tick();
  elements.promptInput.value = 'draft';
  elements.sendBtn.onclick();
  elements.stopBtn.onclick();
  const [send, cancel] = requests.splice(0);
  assert.deepEqual(JSON.parse(send.opts.body), { text: 'draft', sessionId: 'session' });
  assert.deepEqual(JSON.parse(cancel.opts.body), { turnId: 'turn' });
  sockets[0].onclose({ code: 4001 });
  assert.ok(send.opts.signal.aborted && cancel.opts.signal.aborted);
  assert.equal(state().authRequired, true);
  elements.tokenInput.value = 'synthetic';
  const pair = elements.pairBtn.onclick();
  requests.shift().reply({ ok: true });
  await pair;
  requests.shift().reply({ snapshot: snapshot(2) });
  await tick();
  // Simulate a response already buffered by the browser when abort() ran.
  send.reply({}, 401);
  cancel.reply({ snapshot: snapshot(3) });
  await tick();
  assert.equal(state().authRequired, false);
  assert.equal(state().snapshot.revision, 2);
  assert.equal(elements.promptInput.value, 'draft');
});

test('terminal statuses are visible only after completion and do not replace errors', () => {
  const context = {};
  vm.runInNewContext(source('public/js/timeline.js').replace(/^import .*$/gm, '').replace(/^export /gm, ''), context);
  const refs = { blockMap: new Map(), placeholder: element(), errEl: element() };
  const msg = { role: 'assistant', stopReason: 'refusal', streaming: true };
  context.updateMessageDom(refs, msg);
  assert.equal(refs.errEl.style.display, 'none');
  msg.streaming = false;
  context.updateMessageDom(refs, msg);
  assert.match(refs.errEl.textContent, /拒绝/);
  msg.error = 'failure';
  context.updateMessageDom(refs, msg);
  assert.match(refs.errEl.textContent, /failure/);
  context.updateMessageDom(refs, { ...msg, error: null, stopReason: 'end_turn' });
  assert.equal(refs.errEl.style.display, 'none');
});

test('chat routes pass expected IDs and stale queue removal returns 404', async () => {
  // Evaluate the HTTP handler with a fake transport, without starting discovery or a gateway.
  const server = source('src/server.mjs');
  const calls = [];
  const ctx = {
    http: { createServer: handler => handler }, Buffer, URL, stopping: false,
    requestContext: req => ({ pathname: req.url, remote: true, version: 1 }),
    tunnel: { tokenVersion: 1 }, buildRemoteSnapshot: () => ({}),
    hub: {
      sendPrompt: async (...args) => calls.push(args),
      cancelTurn: (...args) => calls.push(args),
      removeQueuedPrompt: () => false,
    },
  };
  vm.runInNewContext([
    server.slice(server.indexOf('function fail('), server.indexOf('// Use only configured origins')),
    server.slice(server.indexOf('async function readJsonBody'), server.indexOf('const clients =')),
    server.slice(server.indexOf('const server = http.createServer'), server.indexOf('const wss =')),
    'globalThis.handle = server;',
  ].join('\n'), ctx);
  async function post(route, body) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      method: 'POST', url: '/api/chat/' + route, headers: { 'content-type': 'application/json' },
    });
    const res = Object.assign(new EventEmitter(), {
      writeHead(status) { this.status = status; }, end(json) { this.data = JSON.parse(json); },
    });
    await ctx.handle(req, res);
    return res;
  }
  assert.equal((await post('prompt', { text: 'test', sessionId: 's' })).status, 202);
  assert.equal((await post('cancel', { turnId: 't' })).status, 200);
  assert.deepEqual(calls, [['test', 's', undefined], ['t']]);
  const stale = await post('queue/remove', { id: 'old' });
  assert.equal(stale.status, 404);
  assert.equal(stale.data.error, '排队消息已执行或不存在');
});

test('settings sheet toggles default Turbo and connects or disconnects ACP', async () => {
  const { elements, requests } = browser();
  requests.shift().reply({ snapshot: { ...snapshot(1), agy: { ...snapshot(1).agy, status: 'connected', defaultApprovalPolicy: 'ask' } } });
  await tick();
  assert.equal(elements.defaultTurboToggle.checked, false);
  assert.equal(elements.settingsAcpBtn.textContent, '断开连接');

  elements.defaultTurboToggle.checked = true;
  const save = elements.defaultTurboToggle.onchange();
  const req1 = requests.shift();
  assert.equal(req1.path, '/api/settings');
  assert.deepEqual(JSON.parse(req1.opts.body), { defaultApprovalPolicy: 'turbo' });
  req1.reply({ ok: true, snapshot: { ...snapshot(2), agy: { ...snapshot(2).agy, status: 'connected', defaultApprovalPolicy: 'turbo', approvalPolicy: 'turbo' } } });
  await save;
  assert.equal(elements.defaultTurboToggle.checked, true);

  const disc = elements.settingsAcpBtn.onclick();
  const req2 = requests.shift();
  assert.equal(req2.path, '/api/agents/agy/disconnect');
  req2.reply({ ok: true, snapshot: { ...snapshot(3), agy: { ...snapshot(3).agy, status: 'disconnected', defaultApprovalPolicy: 'turbo' } } });
  await disc;
  assert.equal(elements.settingsAcpBtn.textContent, '连接');

  const conn = elements.settingsAcpBtn.onclick();
  const req3 = requests.shift();
  assert.equal(req3.path, '/api/agents/agy/connect');
  req3.reply({ ok: true, snapshot: { ...snapshot(4), agy: { ...snapshot(4).agy, status: 'connected', defaultApprovalPolicy: 'turbo' } } });
  await conn;
  assert.equal(elements.settingsAcpBtn.textContent, '断开连接');
});
