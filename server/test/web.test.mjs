import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';

const source = file => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const tick = () => new Promise(setImmediate);
const element = () => ({
  style: { setProperty() {} }, dataset: {}, value: '',
  classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  querySelectorAll: () => [], addEventListener() {}, setAttribute() {}, replaceChildren() {},
});

function browser() {
  const elements = {}, requests = [], sockets = [];
  const context = {
    document: {
      body: element(), documentElement: element(), createElement: element,
      getElementById: id => elements[id] ??= element(), addEventListener() {},
    },
    location: { protocol: 'https:', host: 'example.invalid' },
    window: { innerHeight: 300, innerWidth: 400, scrollY: 0, addEventListener() {} },
    createTimeline: () => ({ clear() {}, renderMessages() {} }),
    AbortController, setTimeout() {}, clearTimeout() {}, setInterval() {}, requestAnimationFrame() {},
    WebSocket: class { constructor() { sockets.push(this); } close() {} },
    fetch: (path, opts) => new Promise(resolve => requests.push({
      path, opts, reply: (data, status = 200) => resolve({ status, ok: status === 200, json: async () => data }),
    })),
  };
  vm.runInNewContext(source('public/js/app.js').replace(/^import .*$/gm, '') +
    '\n globalThis.state = () => ({ authRequired, snapshot });', context);
  return { elements, requests, sockets, state: context.state };
}

const snapshot = revision => ({ instanceId: 'server', revision, agents: [],
  agy: { status: 'busy', sessionId: 'session', activeTurnId: 'turn', projects: [], pendingPermissions: [] } });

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
  assert.deepEqual(calls, [['test', 's'], ['t']]);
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
