import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { TunnelManager, extractDevtunnelPublicUrl } from '../src/tunnel.mjs';
import { fixtureDir } from './fixtures.mjs';

const signedIn = { username: 'test', provider: 'GitHub' };
const signedOut = { status: 'Not logged in.' };
const url = 'https://demo-3188.test.devtunnels.ms';
const tick = () => new Promise(setImmediate);

function cli(t) {
  const manager = new TunnelManager({ port: 3188, stateDir: fixtureDir(t) });
  const commands = [], children = [];
  const exec = t.mock.method(childProcess, 'execFile', (_, args, options, callback) => {
    commands.push({ args, callback });
  });
  const spawn = t.mock.method(childProcess, 'spawn', (_, args) => {
    const child = Object.assign(new EventEmitter(), {
      args, stdout: new PassThrough(), stderr: new PassThrough(), kill() { this.killed = true; },
    });
    children.push(child);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    manager.stop();
    exec.mock.restore();
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  async function reply(command, data, code = 0) {
    const next = commands.shift();
    assert.deepEqual(next?.args.slice(0, command.length), command);
    next.callback(code ? Object.assign(new Error('failed'), { code }) : null, JSON.stringify(data), '');
    await tick();
    return next.args;
  }
  return { manager, commands, children, reply };
}

function tunnel(ports, id = 'demo') {
  return { tunnelId: id, labels: ['agy-desk-p3188'], accessControl: [{ type: 'anonymous' }], ports };
}
const port = { portNumber: 3188, protocol: 'http', hostHeader: 'unchanged', originHeader: 'unchanged', portUri: url };

test('atomic rotation publishes only after persistence, failed rename preserves token and disk', t => {
  const stateDir = fixtureDir(t);
  const m = new TunnelManager({ port: 3188, stateDir });
  const old = m.token;
  let rotations = 0;
  m.on('token_rotated', token => {
    assert.equal(JSON.parse(fs.readFileSync(m.pairingFile)).token, token);
    rotations++;
  });
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('locked'); });
  assert.throws(() => m.rotateToken(), /locked/);
  rename.mock.restore();
  assert.equal(m.tokenVersion, 1);
  assert.equal(rotations, 0);
  assert.equal(m.token, old);
  assert.equal(new TunnelManager({ port: 3188, stateDir }).token, old);
  assert.deepEqual(fs.readdirSync(stateDir), ['agy-desk-pairing.json']);
  m.rotateToken();
  assert.equal(rotations, 1);
  assert.equal(m.tokenVersion, 2);
  assert.equal(new TunnelManager({ port: 3188, stateDir }).verifyToken(old), false);
});

test('stop invalidates startup authentication and post-login auto-host', async t => {
  const { manager: m, reply, commands, children } = cli(t);
  const start = m.startDevtunnel('mock');
  m.stop();
  await reply(['user', 'show'], signedIn);
  await start;
  assert.equal(m.devtunnelAuth.status, 'unknown');
  m.loginDevtunnel('mock', { autoStartOnSuccess: true });
  children[0].emit('exit', 0);
  m.stop();
  await reply(['user', 'show'], signedIn);
  assert.equal(m.devtunnelAuth.loggedIn, false);
  assert.equal(m.status, 'idle');
  assert.equal(children.length, 1);
  assert.equal(commands.length, 0);
});

test('older authentication and logout results cannot overwrite a later login', async t => {
  const { manager: m, reply, children } = cli(t);
  const check = m.checkDevtunnelAuth('mock');
  fs.writeFileSync(m.tunnelFile, '{}');
  const logout = assert.rejects(m.logoutDevtunnel('mock'), /取消/);
  m.loginDevtunnel('mock', { provider: 'github' });
  await reply(['user', 'show'], signedOut);
  await check;
  await reply(['user', 'logout'], {});
  await logout;
  assert.equal(m.devtunnelAuth.status, 'logging_in');
  assert.ok(fs.existsSync(m.tunnelFile));
  m.stop();
  children[0].emit('error', new Error('old login'));
  assert.equal(m.devtunnelAuth.error, null);
});

test('logout retains saved configuration on nonzero exit, ambiguous output, or remaining login', async t => {
  const { manager: m, reply } = cli(t);
  fs.writeFileSync(m.tunnelFile, '{}');
  for (const data of [null, {}, signedIn]) {
    const failed = assert.rejects(m.logoutDevtunnel('mock'));
    await reply(['user', 'logout'], {}, data ? 0 : 1);
    if (data) await reply(['user', 'show'], data);
    await failed;
    assert.ok(fs.existsSync(m.tunnelFile));
  }
  const success = m.logoutDevtunnel('mock');
  await reply(['user', 'logout'], {});
  await reply(['user', 'show'], signedOut);
  await success;
  assert.equal(m.devtunnelAuth.status, 'logged_out');
  assert.equal(fs.existsSync(m.tunnelFile), false);
});

test('late persistence and old host callbacks cannot survive stop', async t => {
  const { manager: m, reply, commands, children } = cli(t);
  const start = m.startDevtunnel('mock');
  await reply(['user', 'show'], signedIn);
  m.stop();
  await reply(['list'], { tunnels: [] });
  await start;
  assert.equal(commands.length, 0);
  assert.equal(children.length, 0);
  assert.equal(fs.existsSync(m.tunnelFile), false);

  const valid = tunnel([{ portNumber: 3188, protocol: 'http', portUri: url,
    options: { isHostHeaderUnchanged: true, isOriginHeaderUnchanged: true } }]);
  const next = m.startDevtunnel('mock');
  await reply(['user', 'show'], signedIn);
  await reply(['list'], { tunnels: [valid] });
  await reply(['show', 'demo'], { tunnel: valid });
  await next;
  assert.deepEqual(children[0].args, ['host', 'demo']);
  children[0].stdout.write('https://demo-3189.test.devtunnels.ms/\n');
  assert.equal(m.publicUrl, null);
  children[0].stdout.write(url + '/\nunauthorized\n');
  assert.equal(m.publicUrl, url);
  m.stop();
  children[0].emit('exit', 1);
  children[0].emit('error', new Error('old host'));
  assert.equal(m.devtunnelAuth.status, 'logged_in');
  assert.equal(m.status, 'idle');
});

test('account and port isolation reject mismatched labels, extra ports, protocols and rewritten headers', async t => {
  const { manager: m, reply, children } = cli(t);
  fs.writeFileSync(m.tunnelFile, JSON.stringify({ account: 'other', provider: 'GitHub', tunnelId: 'old', port: 3188 }));
  const bad = [
    tunnel([port, { ...port, portNumber: 80 }], 'extra'),
    tunnel([{ ...port, protocol: 'https' }], 'https'),
    tunnel([{ ...port, hostHeader: 'localhost' }], 'host'),
    tunnel([{ ...port, originHeader: undefined }], 'origin'),
    tunnel([{ ...port, portNumber: 3189 }], 'other'),
  ];
  const start = m.startDevtunnel('mock');
  await reply(['user', 'show'], signedIn);
  await reply(['list'], { tunnels: [tunnel([port], 'old'), { ...tunnel([port]), labels: ['agy-desk'] }, ...bad] });
  for (const item of bad) await reply(['show', item.tunnelId], { tunnel: item });
  const fresh = tunnel([port], 'new');
  const create = await reply(['create'], { tunnel: { tunnelId: 'new' } });
  assert.equal(create[create.indexOf('-l') + 1], 'agy-desk-p3188');
  const args = await reply(['port', 'create', 'new'], { port });
  assert.equal(args[args.indexOf('-p') + 1], '3188');
  for (const flag of ['--host-header', '--origin-header']) assert.equal(args[args.indexOf(flag) + 1], 'unchanged');
  await reply(['show', 'new'], { tunnel: fresh });
  await start;
  assert.deepEqual(children[0].args, ['host', 'new']);
  assert.equal(JSON.parse(fs.readFileSync(m.tunnelFile)).account, 'test');
});

test('URL selection matches exact first-label port, excludes inspection and explicit ports', () => {
  assert.equal(extractDevtunnelPublicUrl('https://demo-3189.test.devtunnels.ms/ ' + url + '/', 3188), url);
  for (const bad of [url + ':8080', url + '.invalid', url.replace('3188', '13188'), url.replace('3188', '3188-inspect')]) {
    assert.equal(extractDevtunnelPublicUrl(bad, 3188), null);
  }
});

test('dedicated port check accepts devtunnel 1.0.1338 headerOptionDescription and rejects rewritten headers', async t => {
  const { manager: m, reply, children } = cli(t);
  const badDesc = tunnel([{ portNumber: 3188, protocol: 'http', headerOptionDescription: '  (Host:localhost, Origin:unchanged))' }], 'bad-1338');
  const goodDesc = tunnel([{ portNumber: 3188, protocol: 'http', headerOptionDescription: '  (Host:unchanged, Origin:unchanged))' }], 'demo-1338');
  const start = m.startDevtunnel('mock');
  await reply(['user', 'show'], signedIn);
  await reply(['list'], { tunnels: [badDesc, goodDesc] });
  await reply(['show', 'bad-1338'], { tunnel: badDesc });
  await reply(['show', 'demo-1338'], { tunnel: goodDesc });
  await start;
  assert.deepEqual(children[0].args, ['host', 'demo-1338']);
});

test('expired GitHub token refresh clears stale cache and proceeds to fresh device-code login', async t => {
  const { manager: m, commands, children } = cli(t);
  const start = m.startDevtunnel('mock', { provider: 'github' });
  const show = commands.shift();
  assert.deepEqual(show.args.slice(0, 2), ['user', 'show']);
  show.callback(Object.assign(new Error('failed'), { code: 1 }), '', 'GitHub token refresh failed.\n');
  await tick();
  assert.equal(m.devtunnelAuth.status, 'logged_out');
  assert.match(m.devtunnelAuth.error, /过期/);
  const logout = commands.shift();
  assert.deepEqual(logout.args, ['user', 'logout']);
  logout.callback(null, '', '');
  await tick();
  await start;
  assert.equal(m.devtunnelAuth.status, 'logging_in');
  assert.deepEqual(children[0].args, ['user', 'login', '--github', '-d']);
});
