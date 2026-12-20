import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const types = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml; charset=utf-8'],
  ['.png', 'image/png'],
  ['.woff2', 'font/woff2'],
  ['.ico', 'image/x-icon'],
]);

// Node recognizes symlinks and junctions, but not every Windows reparse tag.
// Check attributes in batches at startup. Paths are data, never shell source.
function rejectReparsePoints(paths) {
  if (process.platform !== 'win32') return;
  const powershell = path.win32.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  execFileSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; $items = [Console]::In.ReadToEnd() | ConvertFrom-Json; " +
    "foreach ($p in $items) { if ([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) { exit 1 } }"],
  { windowsHide: true, timeout: 5000, env: { SystemRoot: process.env.SystemRoot },
    input: JSON.stringify([...paths]).replace(/[^\x20-\x7e]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) });
}

export function loadStaticFiles(publicDir) {
  const root = path.resolve(publicDir);
  const checked = new Set();
  const files = new Map();

  function verify(file, directory = false) {
    if (checked.has(file)) return;
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile()) ||
        path.relative(file, fs.realpathSync.native(file)) !== '') {
      throw new Error('Invalid static file or link: ' + file);
    }
    checked.add(file);
  }

  verify(root, true);
  verify(path.join(root, '.vite'), true);
  const manifestFile = path.join(root, '.vite', 'manifest.json');
  verify(manifestFile);
  rejectReparsePoints(checked);
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));

  function add(name) {
    const index = name === 'index.html';
    if (typeof name !== 'string' || (!index && !name.startsWith('assets/')) ||
        name.includes('..') || !name.split('/').every(part => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part))) {
      throw new Error('Invalid static path: ' + name);
    }
    const contentType = types.get(path.extname(name));
    if (!contentType) throw new Error('Unsupported static asset: ' + name);
    const file = path.resolve(root, name);
    const relative = path.relative(root, file);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Invalid static path');
    let dir = root;
    for (const part of name.split('/').slice(0, -1)) {
      dir = path.join(dir, part);
      verify(dir, true);
    }
    verify(file);
    const immutable = !index && /-[a-zA-Z0-9_-]{8,}\.[a-z0-9]+$/.test(name);
    files.set(index ? '/' : '/' + name, { file, contentType, immutable });
  }

  add('index.html');
  for (const chunk of Object.values(manifest)) {
    add(chunk.file);
    for (const name of chunk.css ?? []) add(name);
    for (const name of chunk.assets ?? []) add(name);
  }
  if (fs.lstatSync(path.join(root, 'assets', 'gemini.svg'), { throwIfNoEntry: false })) add('assets/gemini.svg');
  rejectReparsePoints(checked);
  return files;
}
