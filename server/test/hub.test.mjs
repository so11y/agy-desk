import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AgyAcpHub, pickAutoAllowOption } from '../src/acp-hub.mjs';
import { fixtureDir } from './fixtures.mjs';

class TestHub extends AgyAcpHub {
  loadPinnedProjects() { return [this.defaultCwd]; }
  loadArchivedSessionIds() { return new Set(); }
  loadSettings() { return { defaultApprovalPolicy: 'ask' }; }
  readAccountProfile() { return null; }
  refreshSessionsSafe() {}
  constructor() {
    super({ defaultCwd: process.cwd() });
    this.connection = { agent: { notify() {} } };
    this.sessionId = 'session';
    this.status = 'connected';
    this.started = [];
  }
  request(_, params) {
    this.started.push(params.prompt[0].text);
    return new Promise((resolve, reject) => {
      this.finish = stopReason => resolve({ stopReason });
      this.fail = reject;
    });
  }
}

function oauthFixture(t) {
  const hub = new TestHub();
  hub.geminiRoot = fixtureDir(t);
  hub.isolatedDataPath = path.join(hub.geminiRoot, 'agy-desk');
  const cli = path.join(hub.geminiRoot, 'antigravity-cli');
  fs.mkdirSync(cli);
  fs.mkdirSync(hub.isolatedDataPath);
  const src = path.join(cli, 'antigravity-oauth-token');
  const dst = path.join(hub.isolatedDataPath, 'antigravity-oauth-token');
  const put = (file, email, time) => {
    fs.writeFileSync(file, JSON.stringify({ id_token_email: email, time }));
    fs.utimesSync(file, time, time);
  };
  put(src, 'a@example.invalid', 100);
  return { src, dst, put, sync: () => hub.ensureIsolatedDataDir() };
}

test('OAuth links by identity, follows account switch even with older mtime and respects logout', t => {
  const { src, dst, put, sync } = oauthFixture(t);
  sync();
  assert.equal(fs.statSync(src).nlink, 2);
  fs.unlinkSync(src);
  put(src, 'b@example.invalid', 50);
  sync();
  assert.equal(fs.statSync(src).nlink, 2);
  assert.equal(JSON.parse(fs.readFileSync(dst)).id_token_email, 'b@example.invalid');
  fs.unlinkSync(src);
  sync();
  assert.equal(fs.existsSync(dst), false);
});

test('only same-account refreshes can flow back to CLI', t => {
  const { src, dst, put, sync } = oauthFixture(t);
  put(dst, 'a@example.invalid', 200);
  sync();
  assert.equal(JSON.parse(fs.readFileSync(src)).time, 200);
  fs.unlinkSync(dst);
  put(dst, 'a@example.invalid', 150);
  sync();
  assert.equal(JSON.parse(fs.readFileSync(dst)).time, 200);
  assert.equal(fs.statSync(src).nlink, 2);
});

test('OAuth rejects symlinks on either token and junctions on parent directories', t => {
  const { src, dst, sync } = oauthFixture(t);
  const lstat = fs.lstatSync;
  for (const link of [src, dst, path.dirname(src), path.dirname(dst)]) {
    const stub = t.mock.method(fs, 'lstatSync', (file, opts) =>
      file === link ? { isSymbolicLink: () => true } : lstat(file, opts));
    assert.throws(sync, /OAuth/);
    stub.mock.restore();
  }
});

test('locked OAuth destination stays intact and only EXDEV permits copying', t => {
  const { src, dst, put, sync } = oauthFixture(t);
  put(dst, 'b@example.invalid', 20);
  const locked = () => { throw Object.assign(new Error('locked'), { code: 'EPERM' }); };
  const rename = t.mock.method(fs, 'renameSync', locked);
  assert.throws(sync, { code: 'EPERM' });
  rename.mock.restore();
  assert.equal(JSON.parse(fs.readFileSync(dst)).time, 20);
  assert.deepEqual(fs.readdirSync(path.dirname(dst)), [path.basename(dst)]);
  const link = t.mock.method(fs, 'linkSync', locked);
  assert.throws(sync, { code: 'EPERM' });
  link.mock.mockImplementation(() => { throw Object.assign(new Error(), { code: 'EXDEV' }); });
  sync();
  assert.equal(fs.readFileSync(src, 'utf8'), fs.readFileSync(dst, 'utf8'));
  assert.equal(fs.statSync(src).nlink, 1);
});

test('OAuth refuses to overwrite a CLI sign-in racing a same-account refresh', t => {
  const { src, dst, put, sync } = oauthFixture(t);
  put(dst, 'a@example.invalid', 200);
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (from, tmp) => {
    link(from, tmp);
    fs.unlinkSync(src);
    put(src, 'new@example.invalid', 300);
  });
  assert.throws(sync, { status: 409 });
  assert.equal(JSON.parse(fs.readFileSync(src)).id_token_email, 'new@example.invalid');
  assert.deepEqual(fs.readdirSync(path.dirname(src)), [path.basename(src)]);
});

test('Turbo flushes only explicit allow_once and preserves manual decisions', async () => {
  const hub = new TestHub();
  const turn = hub.sendPrompt('A');
  const always = { kind: 'allow_always', optionId: 'remember' };
  const once = { kind: 'ALLOW_ONCE', optionId: 'once' };
  assert.equal(pickAutoAllowOption([always, { name: 'Allow', optionId: 'approve' }]), null);
  const request = options => hub.handlePermissionRequest({ sessionId: 'session', options }, hub.generation);
  const manual = request([always]);
  const pending = request([always, once]);
  hub.setApprovalPolicy('turbo');
  assert.equal((await pending).outcome.optionId, 'once');
  assert.equal(request([once]).outcome.optionId, 'once');
  const another = request([always]);
  hub.setApprovalPolicy('ask');
  assert.equal(hub.pendingPermissions.size, 2);
  for (const id of hub.pendingPermissions.keys()) hub.resolvePermission(id, null);
  assert.equal((await manual).outcome.outcome, 'cancelled');
  assert.equal((await another).outcome.outcome, 'cancelled');
  hub.finish('end_turn');
  await turn;
});

for (const reason of ['error', 'refusal', 'max_tokens', 'max_turn_requests', 'cancelled', undefined]) {
  test('queue clears on ' + reason + ' and cannot run after a subsequent turn', async () => {
    const hub = new TestHub();
    const first = hub.sendPrompt('A');
    await hub.sendPrompt('B');
    if (reason === 'error') hub.fail(new Error('ACP failed'));
    else hub.finish(reason);
    await first;
    assert.equal(hub.queuedPrompts.length, 0);
    assert.equal(hub.snapshot().activeTurnId, null);
    const last = hub.sendPrompt('C');
    hub.finish('end_turn');
    await last;
    assert.deepEqual(hub.started, ['A', 'C']);
  });
}

test('FIFO drain is bound to session and turn, including stale cancellation and removal', async () => {
  const hub = new TestHub();
  assert.throws(() => hub.sendPrompt('stale', 'previous'), { status: 409 });
  const first = hub.sendPrompt('A', 'session');
  const a = hub.snapshot().activeTurnId;
  await hub.sendPrompt('B', 'session');
  await hub.sendPrompt('C');
  const [b] = hub.snapshot().queuedPrompts;
  hub.finish('end_turn');
  await first;
  assert.deepEqual(hub.started, ['A', 'B']);
  assert.equal(hub.removeQueuedPrompt(b.id), false);
  assert.notEqual(hub.snapshot().activeTurnId, a);
  assert.throws(() => hub.cancelTurn(a), { status: 409 });
  assert.equal(hub.turn.cancelling, false);
  hub.cancelTurn(hub.turn.id);
  assert.equal(hub.queuedPrompts.length, 0);
  assert.throws(() => hub.sendPrompt('D'), { status: 409 });
  hub.finish('cancelled');
  await new Promise(setImmediate);
  assert.equal(hub.turn, null);
});

test('queue budget counts UTF-8 bytes, exposes 240 characters, drains unabridged text', async () => {
  const hub = new TestHub();
  const first = hub.sendPrompt('A');
  const text = '文'.repeat(87381);
  await hub.sendPrompt(text);
  await hub.sendPrompt('X');
  assert.throws(() => hub.sendPrompt('Y'), { status: 413 });
  const [preview, x] = hub.snapshot().queuedPrompts;
  assert.equal(preview.text, text.slice(0, 240));
  assert.equal(hub.removeQueuedPrompt(x.id), true);
  await hub.sendPrompt('Z');
  hub.finish('end_turn');
  await first;
  assert.equal(hub.started[1], text);
  await hub.disconnect();
  hub.finish('end_turn');
  await new Promise(setImmediate);
  assert.equal(hub.started.length, 2);
  assert.equal(hub.queuedPrompts.length, 0);
});

test('default Turbo setting persists atomically, applies immediately, and broadcasts changes', t => {
  const dir = fixtureDir(t);
  const hub = new AgyAcpHub({ defaultCwd: dir, isolatedDataPath: dir });
  const events = [];
  hub.on('change', ev => events.push(ev.type));
  assert.throws(() => hub.setDefaultApprovalPolicy('invalid'), { status: 400 });
  hub.setApprovalPolicy('turbo');
  events.length = 0;
  hub.setDefaultApprovalPolicy('turbo');
  assert.deepEqual(events, ['config_changed']);
  assert.equal(hub.snapshot().defaultApprovalPolicy, 'turbo');
  assert.deepEqual(hub.loadSettings(), { defaultApprovalPolicy: 'turbo' });

  const reloaded = new AgyAcpHub({ defaultCwd: dir, isolatedDataPath: dir });
  assert.equal(reloaded.defaultApprovalPolicy, 'turbo');
  assert.equal(reloaded.approvalPolicy, 'turbo');

  hub.setDefaultApprovalPolicy('ask');
  assert.equal(hub.approvalPolicy, 'ask');
  assert.equal(hub.defaultApprovalPolicy, 'ask');
  assert.deepEqual(hub.loadSettings(), { defaultApprovalPolicy: 'ask' });
});
