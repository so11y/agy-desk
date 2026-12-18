import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep synthetic credentials inside the test directory, away from the user's profile.
export function fixtureDir(t) {
  const parent = fileURLToPath(new URL('.', import.meta.url));
  const root = fs.mkdtempSync(path.join(parent, '.fixture-'));
  function clean(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) clean(file);
      else fs.unlinkSync(file);
    }
    fs.rmdirSync(dir);
  }
  t.after(() => clean(root));
  return root;
}
