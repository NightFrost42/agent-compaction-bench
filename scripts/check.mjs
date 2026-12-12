import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['.git', 'node_modules', '.cache', 'runs', '.local']);

// Respect local exclusions while still scanning tracked files and new files ready for git add.
function ignoredPaths(rootDir) {
  if (!fs.existsSync(path.join(rootDir, '.git'))) return new Set();
  try {
    const list = execFileSync('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
      { cwd: rootDir, encoding: 'utf8', windowsHide: true });
    return new Set(list.split('\0').filter(Boolean));
  } catch { return new Set(); }
}
const SCAN_EXTS = new Set(['.mjs', '.js', '.cjs', '.json', '.md', '.py', '.sh', '.yml', '.yaml', '.txt', '.svg', '.html']);

const ROOT_IGNORED_FILES = [
  /^bench\.config\.json$/i,
  /^my-.*\.(?:json|mjs)$/i,
  /^.*\.local\.(?:json|mjs)$/i,
  /^\.env(?:\..*)?$/i,
];

// Build rules from string fragments so `scripts/check.mjs` does not trip its own hygiene gate.
const HYGIENE_RULES = [
  {
    name: 'downstream-plugin-name',
    re: new RegExp(
      [
        ['compaction-', 'weave'].join(''),
        ['dsh-compaction-', 'weave'].join(''),
        ['weave', '@0\\.7'].join(''),
        ['billion-', 'context'].join(''),
      ].join('|'),
      'i',
    ),
  },
  {
    name: 'private-route',
    re: new RegExp(
      [
        `\\b${['mag', 'pie'].join('')}\\b`,
        ['any', 'router'].join(''),
      ].join('|'),
      'i',
    ),
  },
  {
    name: 'personal-absolute-path',
    re: new RegExp(
      [
        '[A-Za-z]:[\\\\/]Users[\\\\/]',
        ['d:', '[\\\\/]', 'work', '[\\\\/]'].join(''),
        '\\/Users\\/[A-Za-z0-9._-]+\\/',
      ].join('|'),
      'i',
    ),
  },
  {
    name: 'private-model-slug',
    re: new RegExp(
      [
        ['gpt-6\\.1-', 'sol'].join(''),
        ['gpt-6-', 'astra'].join(''),
        ['gpt-6\\.2-', 'sol'].join(''),
        ['deepseek-v4\\.1-', 'flash'].join(''),
      ].join('|'),
      'i',
    ),
  },
];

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

function isRootIgnoredScratchFile(relPosix) {
  if (relPosix.includes('/')) return false;
  return ROOT_IGNORED_FILES.some((re) => re.test(relPosix));
}

function collectHygieneFiles(dir, rootDir, out = [], ignored = ignoredPaths(rootDir)) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const key = path.relative(rootDir, full).replaceAll('\\', '/') + (entry.isDirectory() ? '/' : '');
    if (ignored.has(key)) continue;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.venv')) continue;
      collectHygieneFiles(full, rootDir, out, ignored);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!SCAN_EXTS.has(ext)) continue;
      const rel = path.relative(rootDir, full).replaceAll('\\', '/');
      if (isRootIgnoredScratchFile(rel)) continue;
      out.push({ full, rel });
    }
  }
  return out;
}

/**
 * Scan repository source, test, config template, and documentation files for leaked
 * downstream plugin names, private routes, personal paths, or private model slugs.
 */
export function scanRepoHygiene(rootDir = ROOT) {
  const targets = collectHygieneFiles(rootDir, rootDir).sort((a, b) => a.rel.localeCompare(b.rel));
  const violations = [];
  for (const { full, rel } of targets) {
    const content = fs.readFileSync(full, 'utf8');
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const rule of HYGIENE_RULES) {
        const m = line.match(rule.re);
        if (m) {
          violations.push({
            file: rel,
            line: i + 1,
            rule: rule.name,
            match: m[0],
            excerpt: line.trim().slice(0, 140),
          });
        }
      }
    }
  }
  return { scannedCount: targets.length, violations };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const files = collectMjsFiles(ROOT).sort();
  if (files.length === 0) {
    console.error('No .mjs files found to check.');
    process.exit(1);
  }

  for (const file of files) {
    execFileSync(process.execPath, ['--check', file], { stdio: 'inherit', windowsHide: true });
  }

  const { scannedCount, violations } = scanRepoHygiene(ROOT);
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`[HYGIENE VIOLATION] ${v.file}:${v.line} [${v.rule}] matched "${v.match}" — ${v.excerpt}`);
    }
    process.exit(1);
  }

  console.log(`[CHECK PASS] Verified syntax across ${files.length} .mjs files and hygiene across ${scannedCount} repo files (0 violations).`);
}
