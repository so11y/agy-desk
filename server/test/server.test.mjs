import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { AttachmentStore } from '../src/attachments.mjs';
import { fixtureDir } from './fixtures.mjs';

const source = fs.readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
const origin = 'https://example.invalid';
const headers = { host: 'localhost:3188', origin, cookie: 'agy_desk_token=test',
  'content-type': 'application/octet-stream', 'x-session-id': 's', 'x-upload-name': encodeURIComponent('图.png') };

function gateway(t) {
  const attachments = new AttachmentStore({ baseDir: fixtureDir(t) });
  t.after(() => attachments.close());
  const calls = [];
  const ctx = {
    http: { createServer: handler => handler }, Buffer, URL, crypto, stopping: false, PORT: 3188,
    os: { networkInterfaces: () => ({}) }, adminToken: 'unused', attachments,
    tunnel: { tokenVersion: 1, publicUrl: origin, verifyToken: value => value === 'test' },
    buildRemoteSnapshot: () => ({}), STATIC_FILES: new Map([['/', ['public/index.html', 'text/html']]]),
    fs: { createReadStream: () => ({ on() {}, pipe() {} }) }, path: { join() {}, dirname() {} }, scriptPath: '',
    hub: { sessionId: 's', generation: 1, sendPrompt: async (...args) => calls.push(args) },
  };
  // Run the real request context and handler without listening or starting agent discovery.
  vm.runInNewContext([
    source.slice(source.indexOf('function equalToken'), source.indexOf('const clients =')),
    source.slice(source.indexOf('const server = http.createServer'), source.indexOf('const wss =')),
    'globalThis.handle = server;',
  ].join('\n'), ctx);
  async function request(url, data, extra = {}, prepare) {
    const json = data && typeof data === 'object' && !data[Symbol.iterator] && !data[Symbol.asyncIterator];
    const req = Object.assign(Readable.from(json ? [Buffer.from(JSON.stringify(data))] : data || []), {
      method: data ? 'POST' : 'GET', url, socket: { remoteAddress: '127.0.0.1' },
      headers: { ...headers, ...(json ? { 'content-type': 'application/json' } : {}), ...extra },
    });
    const res = Object.assign(new EventEmitter(), {
      setHeader(key, value) { this[key] = value; },
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(body) { this.data = JSON.parse(body); },
    });
    prepare?.(req, res);
    await ctx.handle(req, res);
    return res;
  }
  return { request, ctx, calls };
}

const route = '/api/attachments/upload';
test('binary upload requires pairing, correct host, origin, session and content type', async t => {
  const { request, ctx } = gateway(t);
  const chunks = [Buffer.from('hello')];
  for (const [extra, expected] of [
    [{ cookie: '' }, 401], [{ origin: undefined }, 403], [{ origin: 'https://invalid.invalid' }, 403],
    [{ host: 'invalid.invalid' }, 403], [{ 'x-session-id': 'stale' }, 409],
    [{ 'content-type': 'text/plain' }, 415], [{ 'x-upload-name': '%xx' }, 400],
  ]) {
    const res = await request(route, chunks, extra);
    assert.equal(res.status, expected);
    assert.equal(res.headers.Connection, 'close');
  }
  assert.equal(ctx.attachments.bytes, 0);
  const rotated = await request(route, (async function* () {
    yield Buffer.from('partial');
    ctx.tunnel.tokenVersion++;
  })());
  assert.equal(rotated.status, 401);
  const switched = await request(route, (async function* () {
    yield Buffer.from('partial');
    ctx.hub.sessionId = 'different';
  })());
  assert.equal(switched.status, 409);
  assert.equal(ctx.attachments.bytes, 0);
  assert.equal(ctx.attachments.entries.size, 0);
});

test('binary POST bypasses JSON size cap, returns only metadata and supports prompt and draft removal', async t => {
  const { request, calls, ctx } = gateway(t);
  const res = await request(route, [Buffer.alloc(3 * 1024 * 1024)], { 'x-upload-mime': 'image/png' });
  assert.equal(res.status, 201);
  const { id, name, mimeType, size } = res.data.attachment;
  assert.equal(name, '图.png');
  assert.equal(mimeType, 'application/octet-stream');
  assert.equal(size, 3 * 1024 * 1024);
  assert.ok(JSON.stringify(res.data).length < 300);
  const prompt = await request('/api/chat/prompt', { text: '', sessionId: 's', attachmentIds: [id] });
  assert.equal(prompt.status, 202);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['', 's', [id]]]);
  assert.equal((await request('/api/attachments/remove', { id })).status, 200);
  assert.equal((await request('/api/attachments/remove', { id })).status, 404);
  assert.equal(ctx.attachments.bytes, 0);
});

test('disconnected uploads discard partial and committed drafts, including a close before response finish', async t => {
  const { request, ctx } = gateway(t);
  const store = ctx.attachments;
  let res;
  const capture = (_, response) => { res = response; };
  await request(route, (async function* () {
    yield Buffer.from('part');
    res.emit('close');
    yield Buffer.from('more');
  })(), {}, capture);
  assert.equal(store.entries.size, 0);
  assert.equal(store.bytes, 0);

  const upload = store.upload.bind(store);
  const mock = t.mock.method(store, 'upload', async (...args) => {
    const attachment = await upload(...args);
    assert.equal(store.entries.get(attachment.id).state, 'ready');
    res.emit('close');
    return attachment;
  });
  await request(route, [Buffer.from('done')], {}, capture);
  assert.equal(res.status, undefined);
  assert.equal(store.entries.size, 0);
  mock.mock.restore();

  const unflushed = await request(route, [Buffer.from('ready')]);
  assert.equal(unflushed.status, 201);
  unflushed.emit('close');
  assert.equal(store.entries.size, 0);
  const flushed = await request(route, [Buffer.from('retained')]);
  flushed.writableFinished = true;
  flushed.emit('close');
  assert.equal(store.entries.size, 1);
});

test('413 with an unread upload body closes the connection and releases staging bytes', async t => {
  const { request, ctx } = gateway(t);
  const res = await request(route, [Buffer.alloc(10 * 1024 * 1024), Buffer.from('x'), Buffer.from('unread')],
    {}, req => { req.complete = false; });
  assert.equal(res.status, 413);
  assert.equal(res.headers.Connection, 'close');
  assert.equal(ctx.attachments.bytes, 0);
  assert.equal(ctx.attachments.entries.size, 0);
});

test('admin and proxied remote uploads have separate rate budgets on loopback', async t => {
  const { request, ctx } = gateway(t);
  ctx.attachments.maxStartsPerMinute = 1;
  const data = [Buffer.from('x')];
  const admin = { origin: undefined, cookie: '', 'x-agy-desktop-token': ctx.adminToken };
  assert.equal((await request(route, data)).status, 201);
  assert.equal((await request(route, data)).status, 429);
  assert.equal((await request(route, data, admin)).status, 201);
  assert.equal((await request(route, data, admin)).status, 429);
  assert.deepEqual([...ctx.attachments.clients.keys()], ['remote:127.0.0.1', 'admin']);
});

test('prompt HTTP errors preserve attachment expiry details', async t => {
  const { request, ctx } = gateway(t);
  ctx.hub.sendPrompt = (_, sessionId, ids) => ctx.attachments.claim(ids, sessionId);
  const res = await request('/api/chat/prompt', { sessionId: 's', attachmentIds: ['one', 'two'] });
  assert.equal(res.status, 409);
  assert.equal(res.data.code, 'ATTACHMENT_EXPIRED');
  assert.deepEqual(res.data.expiredIds, ['one', 'two']);
});

test('page keeps strict CSP and permits local blob thumbnails', async t => {
  const { request } = gateway(t);
  const policy = (await request('/'))['Content-Security-Policy'];
  for (const directive of ["frame-ancestors 'none'", "object-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' blob:"]) {
    assert.ok(policy.split('; ').includes(directive));
  }
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /<script\b(?![^>]*\bsrc=)|<style\b|\s(?:style|on\w+)\s*=/i);
});
