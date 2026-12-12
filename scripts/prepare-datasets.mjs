import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BENCHMARKS_ROOT, loadCuratedManifest } from '../lib/config.mjs';
import {
  parseChainTaskId,
  resolveB06DockerImage,
  resolveB07DockerImage,
  resolveB08DockerImage,
} from '../lib/dataset-utils.mjs';
import { atomicWriteFileSync } from '../lib/file-lock.mjs';
import { datasetIndex, readIndexedItems } from '../lib/dataset-index.mjs';
import { readParquetColumnsFromRemote } from '../lib/parquet-mini.mjs';
import { sanitizeB05TagFragment } from '../lib/preflight.mjs';

const DOWNLOAD_SPECS = {
  B01: {
    outFile: 'b01_longmemeval.json',
    kind: 'hf-raw',
    url: 'https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json',
    idField: 'question_id',
  },
  B02: {
    outFile: 'b02_complexif.json',
    kind: 'hf-raw',
    url: 'https://huggingface.co/datasets/Tongyi-CCAI/Complex-IF/resolve/main/EIFBench/data/sorted_dialogue450.json',
    idField: 'main_id',
  },
  B03: {
    outFile: 'compact_bench_sessions.jsonl',
    kind: 'hf-raw',
    url: 'https://huggingface.co/datasets/caijanfeng/compact-bench/resolve/main/e2/sessions.jsonl',
    idField: 'sample_id',
  },
  B06: {
    outFile: 'b06_swebench_verified.json',
    kind: 'hf-rows',
    dataset: 'princeton-nlp/SWE-bench_Verified',
    config: 'default',
    split: 'test',
    idField: 'instance_id',
  },
  B07: {
    outFile: 'b07_multi_swebench_mini.json',
    kind: 'hf-rows',
    dataset: 'ByteDance-Seed/Multi-SWE-bench_mini',
    config: 'default',
    split: 'test',
    idField: 'instance_id',
  },
  B08: {
    outFile: 'b08_swebench_pro.json',
    kind: 'hf-rows',
    dataset: 'ScaleAI/SWE-bench_Pro',
    config: 'default',
    split: 'test',
    idField: 'instance_id',
  },
  B11: {
    outFile: 'b11_locomo.json',
    kind: 'github-locomo',
    url: 'https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json',
    idField: 'id',
  },
  B12: {
    outFile: 'b12_ornn8_rp.json',
    kind: 'github-ornn8',
    baseUrl: 'https://raw.githubusercontent.com/Ornn8/chat-memory-benchmark/main/datasets/natural-timegrid-20261101-v2',
    personas: ['P01', 'P12', 'P14', 'P16', 'P17', 'P20'],
    idField: 'id',
  },
  B13: {
    outFile: 'b13_mrcr.json',
    kind: 'hf-parquet-mrcr',
    baseUrl: 'https://huggingface.co/datasets/openai/mrcr/resolve/main',
    files: [
      ['2n', '2needle/2needle_0.parquet'],
      ['4n', '4needle/4needle_0.parquet'],
      ['8n', '8needle/8needle_0.parquet'],
    ],
    idField: 'id',
  },
  B14: {
    outFile: 'b14_memory_agent_bench.json',
    kind: 'hf-rows-mab',
    dataset: 'ai-hyz/MemoryAgentBench',
    config: 'default',
    slices: [
      { split: 'Conflict_Resolution', offset: 0, length: 8 },
      { split: 'Accurate_Retrieval', offset: 7, length: 5 },
    ],
    idField: 'id',
  },
};

const EXTERNAL_ENV_SPECS = {
  B05: {
    repo: 'https://github.com/harbor-framework/terminal-bench',
    notes: 'Auto-builds Harbor Terminal-Bench images (`b05_terminal_bench.json` + Docker) using git & docker.',
  },
  B09: {
    repo: 'https://github.com/stonybrooknlp/appworld',
    notes: 'Auto-provisions Python >=3.10 venv (`<cacheDir>/venvs/appworld`) and `APPWORLD_ROOT` (`<cacheDir>/datasets/b09_appworld`).',
  },
  B10: {
    repo: 'https://github.com/sierra-research/tau2-bench',
    notes: 'Auto-provisions Python >=3.10 venv (`<cacheDir>/venvs/tau2`) and `TAU2_DATA_DIR` (`<cacheDir>/datasets/tau2-bench/data`).',
  },
};

function defaultExec(cmd, args, { env = process.env, cwd = undefined, inherit = true, timeoutMs = 600000 } = {}) {
  return execFileSync(cmd, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

export function rewriteHfUrl(url, env = process.env) {
  const endpoint = String(env?.HF_ENDPOINT ?? 'https://huggingface.co').trim().replace(/\/+$/, '');
  if (!endpoint || endpoint === 'https://huggingface.co') return url;
  return String(url).replace(/^https?:\/\/huggingface\.co\b/i, endpoint);
}

export function getDatasetsServerBase(env = process.env) {
  return String(env?.HF_DATASETS_SERVER ?? 'https://datasets-server.huggingface.co').trim().replace(/\/+$/, '');
}

export function rewriteGitHubUrl(url, env = process.env) {
  const mirror = String(env?.GITHUB_MIRROR ?? '').trim();
  if (!mirror) return url;
  if (mirror.includes('{url}')) return mirror.replaceAll('{url}', url);
  return `${mirror.replace(/\/+$/, '')}/${url}`;
}

function parsePrepareArgs(argv = process.argv.slice(2)) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = restArg(argv, i);
      if (next !== undefined) {
        flags[k] = next;
        i += 1;
      } else {
        flags[k] = true;
      }
    }
  }
  return flags;
}

function restArg(argv, i) {
  const next = argv[i + 1];
  return next !== undefined && !next.startsWith('--') ? next : undefined;
}

function hfHeaders(env = process.env) {
  const token = env?.HF_TOKEN ?? env?.HUGGINGFACE_HUB_TOKEN ?? '';
  const headers = { 'user-agent': 'agent-compaction-bench/0.2' };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

async function fetchHfRawFile(url, destPath, fetchImpl = globalThis.fetch, env = process.env) {
  const targetUrl = rewriteHfUrl(url, env);
  let resp;
  try {
    resp = await fetchImpl(targetUrl, { headers: hfHeaders(env), redirect: 'follow', signal: AbortSignal.timeout(180000) });
  } catch (err) {
    throw new Error(
      `Network error fetching ${targetUrl}: ${err?.message ?? err}. Hint: try HF_ENDPOINT=https://hf-mirror.com if HuggingFace is slow/unreachable.`,
    );
  }
  if (!resp.ok) {
    throw new Error(
      `HTTP ${resp.status} fetching ${targetUrl}. Hint: set HF_ENDPOINT=https://hf-mirror.com or HF_TOKEN if gated.`,
    );
  }
  const text = await resp.text();
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  atomicWriteFileSync(destPath, text);
  return { bytes: Buffer.byteLength(text, 'utf8'), url: targetUrl };
}

export function assertNoTruncatedCells(rows, { dataset, split }) {
  for (const entry of rows ?? []) {
    if (Array.isArray(entry?.truncated_cells) && entry.truncated_cells.length > 0) {
      throw new Error(
        `Refusing silently truncated HF datasets-server response for ${dataset} (${split}) at row_idx=${entry.row_idx ?? '?'}: truncated_cells=[${entry.truncated_cells.join(', ')}].`,
      );
    }
  }
}

export async function fetchHfRows(
  { benchId, dataset, config, split, maxRows = 500, idField, targetIds = [], fetchImpl = globalThis.fetch, env = process.env },
  destPath,
) {
  const rows = [];
  let offset = 0;
  const pageSize = 100;
  const needed = new Set((targetIds ?? []).map((x) => String(x)));
  const seenIds = new Set();
  const baseUrl = getDatasetsServerBase(env);

  while (rows.length < 2500) {
    const url =
      `${baseUrl}/rows?dataset=${encodeURIComponent(dataset)}` +
      `&config=${encodeURIComponent(config)}&split=${encodeURIComponent(split)}&offset=${offset}&length=${pageSize}`;
    let resp;
    try {
      resp = await fetchImpl(url, { headers: hfHeaders(env), signal: AbortSignal.timeout(60000) });
    } catch (err) {
      throw new Error(
        `Network error querying ${baseUrl} for ${dataset}: ${err?.message ?? err}. Hint: set HF_DATASETS_SERVER or HF_TOKEN.`,
      );
    }
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} querying ${baseUrl} for ${dataset} (set HF_TOKEN if gated, or HF_DATASETS_SERVER mirror)`);
    }
    const payload = await resp.json();
    assertNoTruncatedCells(payload.rows, { dataset, split });
    const batch = (payload.rows ?? []).map((r) => r.row);
    if (batch.length === 0) break;

    for (const rawRow of batch) {
      let row = rawRow;
      if (benchId === 'B06' && !row.docker_image) {
        row = { ...row, docker_image: resolveB06DockerImage(row) };
      } else if (benchId === 'B07' && !row.docker_image) {
        row = { ...row, docker_image: resolveB07DockerImage(row) };
      } else if (benchId === 'B08' && !row.docker_image_full) {
        row = { ...row, docker_image_full: resolveB08DockerImage(row) };
      }
      rows.push(row);
      if (idField && row[idField] !== undefined) seenIds.add(String(row[idField]));
    }

    if (batch.length < pageSize) break;
    offset += pageSize;
    // Stop once we reach maxRows AND all curated target IDs (up to safety ceiling 2500 rows)
    const missingTarget = [...needed].some((id) => !seenIds.has(id));
    if (rows.length >= maxRows && (!missingTarget || rows.length >= 2500)) break;
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  atomicWriteFileSync(destPath, JSON.stringify(rows, null, 2) + '\n');
  return { count: rows.length };
}

async function fetchTextChecked(url, { fetchImpl = globalThis.fetch, headers = {}, timeoutMs = 120000 } = {}) {
  const resp = await fetchImpl(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} fetching ${url}`);
  }
  return resp.text();
}

export async function prepareB11LoCoMo({ url, fetchImpl = globalThis.fetch, env = process.env } = {}, destPath) {
  const targetUrl = rewriteGitHubUrl(url, env);
  const rawArr = JSON.parse(await fetchTextChecked(targetUrl, { fetchImpl }));
  const conversations = {};
  const items = [];
  for (const conv of Array.isArray(rawArr) ? rawArr : []) {
    const sid = String(conv.sample_id ?? '');
    if (!sid) continue;
    conversations[sid] = {
      sample_id: sid,
      conversation: conv.conversation ?? {},
    };
    const qaList = Array.isArray(conv.qa) ? conv.qa : [];
    for (let qi = 0; qi < qaList.length; qi++) {
      const q = qaList[qi];
      items.push({
        id: `${sid}:q${qi}`,
        sample_id: sid,
        qa_index: qi,
        question: q.question,
        answer: q.answer ?? null,
        adversarial_answer: q.adversarial_answer ?? null,
        evidence: Array.isArray(q.evidence) ? q.evidence : [],
        category: Number(q.category),
      });
    }
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  atomicWriteFileSync(destPath, JSON.stringify({ conversations, items }, null, 2) + '\n');
  return { count: items.length, conversations: Object.keys(conversations).length, url: targetUrl };
}

export async function prepareB12Ornn8({ baseUrl, personas, fetchImpl = globalThis.fetch, env = process.env } = {}, destPath) {
  const mkUrl = (rel) => rewriteGitHubUrl(`${baseUrl.replace(/\/+$/, '')}/${rel}`, env);
  const parseJsonl = (txt) =>
    String(txt ?? '')
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));

  const [inputsTxt, keysTxt] = await Promise.all([
    fetchTextChecked(mkUrl('exam-inputs.jsonl'), { fetchImpl }),
    fetchTextChecked(mkUrl('review-only/answer-key.jsonl'), { fetchImpl }),
  ]);
  const keyMap = new Map(parseJsonl(keysTxt).map((k) => [String(k.id), k]));
  const items = [];
  for (const inp of parseJsonl(inputsTxt)) {
    const k = keyMap.get(String(inp.id));
    if (!k) continue;
    items.push({ ...inp, ...k });
  }

  const histories = {};
  for (const p of personas ?? []) {
    const histTxt = await fetchTextChecked(mkUrl(`histories/${p}.jsonl`), { fetchImpl });
    histories[p] = parseJsonl(histTxt);
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  atomicWriteFileSync(
    destPath,
    JSON.stringify({ version: 'natural-timegrid-20261101-v2', histories, items }, null, 2) + '\n',
  );
  return { count: items.length, personas: Object.keys(histories).length };
}

export async function prepareB13Mrcr(
  { baseUrl, files, targetIds = [], fetchImpl = globalThis.fetch, env = process.env } = {},
  destPath,
) {
  const needed = new Set((targetIds ?? []).map(String));
  const existingById = new Map();
  if (destPath && fs.existsSync(destPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(destPath, 'utf8'));
      if (Array.isArray(prev)) {
        for (const item of prev) {
          if (item && item.id && typeof item.prompt === 'string' && item.prompt.length > 0) {
            existingById.set(String(item.id), item);
          }
        }
      }
    } catch {}
  }

  let newlyFetchedCount = 0;
  for (const [tag, relPath] of files ?? []) {
    const url = rewriteHfUrl(`${baseUrl.replace(/\/+$/, '')}/${relPath}`, env);
    let existingCompact = 0;
    let existingLong = 0;
    for (const item of existingById.values()) {
      if (item.splitTag !== tag) continue;
      const nc = Number(item.n_chars ?? 0);
      if (nc >= 100000 && nc <= 300000) existingCompact += 1;
      if (nc >= 450000 && nc <= 800000) existingLong += 1;
    }

    const missingNeededForSplit = [...needed].filter((id) => id.startsWith(`mrcr-${tag}-`) && !existingById.has(id));
    if (missingNeededForSplit.length === 0 && existingCompact >= 15 && existingLong >= 3) {
      console.log(`[CACHED B13 ${tag}] Reusing ${existingCompact} compact + ${existingLong} long-window items`);
      continue;
    }

    console.log(`[FETCH B13] Streaming Parquet ${tag} <- ${url} (missing targets: ${missingNeededForSplit.length})`);
    let extraKept = 0;
    let longKept = 0;
    const rows = await readParquetColumnsFromRemote({
      url,
      headers: hfHeaders(env),
      columnNames: ['n_needles', 'desired_msg_index', 'total_messages', 'n_chars', 'random_string_to_prepend', 'answer', 'prompt'],
      metaColumns: ['n_needles', 'desired_msg_index', 'total_messages', 'n_chars', 'random_string_to_prepend', 'answer'],
      fetchImpl,
      stallTimeoutMs: 90000,
      onProgress: ({ bytesRead, rowCursor, stopAfterRow }) => {
        console.log(`[FETCH B13 ${tag}] ${(bytesRead / (1024 * 1024)).toFixed(1)} MB streamed (row ${rowCursor}/${stopAfterRow})`);
      },
      rowPredicate: (meta, rowIdx) => {
        const tid = `mrcr-${tag}-${rowIdx}`;
        if (existingById.has(tid)) return false;
        if (needed.has(tid)) return true;
        const validPos = meta.total_messages > 0 && meta.desired_msg_index / meta.total_messages <= 0.65;
        if (!validPos) return false;
        if (meta.n_chars >= 100000 && meta.n_chars <= 300000 && existingCompact + extraKept < 15) {
          extraKept += 1;
          return true;
        }
        if (meta.n_chars >= 450000 && meta.n_chars <= 800000 && existingLong + longKept < 3) {
          longKept += 1;
          return true;
        }
        return false;
      },
    });
    for (const r of rows) {
      const item = {
        id: `mrcr-${tag}-${r._rowIdx}`,
        splitTag: tag,
        rowIdx: r._rowIdx,
        n_needles: r.n_needles,
        desired_msg_index: r.desired_msg_index,
        total_messages: r.total_messages,
        n_chars: r.n_chars,
        random_string_to_prepend: r.random_string_to_prepend,
        answer: r.answer,
        prompt: r.prompt,
      };
      existingById.set(String(item.id), item);
      newlyFetchedCount += 1;
    }
    if (rows.length > 0 && destPath) {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      atomicWriteFileSync(destPath, JSON.stringify([...existingById.values()], null, 2) + '\n');
    }
  }

  const out = [...existingById.values()];
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  atomicWriteFileSync(destPath, JSON.stringify(out, null, 2) + '\n');
  return { count: out.length, newlyFetched: newlyFetchedCount };
}

export async function prepareB14MemoryAgentBench(
  { dataset, config = 'default', slices = [], fetchImpl = globalThis.fetch, env = process.env } = {},
  destPath,
) {
  const baseUrl = getDatasetsServerBase(env);
  const contexts = {};
  const items = [];
  for (const sl of slices) {
    const url =
      `${baseUrl}/rows?dataset=${encodeURIComponent(dataset)}` +
      `&config=${encodeURIComponent(config)}&split=${encodeURIComponent(sl.split)}&offset=${sl.offset}&length=${sl.length}`;
    const resp = await fetchImpl(url, { headers: hfHeaders(env), signal: AbortSignal.timeout(120000) });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} querying ${baseUrl} for ${dataset}/${sl.split}`);
    }
    const payload = await resp.json();
    assertNoTruncatedCells(payload.rows, { dataset, split: sl.split });
    for (const entry of payload.rows ?? []) {
      const row = entry.row ?? {};
      const rowIdx = entry.row_idx;
      const contextKey = `${sl.split}:${rowIdx}`;
      const source = row.metadata?.source ?? sl.split;
      contexts[contextKey] = {
        split: sl.split,
        rowIdx,
        source,
        context: String(row.context ?? ''),
      };
      const questions = Array.isArray(row.questions) ? row.questions : [];
      const answers = Array.isArray(row.answers) ? row.answers : [];
      for (let qi = 0; qi < questions.length; qi++) {
        const ans = Array.isArray(answers[qi]) ? answers[qi] : [answers[qi]];
        items.push({
          id: `${contextKey}:q${qi}`,
          contextKey,
          split: sl.split,
          rowIdx,
          source,
          questionIdx: qi,
          question: String(questions[qi] ?? ''),
          answers: ans.map((a) => String(a ?? '')).filter(Boolean),
        });
      }
    }
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  atomicWriteFileSync(destPath, JSON.stringify({ contexts, items }, null, 2) + '\n');
  return { count: items.length, contexts: Object.keys(contexts).length };
}

function collectDockerImages(benchId, items) {
  const imgs = new Set();
  for (const it of items) {
    if (it.env_image) imgs.add(it.env_image);
    if (it.verifier_image) imgs.add(it.verifier_image);
    if (it.docker_image) imgs.add(it.docker_image);
    if (it.docker_image_full) imgs.add(it.docker_image_full);
    try {
      if (benchId === 'B06' && !it.docker_image) imgs.add(resolveB06DockerImage(it));
      else if (benchId === 'B07' && !it.docker_image) imgs.add(resolveB07DockerImage(it));
      else if (benchId === 'B08' && !it.docker_image_full) imgs.add(resolveB08DockerImage(it));
    } catch {}
  }
  return [...imgs];
}

function dockerImageExists(img, execFn) {
  try {
    execFn('docker', ['image', 'inspect', img], { inherit: false, timeoutMs: 10000 });
    return true;
  } catch {
    return false;
  }
}

export function findBasePython(execFn = defaultExec) {
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const cmd of candidates) {
    try {
      const out = String(execFn(
        cmd,
        ['-c', 'import sys; print(f"{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}")'],
        { inherit: false, timeoutMs: 8000 },
      ) ?? '').trim();
      const [maj, min] = out.split('.').map((n) => Number.parseInt(n, 10));
      if (Number.isFinite(maj) && Number.isFinite(min) && (maj > 3 || (maj === 3 && min >= 10))) {
        return { cmd, version: out };
      }
    } catch {}
  }
  throw new Error('Python >= 3.10 is required in PATH (`python3` or `python`) to auto-prepare B09/B10. Please install Python 3.10+ first.');
}

function parseSimpleToml(text) {
  const root = {};
  let section = root;
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const secMatch = line.match(/^\[([A-Za-z0-9_.-]+)\]$/);
    if (secMatch) {
      let cur = root;
      for (const part of secMatch[1].split('.')) {
        cur[part] = cur[part] && typeof cur[part] === 'object' ? cur[part] : {};
        cur = cur[part];
      }
      section = cur;
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const k = kv[1];
    let v = kv[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    } else if (/^-?\d+(\.\d+)?$/.test(v)) {
      v = Number(v);
    } else if (v === 'true' || v === 'false') {
      v = v === 'true';
    }
    section[k] = v;
  }
  return root;
}

function resolveVenvPythonPath(venvDir) {
  const cands = [
    path.join(venvDir, 'Scripts', 'python.exe'),
    path.join(venvDir, 'bin', 'python'),
    path.join(venvDir, 'bin', 'python3'),
  ];
  return cands.find((p) => fs.existsSync(p)) ?? (process.platform === 'win32' ? cands[0] : cands[1]);
}

function copyDirRecursiveSync(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) copyDirRecursiveSync(src, dst);
    else fs.copyFileSync(src, dst);
  }
}

/**
 * Automatically prepare B05 (Terminal-Bench) metadata JSON and env/verifier Docker images from Harbor.
 */
export async function prepareB05({
  cacheDir = path.join(BENCHMARKS_ROOT, '.cache'),
  taskIds = null,
  manifest = loadCuratedManifest(),
  env = process.env,
  execFn = defaultExec,
} = {}) {
  const resolvedCache = path.resolve(cacheDir);
  const datasetsDir = path.join(resolvedCache, 'datasets');
  const destPath = path.join(datasetsDir, 'b05_terminal_bench.json');
  const targets = (taskIds && taskIds.length > 0 ? taskIds : manifest.benchmarks?.B05?.curatedTaskIds ?? []).map(String);

  let existingItems = [];
  if (fs.existsSync(destPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(destPath, 'utf8'));
      existingItems = Array.isArray(parsed) ? parsed : parsed.items ?? [];
    } catch {}
  }
  const byId = new Map(existingItems.map((it) => [String(it.task_id), it]));

  const missingOrIncomplete = targets.filter((tid) => {
    const it = byId.get(tid);
    if (!it || !it.env_image || !it.verifier_image) return true;
    return !dockerImageExists(it.env_image, execFn) || !dockerImageExists(it.verifier_image, execFn);
  });

  if (targets.length > 0 && missingOrIncomplete.length === 0) {
    console.log(`[CACHED] B05 (${targets.length} task(s) & Docker images ready) -> ${destPath}`);
    return { benchId: 'B05', status: 'cached', path: destPath, tasks: targets };
  }

  try {
    execFn('git', ['--version'], { inherit: false, timeoutMs: 8000 });
  } catch {
    throw new Error('`git` is required in PATH to auto-prepare B05 (Terminal-Bench). Install Git first.');
  }
  try {
    execFn('docker', ['info', '--format', '{{.ServerVersion}}'], { inherit: false, timeoutMs: 8000 });
  } catch {
    throw new Error('Running Docker daemon is required to auto-build B05 (Terminal-Bench) images.');
  }

  const repoDir = path.join(datasetsDir, 'b05_harbor_repo');
  const repoUrl = rewriteGitHubUrl(EXTERNAL_ENV_SPECS.B05.repo, env);
  if (!fs.existsSync(path.join(repoDir, '.git'))) {
    fs.mkdirSync(datasetsDir, { recursive: true });
    console.log(`[PREPARE B05] Shallow sparse-cloning Harbor Terminal-Bench from ${repoUrl}...`);
    execFn('git', ['clone', '--depth', '1', '--filter=blob:none', '--sparse', repoUrl, repoDir], { env });
  }
  const sparsePaths = targets.map((tid) => `tasks/${tid}`);
  if (sparsePaths.length > 0) {
    console.log(`[PREPARE B05] Sparse checkout tasks: ${targets.join(', ')}`);
    execFn('git', ['-C', repoDir, 'sparse-checkout', 'set', ...sparsePaths], { env });
  }

  for (const tid of targets) {
    const taskDir = path.join(repoDir, 'tasks', tid);
    if (!fs.existsSync(taskDir)) {
      throw new Error(`Harbor task directory missing after sparse-checkout: ${taskDir}`);
    }
    const instPath = path.join(taskDir, 'instruction.md');
    const instruction = fs.existsSync(instPath) ? fs.readFileSync(instPath, 'utf8') : `Solve task ${tid} in /app.`;
    const tomlPath = path.join(taskDir, 'task.toml');
    const task_toml = fs.existsSync(tomlPath) ? parseSimpleToml(fs.readFileSync(tomlPath, 'utf8')) : {};

    const safe = sanitizeB05TagFragment(tid);
    const envImage = `acb-b05-${safe}-env:latest`;
    const verImage = `acb-b05-${safe}-verifier:latest`;

    const envContext = fs.existsSync(path.join(taskDir, 'environment', 'Dockerfile'))
      ? path.join(taskDir, 'environment')
      : taskDir;
    const envDockerfile = path.join(envContext, 'Dockerfile');
    if (!dockerImageExists(envImage, execFn)) {
      console.log(`[DOCKER BUILD B05] ${envImage} (${tid})`);
      execFn('docker', ['build', '-t', envImage, '-f', envDockerfile, envContext], { env, timeoutMs: 900000 });
    } else {
      console.log(`[DOCKER CACHED] ${envImage}`);
    }

    if (!dockerImageExists(verImage, execFn)) {
      const explicitVerContext = path.join(taskDir, 'verifier');
      const explicitVerDockerfile = path.join(explicitVerContext, 'Dockerfile');
      if (fs.existsSync(explicitVerDockerfile)) {
        console.log(`[DOCKER BUILD B05] ${verImage} (verifier Dockerfile)`);
        execFn('docker', ['build', '-t', verImage, '-f', explicitVerDockerfile, explicitVerContext], { env, timeoutMs: 900000 });
      } else {
        const tmpCtx = fs.mkdtempSync(path.join(os.tmpdir(), `acb-b05-ver-${safe}-`));
        try {
          const testsSrc = path.join(taskDir, 'tests');
          const testsDst = path.join(tmpCtx, 'tests');
          if (fs.existsSync(testsSrc)) {
            copyDirRecursiveSync(testsSrc, testsDst);
          } else {
            fs.mkdirSync(testsDst, { recursive: true });
            fs.writeFileSync(path.join(testsDst, 'test.sh'), '#!/usr/bin/env bash\nexit 1\n', 'utf8');
          }
          const dfContent = [
            `FROM ${envImage}`,
            'COPY tests /tests',
            'RUN chmod +x /tests/test.sh 2>/dev/null || true',
            'WORKDIR /',
            '',
          ].join('\n');
          fs.writeFileSync(path.join(tmpCtx, 'Dockerfile'), dfContent, 'utf8');
          console.log(`[DOCKER BUILD B05] ${verImage} (overlay /tests onto ${envImage})`);
          execFn('docker', ['build', '-t', verImage, tmpCtx], { env, timeoutMs: 600000 });
        } finally {
          fs.rmSync(tmpCtx, { recursive: true, force: true });
        }
      }
    } else {
      console.log(`[DOCKER CACHED] ${verImage}`);
    }

    byId.set(tid, {
      task_id: tid,
      instruction,
      task_toml,
      env_image: envImage,
      verifier_image: verImage,
    });
  }

  const merged = [...byId.values()];
  fs.mkdirSync(datasetsDir, { recursive: true });
  atomicWriteFileSync(destPath, JSON.stringify(merged, null, 2) + '\n');
  return { benchId: 'B05', status: 'prepared', path: destPath, tasks: targets, count: merged.length };
}

/**
 * Automatically provision B09 (AppWorld) Python venv & data under `<cacheDir>`.
 */
export async function prepareB09({
  cacheDir = path.join(BENCHMARKS_ROOT, '.cache'),
  env = process.env,
  execFn = defaultExec,
} = {}) {
  const resolvedCache = path.resolve(cacheDir);
  const venvDir = path.join(resolvedCache, 'venvs', 'appworld');
  const dataDir = path.resolve(env?.APPWORLD_ROOT ?? path.join(resolvedCache, 'datasets', 'b09_appworld'));
  const existingPy = (env?.APPWORLD_PYTHON && fs.existsSync(env.APPWORLD_PYTHON))
    ? env.APPWORLD_PYTHON
    : resolveVenvPythonPath(venvDir);

  if (fs.existsSync(existingPy) && fs.existsSync(dataDir)) {
    console.log(`[CACHED] B09 (AppWorld venv & data) -> ${dataDir}`);
    return { benchId: 'B09', status: 'cached', pythonExe: existingPy, dataDir };
  }

  const basePy = findBasePython(execFn);
  fs.mkdirSync(path.dirname(venvDir), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  if (!fs.existsSync(resolveVenvPythonPath(venvDir))) {
    console.log(`[PREPARE B09] Creating venv at ${venvDir} using ${basePy.cmd} (${basePy.version})...`);
    execFn(basePy.cmd, ['-m', 'venv', venvDir], { env });
  }
  const venvPy = resolveVenvPythonPath(venvDir);
  const childEnv = { ...env, APPWORLD_ROOT: dataDir };
  console.log('[PREPARE B09] Installing appworld package into isolated venv...');
  execFn(venvPy, ['-m', 'pip', 'install', '-U', 'pip'], { env: childEnv });
  execFn(venvPy, ['-m', 'pip', 'install', 'appworld'], { env: childEnv, timeoutMs: 900000 });
  console.log('[PREPARE B09] Running appworld install & download data...');
  execFn(venvPy, ['-m', 'appworld.cli', 'install'], { env: childEnv, timeoutMs: 900000 });
  execFn(venvPy, ['-m', 'appworld.cli', 'download', 'data', '--root', dataDir], { env: childEnv, timeoutMs: 900000 });

  return { benchId: 'B09', status: 'prepared', pythonExe: venvPy, dataDir };
}

/**
 * Automatically provision B10 (tau2-bench) Python venv & repo data under `<cacheDir>`.
 */
export async function prepareB10({
  cacheDir = path.join(BENCHMARKS_ROOT, '.cache'),
  env = process.env,
  execFn = defaultExec,
} = {}) {
  const resolvedCache = path.resolve(cacheDir);
  const venvDir = path.join(resolvedCache, 'venvs', 'tau2');
  const repoDir = path.join(resolvedCache, 'datasets', 'tau2-bench');
  const dataDir = path.resolve(env?.TAU2_DATA_DIR ?? path.join(repoDir, 'data'));
  const existingPy = (env?.TAU2_PYTHON && fs.existsSync(env.TAU2_PYTHON))
    ? env.TAU2_PYTHON
    : resolveVenvPythonPath(venvDir);

  if (fs.existsSync(existingPy) && fs.existsSync(dataDir)) {
    console.log(`[CACHED] B10 (tau2-bench venv & data) -> ${dataDir}`);
    return { benchId: 'B10', status: 'cached', pythonExe: existingPy, dataDir };
  }

  const basePy = findBasePython(execFn);
  fs.mkdirSync(path.dirname(venvDir), { recursive: true });
  fs.mkdirSync(path.dirname(repoDir), { recursive: true });

  if (!fs.existsSync(path.join(repoDir, 'pyproject.toml')) && !fs.existsSync(dataDir)) {
    try {
      execFn('git', ['--version'], { inherit: false, timeoutMs: 8000 });
    } catch {
      throw new Error('`git` is required in PATH to auto-prepare B10 (tau2-bench). Install Git first.');
    }
    const repoUrl = rewriteGitHubUrl(EXTERNAL_ENV_SPECS.B10.repo, env);
    console.log(`[PREPARE B10] Shallow-cloning tau2-bench from ${repoUrl}...`);
    execFn('git', ['clone', '--depth', '1', repoUrl, repoDir], { env });
  }

  if (!fs.existsSync(resolveVenvPythonPath(venvDir))) {
    console.log(`[PREPARE B10] Creating venv at ${venvDir} using ${basePy.cmd} (${basePy.version})...`);
    execFn(basePy.cmd, ['-m', 'venv', venvDir], { env });
  }
  const venvPy = resolveVenvPythonPath(venvDir);
  console.log('[PREPARE B10] Installing tau2-bench into isolated venv...');
  execFn(venvPy, ['-m', 'pip', 'install', '-U', 'pip'], { env });
  execFn(venvPy, ['-m', 'pip', 'install', '-e', repoDir], { env, timeoutMs: 900000 });

  return { benchId: 'B10', status: 'prepared', pythonExe: venvPy, dataDir };
}

export async function prepareDatasets({
  benchmarks = null,
  profile = null,
  cacheDir = path.join(BENCHMARKS_ROOT, '.cache'),
  listOnly = false,
  pullDocker = false,
  setupPython = true,
  buildB05 = true,
  force = false,
  maxRows = 500,
  taskIdsByBench = null,
  indexSession = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
  execFn = defaultExec,
} = {}) {
  const manifest = loadCuratedManifest();
  const resolvedCache = path.resolve(cacheDir);
  const datasetsDir = path.join(resolvedCache, 'datasets');

  let selected;
  if (benchmarks) {
    selected = String(benchmarks).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  } else if (profile) {
    const pKey = String(profile).toLowerCase();
    const profSpec = manifest.profiles?.[pKey];
    if (!profSpec) {
      throw new Error(`Unknown --profile "${profile}". Expected one of: ${Object.keys(manifest.profiles ?? {}).join(', ')}.`);
    }
    selected = [...profSpec.benchmarks];
  } else {
    selected = Object.keys(manifest.benchmarks).filter(b => !manifest.benchmarks[b].optIn);
  }

  const report = [];
  for (const bid of selected) {
    const meta = manifest.benchmarks[bid];
    if (!meta) throw new Error(`Unknown benchmark "${bid}".`);
    if (meta.optIn) throw new Error('Use prepare-source with the pinned snapshot for ' + bid);
    const dl = DOWNLOAD_SPECS[bid];
    const ext = EXTERNAL_ENV_SPECS[bid];
    const profileOverrides = Object.values(manifest.profiles ?? {}).flatMap((p) =>
      Array.isArray(p?.taskOverrides?.[bid]) ? p.taskOverrides[bid] : [],
    );
    const rawTargets = [...(taskIdsByBench?.[bid] ?? meta.curatedTaskIds ?? []), ...profileOverrides];
    const targetTaskIds = [...new Set(rawTargets.flatMap((id) => parseChainTaskId(id).subTaskIds))];

    if (listOnly) {
      const cachedPath = dl ? path.join(datasetsDir, dl.outFile) : (bid === 'B05' ? path.join(datasetsDir, 'b05_terminal_bench.json') : null);
      const exists = cachedPath ? fs.existsSync(cachedPath) : bid === 'P0' || bid === 'B04';
      report.push({
        benchId: bid,
        name: meta.name,
        license: meta.dataset?.license ?? 'Unknown',
        source: meta.dataset?.source ?? 'Built-in',
        cached: exists,
        cachePath: cachedPath,
        note: ext?.notes ?? null,
      });
      continue;
    }

    if (bid === 'P0' || bid === 'B04') {
      report.push({ benchId: bid, status: 'built-in', note: 'Self-contained generator (no download required).' });
      continue;
    }

    if (dl) {
      const destPath = path.join(datasetsDir, dl.outFile);
      if (fs.existsSync(destPath) && !force) {
        console.log(`[CACHED] ${bid} -> ${destPath}`);
        report.push({ benchId: bid, status: 'cached', path: destPath });
      } else if (dl.kind === 'hf-raw') {
        console.log(`[FETCH] ${bid} <- ${rewriteHfUrl(dl.url, env)}`);
        const res = await fetchHfRawFile(dl.url, destPath, fetchImpl, env);
        report.push({ benchId: bid, status: 'downloaded', path: destPath, ...res });
      } else if (dl.kind === 'hf-rows') {
        const effMaxRows = Math.max(maxRows, dl.defaultMaxRows ?? 500);
        console.log(`[FETCH] ${bid} <- HuggingFace ${dl.dataset} (maxRows=${effMaxRows})`);
        const res = await fetchHfRows(
          { benchId: bid, ...dl, maxRows: effMaxRows, targetIds: targetTaskIds, fetchImpl, env },
          destPath,
        );
        report.push({ benchId: bid, status: 'downloaded', path: destPath, ...res });
      } else if (dl.kind === 'github-locomo') {
        console.log(`[FETCH] ${bid} <- ${rewriteGitHubUrl(dl.url, env)}`);
        const res = await prepareB11LoCoMo({ ...dl, fetchImpl, env }, destPath);
        report.push({ benchId: bid, status: 'downloaded', path: destPath, ...res });
      } else if (dl.kind === 'github-ornn8') {
        console.log(`[FETCH] ${bid} <- ${rewriteGitHubUrl(dl.baseUrl, env)}`);
        const res = await prepareB12Ornn8({ ...dl, fetchImpl, env }, destPath);
        report.push({ benchId: bid, status: 'downloaded', path: destPath, ...res });
      } else if (dl.kind === 'hf-parquet-mrcr') {
        console.log(`[FETCH] ${bid} <- HuggingFace openai/mrcr Parquet slices`);
        const res = await prepareB13Mrcr({ ...dl, targetIds: targetTaskIds, fetchImpl, env }, destPath);
        report.push({ benchId: bid, status: 'downloaded', path: destPath, ...res });
      } else if (dl.kind === 'hf-rows-mab') {
        console.log(`[FETCH] ${bid} <- HuggingFace ${dl.dataset}`);
        const res = await prepareB14MemoryAgentBench({ ...dl, fetchImpl, env }, destPath);
        report.push({ benchId: bid, status: 'downloaded', path: destPath, ...res });
      }

      const index = fs.existsSync(destPath) ? datasetIndex(destPath, bid, { persist: true, session: indexSession }) : null;
      if (index) report.at(-1).indexedRows = index.rows.length;
      if (pullDocker && meta.requiresDocker && fs.existsSync(destPath)) {
        const targetSet = new Set(targetTaskIds.map(String));
        let targetItems;
        if (index) {
          const ids = targetSet.size ? [...targetSet] : index.rows.slice(0, 5).map(row => row.id);
          targetItems = readIndexedItems(destPath, index, ids);
        } else {
          const raw = JSON.parse(fs.readFileSync(destPath, 'utf8'));
          const items = Array.isArray(raw) ? raw : raw.items ?? [];
          targetItems = targetSet.size > 0
            ? items.filter((x) => targetSet.has(String(x.task_id ?? x.instance_id)))
            : items.slice(0, 5);
        }
        for (const img of collectDockerImages(bid, targetItems)) {
          if (dockerImageExists(img, execFn)) {
            console.log(`[DOCKER CACHED] ${img}`);
          } else {
            console.log(`[DOCKER PULL] ${img}`);
            execFn('docker', ['pull', img], { env, timeoutMs: 900000 });
          }
        }
      }
      continue;
    }

    if (bid === 'B05') {
      if (buildB05) {
        const res = await prepareB05({ cacheDir: resolvedCache, taskIds: targetTaskIds, manifest, env, execFn });
        report.push(res);
      } else {
        report.push({ benchId: bid, status: 'skipped-b05', upstream: ext.repo, note: ext.notes });
      }
      continue;
    }

    if (bid === 'B09') {
      if (setupPython) {
        report.push(await prepareB09({ cacheDir: resolvedCache, env, execFn }));
      } else {
        report.push({ benchId: bid, status: 'skipped-python', upstream: ext.repo, note: ext.notes });
      }
      continue;
    }

    if (bid === 'B10') {
      if (setupPython) {
        report.push(await prepareB10({ cacheDir: resolvedCache, env, execFn }));
      } else {
        report.push({ benchId: bid, status: 'skipped-python', upstream: ext.repo, note: ext.notes });
      }
      continue;
    }

    if (ext) {
      console.log(`[INFO] ${bid} (${meta.name}): ${ext.notes} Upstream: ${ext.repo}`);
      report.push({ benchId: bid, status: 'manual-setup-info', upstream: ext.repo, note: ext.notes });
    }
  }
  return report;
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isEntry) {
  const flags = parsePrepareArgs();
  const res = await prepareDatasets({
    benchmarks: flags.benchmarks ?? null,
    profile: flags.profile ?? null,
    cacheDir: flags['cache-dir'] ?? path.join(BENCHMARKS_ROOT, '.cache'),
    listOnly: Boolean(flags.list),
    pullDocker: Boolean(flags['pull-docker']),
    setupPython: !Boolean(flags['no-python']),
    buildB05: !Boolean(flags['no-b05']),
    force: Boolean(flags.force),
    maxRows: flags['max-rows'] ? Number(flags['max-rows']) : 500,
  });
  console.log(JSON.stringify(res, null, 2));
}
