import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Prepend standard Cargo / Rust / Go toolchain directories to container non-interactive shell commands
 * so Rust (`cargo`) and Go (`go`) binaries are always resolved cleanly.
 */
export function wrapDockerCommand(command) {
  return (
    'export PATH="/usr/local/cargo/bin:/root/.cargo/bin:/usr/local/go/bin:/go/bin:/usr/local/bin:$PATH"; ' +
    'if [ -f /usr/local/cargo/env ]; then . /usr/local/cargo/env; fi; ' +
    'if [ -f /root/.cargo/env ]; then . /root/.cargo/env; fi\n' +
    String(command ?? '')
  );
}

export function execDockerSync(args, { timeoutMs = 120000, allowFail = false } = {}) {
  try {
    return execFileSync('docker', args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (err) {
    if (allowFail) {
      return (err.stdout?.toString?.() ?? '') + '\n' + (err.stderr?.toString?.() ?? '') + `\n[EXIT ${err.status ?? 1}]`;
    }
    throw err;
  }
}

export function dockerImageExists(image) {
  try {
    execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

export function dockerExecAsync(container, command, { timeoutMs = 60000, workdir = null, maxChars = 160000 } = {}) {
  return new Promise((resolve) => {
    const args = ['exec'];
    if (workdir) args.push('-w', workdir);
    args.push(container, 'sh', '-lc', wrapDockerCommand(command));

    const child = spawn('docker', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let totalLen = 0;
    let timedOut = false;

    const pushChunk = (buf) => {
      const s = buf.toString('utf8');
      if (totalLen < maxChars * 2) {
        chunks.push(s);
        totalLen += s.length;
      }
    };
    child.stdout.on('data', pushChunk);
    child.stderr.on('data', pushChunk);

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);

    child.on('close', (code) => {
      clearTimeout(timer);
      let out = chunks.join('');
      if (out.length > maxChars) {
        const half = Math.floor(maxChars / 2) - 100;
        out = `${out.slice(0, half)}\n\n... [TRUNCATED ${out.length - maxChars} CHARS BY HOST CAP] ...\n\n${out.slice(-half)}`;
      }
      resolve({ exitCode: timedOut ? 124 : (code ?? 1), timedOut, output: out });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 1, timedOut: false, output: `docker exec spawn error: ${err.message}` });
    });
  });
}

export function startContainer({ image, name, workdir = null, entrypointOverride = true }) {
  stopContainer(name);
  const args = ['run', '-d', '--name', name];
  if (workdir) args.push('-w', workdir);
  if (entrypointOverride) args.push('--entrypoint', 'sh');
  args.push(image, '-c', 'while true; do sleep 60; done');
  execDockerSync(args, { timeoutMs: 60000 });
  return name;
}

export function stopContainer(name) {
  try {
    execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore', timeout: 30000, windowsHide: true });
  } catch {}
}

export function copyFileToContainer(container, hostPath, containerPath) {
  execDockerSync(['cp', hostPath, `${container}:${containerPath}`], { timeoutMs: 60000 });
}

export function writeTextIntoContainer(container, contentLf, containerPath, scratchDir = os.tmpdir()) {
  const tmpName = `acb_${randomUUID().slice(0, 8)}.tmp`;
  fs.mkdirSync(scratchDir, { recursive: true });
  const tmpHost = path.join(scratchDir, tmpName);
  fs.writeFileSync(tmpHost, String(contentLf).replace(/\r\n/g, '\n'), 'utf8');
  try {
    copyFileToContainer(container, tmpHost, containerPath);
  } finally {
    try { fs.unlinkSync(tmpHost); } catch {}
  }
}

export function sanitizeContainerName(raw) {
  const clean = String(raw).toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '');
  if (clean.length <= 58) return clean;
  const hash = createHash('sha256').update(String(raw)).digest('hex').slice(0, 12);
  return `${clean.slice(0, 45).replace(/-+$/g, '')}-${hash}`;
}

/**
 * Parse a unified diff into tracked modified files vs newly added (`--- /dev/null`) files,
 * reset tracked files to `baseCommit`, remove agent-created conflicting new test files,
 * and apply the hidden evaluation `test_patch` cleanly.
 */
export async function prepareAndApplyTestPatch({
  containerName,
  workdir,
  baseCommit = 'HEAD',
  testPatch = '',
  patchDest = '/tmp/eval_test.patch',
  scratchDir = os.tmpdir(),
}) {
  const trackedTestFiles = [];
  const newTestFiles = [];
  let prevLine = '';
  for (const line of String(testPatch ?? '').split(/\r?\n/)) {
    const m = line.match(/^\+\+\+ b\/(.+)$/);
    if (m) {
      if (prevLine.startsWith('--- /dev/null')) newTestFiles.push(m[1]);
      else trackedTestFiles.push(m[1]);
    }
    prevLine = line;
  }
  const quote = (f) => `'${f.replace(/'/g, "'\\''")}'`;
  if (newTestFiles.length > 0) {
    await dockerExecAsync(containerName, `rm -f ${newTestFiles.map(quote).join(' ')} 2>/dev/null || true`, { timeoutMs: 20000, workdir });
  }
  if (trackedTestFiles.length > 0) {
    const q = trackedTestFiles.map(quote).join(' ');
    await dockerExecAsync(containerName, `git checkout ${baseCommit} -- ${q} 2>/dev/null || git checkout -- ${q} 2>/dev/null || true`, { timeoutMs: 20000, workdir });
  }
  writeTextIntoContainer(containerName, testPatch ?? '', patchDest, scratchDir);
  const applyRes = await dockerExecAsync(containerName, `git apply --whitespace=nowarn ${patchDest}`, { timeoutMs: 30000, workdir });
  return { applyRes, trackedTestFiles, newTestFiles, allTestFiles: [...trackedTestFiles, ...newTestFiles] };
}

function extractBalancedJsonFromIndex(text, startIdx) {
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return text.slice(startIdx, i + 1);
      }
    }
  }
  return null;
}

/**
 * Extract subtest pass/total counts for continuous partial credit from either:
 * 1) JSON verifier summaries (`{"scores":{"reward":0.0},"criteria":37,"passed":34}` or `{passed,total}`), or
 * 2) Pytest summary output (`X passed, Y failed, Z error`).
 */
export function parseVerifierPartialCredit(output, rawReward = '') {
  const combined = [String(output ?? ''), String(rawReward ?? '')].filter(Boolean).join('\n');
  const lines = combined.split(/\r?\n/).reverse();
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || !line.includes('{')) continue;
    let searchFrom = 0;
    while (searchFrom < line.length) {
      const braceIdx = line.indexOf('{', searchFrom);
      if (braceIdx < 0) break;
      const candidate = extractBalancedJsonFromIndex(line, braceIdx) ?? line.slice(braceIdx, line.lastIndexOf('}') + 1);
      if (candidate) {
        try {
          const obj = JSON.parse(candidate);
          const totalRaw = obj?.criteria ?? obj?.total ?? obj?.num_criteria;
          const passedRaw = obj?.passed ?? obj?.passed_criteria;
          if (Number.isFinite(totalRaw) && totalRaw > 0 && Number.isFinite(passedRaw) && passedRaw >= 0) {
            const total = Math.round(totalRaw);
            const passed = Math.max(0, Math.min(total, Math.round(passedRaw)));
            return { passed, total, pct: Math.round((passed / total) * 10000) / 100 };
          }
        } catch {}
      }
      searchFrom = braceIdx + 1;
    }
  }

  const txt = String(output ?? '');
  const passed = Number(/(\d+)\s+passed\b/i.exec(txt)?.[1] ?? 0);
  const failed = Number(/(\d+)\s+failed\b/i.exec(txt)?.[1] ?? 0);
  const errors = Number(/(\d+)\s+error(?:s)?\b/i.exec(txt)?.[1] ?? 0);
  const total = passed + failed + errors;
  if (total <= 0) return null;
  return { passed, total, pct: Math.round((passed / total) * 10000) / 100 };
}

/**
 * Backward-compatible alias for `parseVerifierPartialCredit`.
 */
export function parsePytestPartialCredit(output) {
  return parseVerifierPartialCredit(output);
}

/**
 * Normalize a test file path or test title string for resilient Mocha/Multi-SWE key matching.
 */
function normalizeMochaTestKey(s) {
  return String(s ?? '').replace(/\\/g, '/').replace(/\s+/g, ' ').trim();
}

function mochaEntryMatchesKey(entry, targetKey) {
  const normKey = normalizeMochaTestKey(targetKey);
  if (!normKey || !entry || typeof entry !== 'object') return false;
  const title = normalizeMochaTestKey(entry.title);
  const fullTitle = normalizeMochaTestKey(entry.fullTitle);
  const file = normalizeMochaTestKey(entry.file);

  const colonIdx = normKey.search(/\.(?:js|jsx|ts|tsx|mjs|cjs):/i);
  if (colonIdx >= 0) {
    const extEnd = normKey.indexOf(':', colonIdx);
    const keyFile = normKey.slice(0, extEnd);
    const keyTitle = normalizeMochaTestKey(normKey.slice(extEnd + 1));
    const fileMatch = !file || file === keyFile || file.endsWith(`/${keyFile}`) || keyFile.endsWith(`/${file}`);
    const titleMatch = fullTitle === keyTitle || title === keyTitle;
    return fileMatch && titleMatch;
  }

  return fullTitle === normKey || title === normKey;
}

/**
 * Parse Mocha `--reporter json` output and evaluate strictly against targeted `f2pKeys` & `p2pKeys`,
 * so unrelated pre-existing repository test failures do not mask a valid patch.
 */
export function parseMochaTargetedResults(output, f2pKeys = [], p2pKeys = [], exitCode = null) {
  const txt = String(output ?? '');
  let parsed = null;
  const statsIdx = txt.search(/\{\s*"stats"\s*:/);
  if (statsIdx >= 0) {
    const jsonSlice = extractBalancedJsonFromIndex(txt, statsIdx) ?? txt.slice(statsIdx, txt.lastIndexOf('}') + 1);
    if (jsonSlice) {
      try {
        parsed = JSON.parse(jsonSlice);
      } catch {}
    }
  }

  const f2pTotal = f2pKeys.length;
  const p2pTotal = p2pKeys.length;

  if (!parsed || typeof parsed !== 'object') {
    const ok = exitCode === 0;
    return {
      parsedJson: false,
      resolved: ok ? 1 : 0,
      f2pMatched: ok ? f2pTotal : 0,
      f2pUnmatched: ok ? [] : [...f2pKeys],
      p2pMatched: ok ? p2pTotal : 0,
      p2pUnmatched: ok ? [] : [...p2pKeys],
    };
  }

  const passes = Array.isArray(parsed.passes) ? parsed.passes : [];
  const failures = Array.isArray(parsed.failures) ? parsed.failures : [];

  if (f2pTotal === 0 && p2pTotal === 0) {
    const ok = parsed?.stats?.failures === 0 && (parsed?.stats?.passes ?? 0) > 0;
    return {
      parsedJson: true,
      resolved: ok ? 1 : 0,
      f2pMatched: 0,
      f2pUnmatched: [],
      p2pMatched: 0,
      p2pUnmatched: [],
    };
  }

  const keyPassed = (k) => passes.some((e) => mochaEntryMatchesKey(e, k)) && !failures.some((e) => mochaEntryMatchesKey(e, k));
  const f2pUnmatched = f2pKeys.filter((k) => !keyPassed(k));
  const p2pUnmatched = p2pKeys.filter((k) => !keyPassed(k));
  const f2pMatched = f2pTotal - f2pUnmatched.length;
  const p2pMatched = p2pTotal - p2pUnmatched.length;
  const resolved = f2pTotal > 0 && f2pUnmatched.length === 0 && p2pUnmatched.length === 0 ? 1 : 0;

  return {
    parsedJson: true,
    resolved,
    f2pMatched,
    f2pUnmatched,
    p2pMatched,
    p2pUnmatched,
  };
}

function inferReadPathFromCmd(cmd) {
  const s = String(cmd ?? '').trim();
  const m = s.match(/^(?:cat|nl\s+-ba|head(?:\s+-n\s*\d+)?|tail(?:\s+-n\s*\d+)?|sed\s+-n\s+['"]?\d+,\d+p['"]?)\s+(?:--\s+)?['"]?([^\s|;&><'"]+)['"]?(?:\s*\|.*)?$/);
  return m ? m[1] : null;
}

export function buildDockerWorkspaceTools({ container, workdir, deadlineMs }) {
  const dyn = createDynamicDockerWorkspaceTools();
  dyn.switchTarget({ container, workdir, deadlineMs });
  return {
    tools: dyn.tools,
    getStats: dyn.getStats,
  };
}

/**
 * Create mutable Docker workspace tools (`bash`, `read_file`) that route calls to whichever
 * isolated issue container is currently active in a multi-issue continuous coding shift.
 */
export function createDynamicDockerWorkspaceTools({ execFn = dockerExecAsync, nowFn = () => Date.now() } = {}) {
  let activeTarget = null;
  let totalBashCalls = 0;
  let totalReadCalls = 0;
  let totalRepeatedFileReads = 0;
  let totalUniqueFilesRead = 0;

  let issueBashCalls = 0;
  let issueReadCalls = 0;
  let issueRepeatedFileReads = 0;
  let issueReadPathsSeen = new Map();

  const notePathRead = (p) => {
    if (!p) return;
    const prev = issueReadPathsSeen.get(p) ?? 0;
    if (prev >= 1) {
      issueRepeatedFileReads += 1;
      totalRepeatedFileReads += 1;
    } else {
      totalUniqueFilesRead += 1;
    }
    issueReadPathsSeen.set(p, prev + 1);
  };

  const tools = [
    {
      name: 'bash',
      description: 'Execute a shell command inside the isolated Linux Docker container workspace.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute.' },
        },
        required: ['command'],
      },
      async execute(args) {
        if (!activeTarget) return { text: 'No active Docker container workspace.', isError: true };
        if (nowFn() > activeTarget.deadlineMs) return { text: 'Container episode deadline reached.', isError: true };
        totalBashCalls += 1;
        issueBashCalls += 1;
        const cmd = String(args?.command ?? '');
        const inferred = inferReadPathFromCmd(cmd);
        if (inferred) notePathRead(inferred);
        const res = await execFn(activeTarget.container, cmd, {
          timeoutMs: 120000,
          workdir: activeTarget.workdir,
          maxChars: 60000,
        });
        return { text: `[exit=${res.exitCode}${res.timedOut ? ' TIMED_OUT' : ''}]\n${res.output}`, isError: res.exitCode !== 0 };
      },
    },
    {
      name: 'read_file',
      description: 'Read a text file in the container with optional 1-based line range.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to workspace or absolute inside container.' },
          start_line: { type: 'integer', description: 'Optional 1-based start line.' },
          end_line: { type: 'integer', description: 'Optional 1-based end line.' },
        },
        required: ['path'],
      },
      async execute(args) {
        if (!activeTarget) return { text: 'No active Docker container workspace.', isError: true };
        if (nowFn() > activeTarget.deadlineMs) return { text: 'Container episode deadline reached.', isError: true };
        totalReadCalls += 1;
        issueReadCalls += 1;
        const p = String(args?.path ?? '');
        notePathRead(p);
        const s = Number.isInteger(args?.start_line) ? Math.max(1, args.start_line) : 1;
        const e = Number.isInteger(args?.end_line) ? Math.max(s, args.end_line) : s + 399;
        const escaped = `'${p.replace(/'/g, "'\\''")}'`;
        const res = await execFn(
          activeTarget.container,
          `if [ ! -e ${escaped} ]; then echo "ENOENT: ${p}"; exit 2; fi; nl -ba ${escaped} | sed -n '${s},${e}p'`,
          { timeoutMs: 30000, workdir: activeTarget.workdir, maxChars: 60000 },
        );
        return { text: res.output || '(empty)', isError: res.exitCode !== 0 };
      },
    },
  ];

  return {
    tools,
    switchTarget({ container, workdir, deadlineMs }) {
      activeTarget = container ? { container, workdir, deadlineMs } : null;
      issueBashCalls = 0;
      issueReadCalls = 0;
      issueRepeatedFileReads = 0;
      issueReadPathsSeen = new Map();
    },
    clearTarget() {
      activeTarget = null;
    },
    getActiveTarget() {
      return activeTarget ? { ...activeTarget } : null;
    },
    getIssueStats() {
      return {
        bashCalls: issueBashCalls,
        readCalls: issueReadCalls,
        repeatedFileReads: issueRepeatedFileReads,
        uniqueFilesRead: issueReadPathsSeen.size,
      };
    },
    getStats() {
      return {
        bashCalls: totalBashCalls,
        readCalls: totalReadCalls,
        repeatedFileReads: totalRepeatedFileReads,
        uniqueFilesRead: totalUniqueFilesRead,
      };
    },
  };
}
