import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { AttachmentStore, safeBasename, sniffFile } from '../src/attachments.mjs';
import { fixtureDir } from './fixtures.mjs';

const MiB = 1024 * 1024;
const minute = 60_000;
const allCapabilities = { image: true, audio: true, embeddedContext: true };
function setup(t, options = {}) {
  const baseDir = fixtureDir(t);
  let now = Date.now();
  const store = new AttachmentStore({ baseDir, now: () => now, ...options });
  t.after(() => store.close());
  const upload = (name, ...chunks) => store.upload(Readable.from(chunks), {
    name, sessionId: 's', client: 'browser', checkCurrent() {},
  });
  return { store, baseDir, upload, advance: ms => { now += ms; store.sweep(); } };
}

test('safe win32 leaf names preserve extensions and neutralize device paths and ADS', () => {
  assert.equal(safeBasename('../..\\dir\\hello.txt'), 'hello.txt');
  assert.equal(safeBasename('a:b:c?\x00<>.txt .'), 'bc.txt');
  for (const name of ['CON', 'prn.txt', 'Aux', 'NUL .csv', 'com1.dat', 'LPT9', 'COM²']) {
    assert.equal(safeBasename(name), '_' + name.replace(' .', '.'));
  }
  assert.equal(safeBasename('..'), 'attachment.bin');
  assert.equal(safeBasename('x'.repeat(300) + '.jpeg'), 'x'.repeat(115) + '.jpeg');
});

test('filenames replace lone surrogates without depending on newer String APIs', t => {
  if (String.prototype.toWellFormed) {
    t.mock.method(String.prototype, 'toWellFormed', () => assert.fail('unavailable on Node 18'));
  }
  assert.equal(safeBasename('a\uD800b\uDFFF📎.txt'), 'a\uFFFDb\uFFFD📎.txt');
  const stem = 'x'.repeat(115);
  assert.equal(safeBasename(stem + '📎.txt'), stem + '\uFFFD.txt');
});

test('setup and stream failures never consume the last active slot', async t => {
  const { store, upload } = setup(t, { maxActivePerClient: 1 });
  await assert.rejects(upload({ toString() { throw new Error('bad name'); } }), /bad name/);
  await assert.rejects(store.upload(Readable.from([Buffer.from('partial')]), {
    name: 'partial', sessionId: 's', client: 'browser', checkCurrent() { throw new Error('closed'); },
  }), { status: 500 });
  await upload('next', Buffer.from('ok'));
  assert.equal(store.clients.get('browser').active, 0);
  assert.equal(store.bytes, 2);
});

test('sniffing uses actual media signatures and rejects invalid UTF-8 and NUL for text', () => {
  for (const [bytes, mime] of [
    ['\x89PNG\r\n\x1a\n', 'image/png'], ['\xff\xd8\xff', 'image/jpeg'], ['GIF89a', 'image/gif'],
    ['RIFF....WEBP', 'image/webp'], ['RIFF....WAVE', 'audio/wav'], ['ID3', 'audio/mpeg'],
    ['fLaC', 'audio/flac'], ['OggS....OpusHead', 'audio/ogg'], ['%PDF-1.4', 'application/pdf'],
    ['ordinary', 'text/plain'], ['a\x00', 'application/octet-stream'], ['\xfe', 'application/octet-stream'],
  ]) assert.equal(sniffFile(Buffer.from(bytes, 'latin1'), 'fake.png'), mime);
});

test('the staging root rejects junctions and links before storing files', t => {
  const baseDir = fixtureDir(t);
  const original = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (dir, opts) => dir === baseDir ? { isSymbolicLink: () => true } : original(dir, opts));
  assert.throws(() => new AttachmentStore({ baseDir }), /链接/);
});

test('restore skips malformed UUID entries without traversing links or deleting debris', t => {
  const baseDir = fixtureDir(t);
  const directory = () => {
    const dir = path.join(baseDir, randomUUID());
    fs.mkdirSync(dir);
    return dir;
  };
  const linked = directory();
  const debris = directory();
  fs.writeFileSync(path.join(debris, 'desktop.ini'), 'debris');
  fs.writeFileSync(path.join(debris, 'draft'), 'data');
  fs.writeFileSync(path.join(baseDir, randomUUID()), 'not a directory');
  fs.mkdirSync(path.join(directory(), 'subdir'));
  fs.mkdirSync(path.join(directory(), '.sent'));
  const valid = directory();
  fs.writeFileSync(path.join(valid, 'good.txt'), 'good');
  const lstat = fs.lstatSync;
  const readDir = fs.readdirSync;
  let traversed = false;
  const statMock = t.mock.method(fs, 'lstatSync', (dir, opts) =>
    dir === linked ? { isSymbolicLink: () => true } : lstat(dir, opts));
  const readMock = t.mock.method(fs, 'readdirSync', (dir, opts) => {
    if (dir === linked) traversed = true;
    return readDir(dir, opts);
  });
  let now = Date.now();
  const store = new AttachmentStore({ baseDir, now: () => now });
  t.after(() => store.close());
  assert.deepEqual([...store.entries.keys()], [path.basename(valid)]);
  assert.equal(store.bytes, 4);
  now += 31 * minute;
  store.sweep();
  assert.equal(fs.existsSync(valid), false);
  assert.equal(fs.readdirSync(baseDir).length, 5);
  assert.equal(fs.readdirSync(debris).length, 2);
  assert.equal(traversed, false);
  statMock.mock.restore();
  readMock.mock.restore();
});

test('streams map to ACP blocks with readable private URIs, release and expire by use', async t => {
  const { store, upload, advance, baseDir } = setup(t);
  const utf = Buffer.from('测试');
  const files = [
    await upload('image.png', Buffer.from('GIF'), Buffer.from('89a')),
    await upload('audio', Buffer.from('ID3')),
    await upload('文 件.json', utf.subarray(0, 2), utf.subarray(2)),
    await upload('doc', Buffer.from('%PDF-1.5')),
    await upload('../文 件.json', Buffer.from([0, 1])),
  ];
  const refs = store.claim(files.map(f => f.id), 's', allCapabilities);
  assert.deepEqual(refs, files);
  advance(31 * minute);
  const blocks = await store.buildPromptBlocks(refs);
  assert.deepEqual(blocks.map(b => b.type), ['image', 'audio', 'resource', 'resource', 'resource_link']);
  assert.equal(blocks[0].data, Buffer.from('GIF89a').toString('base64'));
  assert.equal(blocks[2].resource.text, '测试');
  assert.equal(blocks[2].resource.mimeType, 'application/json');
  assert.equal(blocks[3].resource.blob, Buffer.from('%PDF-1.5').toString('base64'));
  assert.equal(fileURLToPath(blocks[4].uri), path.join(baseDir, files[4].id, '文 件.json'));
  store.release(refs, true);
  assert.deepEqual(fs.readdirSync(baseDir), [files[4].id]);
  advance(24 * 60 * minute);
  assert.equal(store.bytes, 0);
  assert.deepEqual(fs.readdirSync(baseDir), []);
});

test('claim validates all files atomically, binds sessions and budgets aggregate text and PDF', async t => {
  const { store, upload } = setup(t);
  const a = await upload('one', Buffer.alloc(128 * 1024, 97));
  const b = await upload('two', Buffer.from('a'));
  const c = await upload('three', Buffer.from('%PDF-'), Buffer.alloc(8 * MiB));
  assert.throws(() => store.claim([a.id], 'other'), { status: 409 });
  assert.throws(() => store.claim([a.id, 'invalid'], 's'), { status: 409 });
  assert.throws(() => store.claim([a.id, a.id], 's'), { status: 400 });
  assert.throws(() => store.claim(Array(6).fill(a.id), 's'), { status: 413 });
  const refs = store.claim([a.id, b.id, c.id], 's', allCapabilities);
  assert.throws(() => store.claim([b.id], 's'), { status: 409 });
  assert.throws(() => store.remove(a.id, 's'), { status: 404 });
  assert.deepEqual((await store.buildPromptBlocks(refs)).map(b => b.type), ['resource', 'resource_link', 'resource_link']);
  store.release(refs);
  assert.equal(store.bytes, 0);
});

test('counts actual bytes, cleans failed uploads, checks media, message and staging quotas', async t => {
  const { store, upload, baseDir } = setup(t);
  const large = Buffer.alloc(10 * MiB);
  await assert.rejects(upload('large', large, Buffer.from('x')), { status: 413 });
  assert.equal(store.bytes, 0);
  assert.deepEqual(fs.readdirSync(baseDir), []);
  store.bytes = 500 * MiB;
  await assert.rejects(upload('over', Buffer.from('x')), { status: 413 });
  store.bytes = 0;
  const a = await upload('image', Buffer.from('GIF89a'), large.subarray(0, 8 * MiB));
  assert.throws(() => store.claim([a.id], 's', allCapabilities), /8 MiB/);
  const b = await upload('file', large);
  const c = await upload('file', large);
  assert.throws(() => store.claim([a.id, b.id, c.id], 's'), /20 MiB/);
});

test('disabled or missing ACP capabilities fall back to links with 24-hour retention', async t => {
  const { store, upload, advance } = setup(t);
  for (const caps of [undefined, { image: false, audio: false, embeddedContext: false },
    { image: 1, audio: 'true', embeddedContext: 'yes' }]) {
    const files = [
      await upload('image', Buffer.from('GIF89a')), await upload('audio', Buffer.from('ID3')),
      await upload('text', Buffer.from('abc')), await upload('pdf', Buffer.from('%PDF-1.6')),
    ];
    const refs = store.claim(files.map(f => f.id), 's', caps);
    const blocks = await store.buildPromptBlocks(refs);
    assert.deepEqual(blocks.map(b => b.type), Array(4).fill('resource_link'));
    store.release(refs, true);
    advance(24 * 60 * minute - 1);
    for (const block of blocks) assert.ok(fs.existsSync(fileURLToPath(block.uri)));
    advance(1);
    assert.equal(store.bytes, 0);
  }
});

test('unsupported media consumes no inline budget for supported audio and PDF', async t => {
  const { store, upload } = setup(t);
  const image = await upload('image', Buffer.from('GIF89a'), Buffer.alloc(8 * MiB));
  const audio = await upload('audio', Buffer.from('ID3'));
  const pdf = await upload('doc', Buffer.from('%PDF-1.4'));
  const refs = store.claim([image.id, audio.id, pdf.id], 's', { audio: true, embeddedContext: true });
  assert.deepEqual((await store.buildPromptBlocks(refs)).map(b => b.type), ['resource_link', 'audio', 'resource']);
  store.release(refs);
});

test('claim lists all invalid IDs without claiming remaining ready drafts', async t => {
  const { store, upload } = setup(t);
  const old = await upload('expired');
  const valid = await upload('valid');
  store.entries.get(old.id).expires = store.now();
  assert.throws(() => store.claim(['unknown', valid.id, old.id], 's'), {
    status: 409, code: 'ATTACHMENT_EXPIRED', expiredIds: ['unknown', old.id],
  });
  assert.deepEqual(store.claim([valid.id], 's'), [valid]);
});

test('default limits allow two browser pairs at once and sixty starts per minute', async t => {
  const { upload, advance } = setup(t);
  const four = Array.from({ length: 4 }, () => upload('draft'));
  await assert.rejects(upload('fifth'), { status: 429 });
  await Promise.all(four);
  for (let i = 4; i < 60; i++) await upload('draft');
  await assert.rejects(upload('over'), { status: 429 });
  advance(minute);
  await upload('next');
});

test('custom limits allow two active streams and thirty starts per minute per client', async t => {
  const { store, upload, advance } = setup(t, { maxActivePerClient: 2, maxStartsPerMinute: 30 });
  const first = upload('a', Buffer.from('abc'));
  const second = upload('b', Buffer.from('abc'));
  await assert.rejects(upload('c'), { status: 429 });
  await Promise.all([first, second]);
  for (let i = 2; i < 30; i++) await upload('a');
  await assert.rejects(upload('over'), { status: 429 });
  advance(minute);
  await upload('again');
  advance(30 * minute);
  assert.equal(store.entries.size, 0);
});

test('sweep retries locked files and recovers draft and link deadlines after restart', async t => {
  const { store, upload, baseDir, advance } = setup(t);
  const first = await upload('draft', Buffer.from('abc'));
  const busy = t.mock.method(fs, 'rmdirSync', () => { throw Object.assign(new Error(), { code: 'EBUSY' }); });
  store.remove(first.id, 's');
  busy.mock.restore();
  assert.equal(store.bytes, 3);
  advance(minute);
  assert.equal(store.bytes, 0);
  await upload('draft', Buffer.from('a'));
  const link = await upload('bin', Buffer.from([0, 1]));
  const refs = store.claim([link.id], 's');
  await store.buildPromptBlocks(refs);
  store.release(refs, true);
  store.close();
  let now = Date.now() + 31 * minute;
  const restarted = new AttachmentStore({ baseDir, now: () => now });
  t.after(() => restarted.close());
  assert.equal(restarted.bytes, 2);
  now += 24 * 60 * minute;
  restarted.sweep();
  assert.equal(restarted.bytes, 0);
});

test('link TTL survives a restart before the active turn completes', async t => {
  const { store, upload, baseDir } = setup(t);
  const file = await upload('book.xlsx', Buffer.from([0, 5]));
  await store.buildPromptBlocks(store.claim([file.id], 's'));
  store.close();
  const restarted = new AttachmentStore({ baseDir, now: () => Date.now() + 31 * minute });
  t.after(() => restarted.close());
  assert.equal(restarted.bytes, 2);
  assert.throws(() => restarted.claim([file.id], 's'), { status: 409 });
});
