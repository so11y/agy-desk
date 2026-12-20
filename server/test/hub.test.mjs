import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { AttachmentStore } from '../src/attachments.mjs';
import { AgyAcpHub, pickAutoAllowOption } from '../src/acp-hub.mjs';
import { fixtureDir } from './fixtures.mjs';

class TestHub extends AgyAcpHub {
  loadPinnedProjects() { return [this.defaultCwd]; }
  loadArchivedSessionIds() { return new Set(); }
  loadSettings() { return { defaultApprovalPolicy: 'ask' }; }
  readAccountProfile() { return null; }
  refreshSessionsSafe() {}
  constructor(attachments) {
    super({ defaultCwd: process.cwd(), attachments });
    this.connection = { agent: { notify() {} } };
    this.capabilities = { promptCapabilities: { image: true, audio: true, embeddedContext: true } };
    this.sessionId = 'session';
    this.status = 'connected';
    this.started = [];
  }
  request(_, params) {
    this.prompt = params.prompt;
    this.started.push(params.prompt[0].text);
    return new Promise((resolve, reject) => {
      this.finish = stopReason => resolve({ stopReason });
      this.fail = reject;
      this.emit('dispatched');
    });
  }
}

function withFiles(t) {
  const store = new AttachmentStore({ baseDir: fixtureDir(t) });
  t.after(() => store.close());
  const hub = new TestHub(store);
  const upload = () => store.upload(Readable.from([Buffer.from('private payload')]), {
    name: 'code.js', sessionId: hub.sessionId, client: 'test', checkCurrent() {},
  });
  return { hub, store, upload };
}

test('attachment-only turns reserve synchronously and FIFO snapshots contain only summaries', async t => {
  const { hub, store, upload } = withFiles(t);
  const a = await upload(), b = await upload();
  assert.throws(() => hub.sendPrompt('', 'stale', [a.id]), { status: 409 });
  assert.throws(() => hub.sendPrompt('', 'session', 'x'), { status: 400 });
  const first = hub.sendPrompt('', 'session', [a.id]);
  assert.equal(hub.status, 'busy');
  assert.equal(hub.sessionTitle, 'code.js');
  assert.throws(() => hub.sendPrompt('again', 'session', [a.id]), { status: 409 });
  await hub.sendPrompt('next', 'session', [b.id]);
  assert.deepEqual(hub.snapshot().queuedPrompts[0].attachments, [b]);
  assert.deepEqual(hub.snapshot().messages[0].attachments, [a]);
  assert.doesNotMatch(JSON.stringify(hub.snapshot()), /private payload|file:\/\/\//);
  await new Promise(resolve => hub.once('dispatched', resolve));
  assert.equal(hub.prompt.length, 1);
  assert.equal(hub.prompt[0].resource.text, 'private payload');
  const second = new Promise(resolve => hub.once('dispatched', resolve));
  hub.finish('end_turn');
  await first;
  await second;
  assert.equal(hub.prompt[0].text, 'next');
  assert.equal(hub.prompt[1].resource.text, 'private payload');
  hub.finish('end_turn');
  await new Promise(setImmediate);
  assert.equal(store.bytes, 0);
});

test('snapshot exposes only negotiated prompt capability booleans', () => {
  const hub = new TestHub();
  hub.capabilities = { promptCapabilities: { image: true, audio: false, extra: 'private' } };
  assert.deepEqual(hub.snapshot().promptCapabilities, { image: true, audio: false, embeddedContext: false });
  hub.capabilities = null;
  assert.deepEqual(hub.snapshot().promptCapabilities, { image: false, audio: false, embeddedContext: false });
});

test('hub passes negotiated capabilities through direct and queued attachment claims', async t => {
  const { hub, store, upload } = withFiles(t);
  const a = await upload(), b = await upload();
  hub.capabilities = { promptCapabilities: { embeddedContext: false } };
  const dispatched = new Promise(resolve => hub.once('dispatched', resolve));
  const first = hub.sendPrompt('', 'session', [a.id]);
  await dispatched;
  assert.equal(hub.prompt[0].type, 'resource_link');
  hub.capabilities = null;
  await hub.sendPrompt('queued', 'session', [b.id]);
  const second = new Promise(resolve => hub.once('dispatched', resolve));
  hub.finish('end_turn');
  await first;
  await second;
  assert.equal(hub.prompt[1].type, 'resource_link');
  hub.finish('end_turn');
  await new Promise(setImmediate);
  assert.equal(store.entries.get(a.id).state, 'released');
  assert.equal(store.entries.get(b.id).state, 'released');
});

test('queue removal, cancel, failure, session change and runtime cleanup release references', async t => {
  const { hub, store, upload } = withFiles(t);
  const first = hub.sendPrompt('A');
  await hub.sendPrompt('', 'session', [(await upload()).id]);
  assert.equal(hub.removeQueuedPrompt(hub.queuedPrompts[0].id), true);
  assert.equal(store.bytes, 0);
  await hub.sendPrompt('', 'session', [(await upload()).id]);
  hub.cancelTurn(hub.turn.id);
  assert.equal(store.bytes, 0);
  hub.finish('cancelled');
  await first;
  const error = hub.sendPrompt('B');
  await hub.sendPrompt('', 'session', [(await upload()).id]);
  hub.fail(new Error('error'));
  await error;
  assert.equal(store.bytes, 0);
  await upload();
  hub.commitSession(process.cwd(), 'other', 'other', {});
  assert.equal(store.bytes, 0);
  const last = hub.sendPrompt('', 'other', [(await upload()).id]);
  hub.cleanupRuntime(null);
  await last;
  store.sweep();
  assert.equal(store.bytes, 0);
  assert.deepEqual(hub.started, ['A', 'B']);
});

test('cancel while reading skips ACP dispatch and releases files', async t => {
  const { hub, store, upload } = withFiles(t);
  const turn = hub.sendPrompt('', 'session', [(await upload()).id]);
  hub.cancelTurn(hub.turn.id);
  await turn;
  assert.deepEqual(hub.started, []);
  assert.equal(hub.messages.at(-1).stopReason, 'cancelled');
  assert.equal(store.bytes, 0);
});

test('attachment request failures cannot echo the ACP payload into history', async t => {
  const { hub, store, upload } = withFiles(t);
  const file = await upload();
  const dispatched = new Promise(resolve => hub.once('dispatched', resolve));
  const turn = hub.sendPrompt('read', 'session', [file.id]);
  await dispatched;
  hub.fail(new Error(JSON.stringify(hub.prompt)));
  await turn;
  assert.match(hub.messages.at(-1).error, /附件/);
  assert.doesNotMatch(JSON.stringify(hub.snapshot()), /private payload|file:\/\/\//);
  assert.equal(store.bytes, 0);
});

test('staged user replay merges chunks with or without message IDs and never stores content bytes', async () => {
  const hub = new TestHub();
  hub.request = async () => {
    const push = (content, messageId) => hub.handleSessionUpdate({ sessionId: 'loaded',
      update: { sessionUpdate: 'user_message_chunk', content, messageId } }, hub.generation);
    push({ type: 'text', text: 'hello' });
    push({ type: 'resource_link', uri: 'file:///C:/dir/test%20one.doc', size: 12 });
    push({ type: 'image', mimeType: 'image/png', data: 'private bytes' });
    push({ type: 'audio', mimeType: 'audio/wav', data: 'private bytes' });
    push({ type: 'resource', resource: { uri: 'file:///C:/dir/test.pdf', mimeType: 'application/pdf', blob: 'private bytes' } });
    push({ type: 'text', text: 'two' }, '2');
    push({ type: 'resource', resource: { uri: 'file:///a.txt', text: 'private bytes' } }, '2');
    assert.equal(hub.messages.length, 0);
    return {};
  };
  await hub.loadSession('loaded', process.cwd());
  assert.equal(hub.messages.length, 2);
  assert.equal(hub.messages[0].text, 'hello');
  assert.deepEqual(hub.messages[0].attachments.map(a => a.name), ['test one.doc', '图片', '音频', 'test.pdf']);
  assert.equal(hub.messages[1].attachments[0].name, 'a.txt');
  assert.doesNotMatch(JSON.stringify(hub.snapshot()), /private bytes|file:\/\/\//);
});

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
