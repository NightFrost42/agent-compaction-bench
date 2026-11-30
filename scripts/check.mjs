import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['.git', 'node_modules', '.cache', 'runs']);

function collectMjsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.venv')) continue;
      collectMjsFiles(path.join(dir, entry.name), out);
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

const files = collectMjsFiles(ROOT).sort();
if (files.length === 0) {
  console.error('No .mjs files found to check.');
  process.exit(1);
}

for (const file of files) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit', windowsHide: true });
}

console.log(`[CHECK PASS] Verified syntax across ${files.length} .mjs files.`);
