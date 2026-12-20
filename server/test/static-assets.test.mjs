import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadStaticFiles } from '../src/static-assets.mjs';
import { fixtureDir } from './fixtures.mjs';

function bundle(t) {
  const root = fixtureDir(t);
  const dir = path.join(root, 'public');
  const assets = path.join(dir, 'assets');
  fs.mkdirSync(assets, { recursive: true });
  fs.mkdirSync(path.join(dir, '.vite'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<main></main>');
  const manifest = chunks => fs.writeFileSync(path.join(dir, '.vite', 'manifest.json'), JSON.stringify(chunks));
  return { root, dir, assets, manifest };
}

test('manifest includes split chunks, fonts and CSS but excludes unlisted files', t => {
  const { dir, assets, manifest } = bundle(t);
  for (const name of ['main-12345678.js', 'chunk-xyz12345.mjs', 'main-87654321.css', 'font-00112233.woff2', 'hidden.js']) {
    fs.writeFileSync(path.join(assets, name), '');
  }
  manifest({
    main: { file: 'assets/main-12345678.js', css: ['assets/main-87654321.css'], assets: ['assets/font-00112233.woff2'] },
    chunk: { file: 'assets/chunk-xyz12345.mjs' },
  });
  const files = loadStaticFiles(dir);
  assert.equal(files.size, 5);
  assert.equal(files.get('/').immutable, false);
  assert.equal(files.get('/assets/chunk-xyz12345.mjs').immutable, true);
  assert.equal(files.get('/assets/font-00112233.woff2').contentType, 'font/woff2');
  assert.ok(!files.has('/.vite/manifest.json') && !files.has('/assets/hidden.js'));
});

test('rejects unsafe or unsupported manifest paths before opening the referenced file', t => {
  const { dir, manifest } = bundle(t);
  for (const file of ['../outside.js', 'assets/../index.html', 'assets/dir\\file.js', '/assets/file.js',
    'assets/%2e%2e/file.js', '.vite/manifest.json', 'assets/private.js.map', 'assets/unlisted.json', 'assets/C:/file.js']) {
    manifest({ main: { file } });
    assert.throws(() => loadStaticFiles(dir), /Invalid static path|Unsupported static asset/, file);
  }
});

test('rejects linked asset directories even for files with allowed extensions', t => {
  const { root, dir, assets, manifest } = bundle(t);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'file.js'), '');
  fs.symlinkSync(outside, path.join(assets, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  manifest({ main: { file: 'assets/linked/file.js' } });
  assert.throws(() => loadStaticFiles(dir), /Invalid static file or link/);
});
