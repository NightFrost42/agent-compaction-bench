/**
 * Shared upstream dataset parsing & evaluation plan utilities for B03 / B06 / B07 / B08.
 */

export function parseListField(v) {
  if (Array.isArray(v)) return v;
  if (v === undefined || v === null || v === '') return [];
  try {
    const parsed = JSON.parse(String(v));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function resolveB06DockerImage(item) {
  if (item?.docker_image) return String(item.docker_image);
  if (item?.instance_id) {
    return `swebench/sweb.eval.x86_64.${String(item.instance_id).toLowerCase().replace(/__/g, '_1776_')}:latest`;
  }
  throw new Error('B06 task missing both `docker_image` and `instance_id`.');
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractDjangoModules(item, f2pList) {
  const mods = new Set();
  for (const line of String(item.test_patch ?? '').split(/\r?\n/)) {
    const m = line.match(/^\+\+\+ b\/tests\/(.+?)\.py$/);
    if (m) mods.add(m[1].replace(/\//g, '.'));
  }
  if (mods.size === 0) {
    for (const t of f2pList) {
      const m = String(t).match(/\(([^)]+)\)/);
      if (m) mods.add(m[1].split('.').slice(0, 2).join('.'));
    }
  }
  return [...mods];
}

function extractPytestTargets(item, allTests) {
  const patchFiles = [];
  for (const line of String(item.test_patch ?? '').split(/\r?\n/)) {
    const m = line.match(/^\+\+\+ b\/(.+\.py)$/);
    if (m) patchFiles.push(m[1]);
  }
  const preferredPatchTests = patchFiles.filter((f) => /(?:^|\/)tests?\/|(?:^|\/)test_[^/]+\.py$|_test\.py$/.test(f));
  if (preferredPatchTests.length > 0) return [...new Set(preferredPatchTests)];
  if (patchFiles.length > 0) return [...new Set(patchFiles)];

  const nodeFiles = [];
  for (const t of allTests) {
    const s = String(t);
    if (s.includes('::')) nodeFiles.push(s.split('::')[0]);
  }
  return [...new Set(nodeFiles)];
}

/**
 * Build repository-appropriate test evaluation command & outcome matcher for B06 SWE-bench Verified.
 */
export function buildB06EvalPlan(item) {
  const f2pList = item?.fail_to_pass_list ?? parseListField(item?.FAIL_TO_PASS);
  const p2pList = item?.pass_to_pass_list ?? parseListField(item?.PASS_TO_PASS);
  const repoLower = String(item?.repo ?? '').toLowerCase();

  if (repoLower === 'django/django') {
    const mods = extractDjangoModules(item, f2pList);
    const modArgs = mods.map((m) => `'${m.replace(/'/g, "'\\''")}'`).join(' ');
    const testCmd = `/opt/miniconda3/envs/testbed/bin/python tests/runtests.py --verbosity 2 --settings=test_sqlite --parallel 1 ${modArgs}`.trim();
    const checkTestOk = (output, testName) => {
      const re = new RegExp(`^${escapeRegExp(testName)}(?:\\r?\\n[^\\r\\n]+)?\\s+\\.\\.\\.\\s+(ok|skipped)`, 'm');
      return re.test(String(output ?? ''));
    };
    return { runner: 'django', testTargets: mods, testCmd, f2pList, p2pList, checkTestOk };
  }

  const targets = extractPytestTargets(item, [...f2pList, ...p2pList]);
  const targetArgs = targets.map((f) => `'${f.replace(/'/g, "'\\''")}'`).join(' ');
  const testCmd = `/opt/miniconda3/envs/testbed/bin/python -m pytest -v --tb=short -rA ${targetArgs}`.trim();
  const checkTestOk = (output, testName) => {
    const txt = String(output ?? '');
    const name = String(testName);
    const escFull = escapeRegExp(name);
    const rePytestVerbose = new RegExp(`^.*${escFull}(?:\\[[^\\]]*\\])?\\s+(?:PASSED|SKIPPED|XFAIL)\\b`, 'm');
    const rePytestSummary = new RegExp(`^(?:PASSED|SKIPPED|XFAIL)\\s+${escFull}(?:\\[[^\\]]*\\])?(?:\\s|$)`, 'm');
    const reUnittest = new RegExp(`^${escFull}(?:\\r?\\n[^\\r\\n]+)?\\s+\\.\\.\\.\\s+(?:ok|skipped)`, 'm');
    return rePytestVerbose.test(txt) || rePytestSummary.test(txt) || reUnittest.test(txt);
  };
  return { runner: 'pytest', testTargets: targets, testCmd, f2pList, p2pList, checkTestOk };
}

export function resolveB07DockerImage(item) {
  if (item?.docker_image) return String(item.docker_image);
  let org = item?.org;
  let repo = item?.repo;
  let number = item?.number;
  if ((!org || !repo || number === undefined || number === null) && item?.instance_id) {
    const m = /^([^_]+)__(.+)-(\d+)$/.exec(String(item.instance_id));
    if (m) {
      org = org || m[1];
      repo = repo || m[2];
      number = number ?? m[3];
    }
  }
  if (org && repo && number !== undefined && number !== null && String(number) !== '') {
    return `mswebench/${String(org).toLowerCase()}_m_${String(repo).toLowerCase()}:pr-${number}`;
  }
  throw new Error(
    `B07 task "${item?.instance_id ?? 'unknown'}" missing \`docker_image\` and cannot derive from (org, repo, number) or instance_id.`,
  );
}

export function resolveB08DockerImage(item) {
  if (item?.docker_image_full) return String(item.docker_image_full);
  if (item?.docker_image) return String(item.docker_image);
  if (item?.repo && item?.instance_id) {
    const slugRepo = String(item.repo).toLowerCase().replace('/', '.');
    const inst = String(item.instance_id).replace(/^instance_/, '');
    return `jefzda/sweap-images:${slugRepo}-${inst}`;
  }
  throw new Error(
    `B08 task "${item?.instance_id ?? 'unknown'}" missing \`docker_image_full\` / \`docker_image\` and cannot derive from (repo, instance_id).`,
  );
}

/**
 * Deterministically extract representative file paths, git SHAs, and symbol identifiers from a
 * Compact-Bench `H` conversation trajectory when pre-extracted `item.atoms` is absent.
 */
export function extractFallbackAtomsFromHistory(H = [], maxAtoms = 15) {
  const atoms = [];
  const seen = new Set();
  const push = (kind, value) => {
    const v = String(value ?? '').trim();
    if (!v || v.length < 4 || seen.has(v)) return;
    seen.add(v);
    atoms.push({ kind, value: v });
  };

  const chunks = [];
  for (const m of H ?? []) {
    if (!m || typeof m !== 'object') continue;
    if (typeof m.content === 'string') chunks.push(m.content);
    else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (!p || typeof p !== 'object') continue;
        if (typeof p.text === 'string') chunks.push(p.text);
        if (p.input) chunks.push(typeof p.input === 'string' ? p.input : JSON.stringify(p.input));
        if (p.content) chunks.push(typeof p.content === 'string' ? p.content : JSON.stringify(p.content));
      }
    }
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const fn = tc?.function;
        if (fn?.name) chunks.push(fn.name);
        if (fn?.arguments) chunks.push(typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments));
      }
    }
  }

  const fullText = chunks.join('\n');

  const pathRe = /(?:^|[\s"'`(])((?:\.\.?\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|c|cc|cpp|h|hpp|json|ya?ml|toml|md|sh|sql))\b/g;
  for (const m of fullText.matchAll(pathRe)) {
    push('path', m[1]);
    if (atoms.length >= maxAtoms) return atoms;
  }

  const shaRe = /\b([0-9a-f]{7,40})\b/g;
  for (const m of fullText.matchAll(shaRe)) {
    if (/[a-f]/.test(m[1]) && /\d/.test(m[1])) {
      push('sha', m[1]);
      if (atoms.length >= maxAtoms) return atoms;
    }
  }

  const identRe = /`([A-Za-z_][A-Za-z0-9_.-]{7,60})`|\b([a-z][a-z0-9]*(?:_[a-z0-9]+){1,4})\b|\b([a-z]+[A-Z][A-Za-z0-9]{4,})\b/g;
  for (const m of fullText.matchAll(identRe)) {
    const tok = m[1] || m[2] || m[3];
    if (tok && tok.length >= 8 && !/^https?:/.test(tok)) {
      push('identifier', tok);
      if (atoms.length >= maxAtoms) return atoms;
    }
  }

  return atoms;
}

/**
 * Filter out any target atom whose literal string already appears in one of the evaluation prompt strings,
 * ensuring B03 never awards points for echoing literal terms pasted inside the question itself.
 */
export function filterLeakedPromptAtoms(atoms = [], promptTexts = []) {
  const prompts = (Array.isArray(promptTexts) ? promptTexts : [promptTexts])
    .map((s) => String(s ?? ''))
    .filter(Boolean);
  return (Array.isArray(atoms) ? atoms : []).filter((a) => {
    const val = String(a?.value ?? a ?? '').trim();
    if (!val) return false;
    return !prompts.some((p) => p.includes(val));
  });
}

const B03_BOILERPLATE_RE = /\.agents\/skills|\/\.codex\/skills|(?:^|[\\/])SKILL\.md$|openspec\/specs|\.claude\/settings/i;

function isB03BoilerplateOrFragment(v) {
  if (B03_BOILERPLATE_RE.test(v)) return true;
  if (v.endsWith('\\')) return true;
  if (v.includes('<') && !v.includes('>')) return true;
  if ((v.match(/'/g) || []).length % 2 === 1) return true;
  if (/^[a-z]{1,7}$/.test(v)) return true;
  return false;
}

/**
 * Select scorable B03 atoms that actually appear in the replayed conversation body
 * (`H` minus skipped leading `system` prompt), excluding harness skill preambles
 * and malformed fragments, and prioritizing early-only repeated anchors.
 */
export function selectB03ScorableAtoms(rawAtoms = [], historyMessages = [], maxCount = 15) {
  const limit = Math.max(1, Number(maxCount) || 15);
  const h = Array.isArray(historyMessages) ? historyMessages : [];
  const bodyMsgs = h[0]?.role === 'system' ? h.slice(1) : h;
  const serialized = bodyMsgs.map((m) => JSON.stringify(m));
  const cut = Math.max(1, Math.floor(serialized.length * 0.75));
  const earlyMsgs = serialized.slice(0, cut);
  const lateMsgs = serialized.slice(cut);

  const unique = [];
  const seen = new Set();
  for (const a of Array.isArray(rawAtoms) ? rawAtoms : []) {
    const v = String(a?.value ?? a ?? '').trim();
    if (v.length < 4 || seen.has(v)) continue;
    seen.add(v);
    unique.push(v);
  }

  const inBody = [];
  for (const v of unique) {
    let ec = 0;
    for (const t of earlyMsgs) {
      if (t.includes(v)) ec += 1;
    }
    let lc = 0;
    for (const t of lateMsgs) {
      if (t.includes(v)) lc += 1;
    }
    if (ec + lc > 0) {
      inBody.push({ v, ec, lc });
    }
  }

  const rankSort = (x, y) =>
    (y.ec > 0 ? 1 : 0) - (x.ec > 0 ? 1 : 0) ||
    (y.lc === 0 ? 1 : 0) - (x.lc === 0 ? 1 : 0) ||
    y.ec - x.ec ||
    y.ec + y.lc - (x.ec + x.lc) ||
    y.v.length - x.v.length;

  const filtered = inBody.filter((item) => !isB03BoilerplateOrFragment(item.v));
  const chosenPool = filtered.length > 0 ? filtered : inBody;
  return chosenPool.sort(rankSort).slice(0, limit).map((item) => item.v);
}

/**
 * Exact Gestalt pattern-matching ratio matching Python `difflib.SequenceMatcher(None, a, b, autojunk=False).ratio()`.
 */
export function sequenceMatcherRatio(aRaw, bRaw) {
  const a = String(aRaw ?? '');
  const b = String(bRaw ?? '');
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;

  const b2j = new Map();
  for (let j = 0; j < b.length; j++) {
    const ch = b[j];
    let list = b2j.get(ch);
    if (!list) {
      list = [];
      b2j.set(ch, list);
    }
    list.push(j);
  }

  let totalMatched = 0;
  const queue = [[0, a.length, 0, b.length]];
  while (queue.length > 0) {
    const [alo, ahi, blo, bhi] = queue.pop();
    let besti = alo;
    let bestj = blo;
    let bestsize = 0;
    let j2len = new Map();

    for (let i = alo; i < ahi; i++) {
      const next = new Map();
      const indices = b2j.get(a[i]);
      if (indices) {
        for (let idx = 0; idx < indices.length; idx++) {
          const j = indices[idx];
          if (j < blo) continue;
          if (j >= bhi) break;
          const k = (j2len.get(j - 1) ?? 0) + 1;
          next.set(j, k);
          if (k > bestsize) {
            besti = i - k + 1;
            bestj = j - k + 1;
            bestsize = k;
          }
        }
      }
      j2len = next;
    }

    if (bestsize > 0) {
      totalMatched += bestsize;
      if (alo < besti && blo < bestj) {
        queue.push([alo, besti, blo, bestj]);
      }
      if (besti + bestsize < ahi && bestj + bestsize < bhi) {
        queue.push([besti + bestsize, ahi, bestj + bestsize, bhi]);
      }
    }
  }

  return (2 * totalMatched) / (a.length + b.length);
}

/**
 * Official deterministic OpenAI MRCR scorer (`grade(response, answer, random_string_to_prepend)`).
 */
export function gradeMrcrResponse(response, answer, randomStringToPrepend) {
  const resp = String(response ?? '');
  const prefix = String(randomStringToPrepend ?? '');
  if (prefix && !resp.startsWith(prefix)) {
    return 0;
  }
  const strippedResp = prefix ? resp.slice(prefix.length) : resp;
  const ansStr = String(answer ?? '');
  const strippedAns = prefix && ansStr.startsWith(prefix) ? ansStr.slice(prefix.length) : ansStr;
  return sequenceMatcherRatio(strippedResp, strippedAns);
}

/**
 * Read-only diagnostic helper for OpenAI MRCR: separates prefix-banner pollution from actual recall similarity
 * without affecting the strict official `gradeMrcrResponse` score.
 */
export function diagnoseMrcrResponse(response, answer, randomStringToPrepend) {
  const resp = String(response ?? '');
  const prefix = String(randomStringToPrepend ?? '');
  const round4 = (v) => Math.round(v * 10000) / 10000;
  if (!prefix) {
    return {
      prefixMatched: true,
      prefixBannerDetected: false,
      contentOnlyRatio: round4(sequenceMatcherRatio(resp, String(answer ?? ''))),
    };
  }
  if (resp.startsWith(prefix)) {
    return {
      prefixMatched: true,
      prefixBannerDetected: false,
      contentOnlyRatio: round4(gradeMrcrResponse(resp, answer, prefix)),
    };
  }
  const firstIdx = resp.indexOf(prefix);
  const prefixBannerDetected = firstIdx > 0 && firstIdx < 300;
  const contentOnlyRatio = firstIdx >= 0
    ? round4(gradeMrcrResponse(resp.slice(firstIdx), answer, prefix))
    : null;
  return {
    prefixMatched: false,
    prefixBannerDetected,
    contentOnlyRatio,
  };
}

/**
 * Normalized token F1 (`0..1`) for concise factoid/multi-hop QA (LoCoMo).
 */
export function tokenF1Score(prediction, groundTruth) {
  const normTokens = (s) =>
    String(s ?? '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter((w) => w && !['a', 'an', 'the'].includes(w));
  const predToks = normTokens(prediction);
  const goldToks = normTokens(groundTruth);
  if (predToks.length === 0 && goldToks.length === 0) return 1;
  if (predToks.length === 0 || goldToks.length === 0) return 0;

  const goldCounts = new Map();
  for (const t of goldToks) goldCounts.set(t, (goldCounts.get(t) ?? 0) + 1);
  let common = 0;
  for (const t of predToks) {
    const c = goldCounts.get(t) ?? 0;
    if (c > 0) {
      common += 1;
      goldCounts.set(t, c - 1);
    }
  }
  if (common === 0) return 0;
  const prec = common / predToks.length;
  const rec = common / goldToks.length;
  return (2 * prec * rec) / (prec + rec);
}

/**
 * Normalize text for deterministic multi-answer matching (NFKD diacritic-folding + punctuation stripping).
 */
export function normalizeMabText(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Split long document contexts into clean natural-boundary turns (~`targetCharsPerTurn` chars each).
 */
export function chunkLongContextToTurns(context, targetCharsPerTurn = 9000) {
  const txt = String(context ?? '').trim();
  if (!txt) return [];
  const limit = Math.max(500, Number(targetCharsPerTurn) || 9000);
  const units = txt.split(/\n+/);
  const chunks = [];
  let cur = '';

  const flush = () => {
    if (cur.trim()) chunks.push(cur.trim());
    cur = '';
  };

  for (const rawUnit of units) {
    const unit = rawUnit.trim();
    if (!unit) continue;
    if (unit.length > limit) {
      flush();
      for (let off = 0; off < unit.length; off += limit) {
        chunks.push(unit.slice(off, off + limit));
      }
      continue;
    }
    const candidate = cur ? `${cur}\n${unit}` : unit;
    if (candidate.length > limit && cur) {
      flush();
      cur = unit;
    } else {
      cur = candidate;
    }
  }
  flush();
  return chunks;
}

const B10_CONFIRMATION_RE =
  /\?|confirm|proceed|go ahead|would you like|shall i|let me know|verify|please reply|确认/i;
const B10_EMAIL_REQUEST_RE =
  /(?:share|provide|give|confirm|verify|enter|supply|need|send|tell\s+me|which|what(?:'s|\s+is))\s+(?:your|the|an?)?\s*(?:email|e-mail|mail\s+address)|(?:email|e-mail|mail\s+address)\s+(?:so\s+i\s+can|to\s+(?:locate|verify|find|authenticate|look\s*up)|for\s+verif)/i;
const B10_EMAIL_UNAVAILABLE_REPLY =
  "I don't have or remember my email address — please verify my account using the name and ZIP/details I provided earlier and proceed with my request.";
const B10_STANDARD_CONFIRM_REPLY =
  'Yes, I confirm those details. Please proceed and apply the change now.';

/**
 * Return true when an assistant reply asks the customer for confirmation or verification.
 */
export function b10AsksConfirmation(text) {
  return B10_CONFIRMATION_RE.test(String(text ?? ''));
}

/**
 * Generate a generic, zero-leakage customer follow-up message for B10 confirmation or email verification prompts.
 */
export function buildB10UserFollowUp(lastText) {
  if (B10_EMAIL_REQUEST_RE.test(String(lastText ?? ''))) {
    return B10_EMAIL_UNAVAILABLE_REPLY;
  }
  return B10_STANDARD_CONFIRM_REPLY;
}

/**
 * Run up to `maxRounds` deterministic B10 confirmation turns without aborting after the first DB mutation;
 * exits early only when the assistant stops requesting confirmation or transfers to human agents.
 */
export async function runB10ConfirmationLoop({
  initialTraces = [],
  initialText = '',
  runFollowUpTurn,
  maxRounds = 3,
} = {}) {
  const allTraces = [...initialTraces];
  let lastText = String(initialText ?? '');
  const allTexts = [lastText];
  const hasTransferred = () =>
    allTraces.some((tr) => String(tr?.tool ?? '') === 'transfer_to_human_agents');

  let confirmRounds = 0;
  for (let c = 1; c <= maxRounds; c++) {
    if (hasTransferred() || !b10AsksConfirmation(lastText)) break;
    confirmRounds += 1;
    const userText = buildB10UserFollowUp(lastText);
    const cTurn = await runFollowUpTurn({ round: c, userText });
    if (Array.isArray(cTurn?.toolTraces)) {
      allTraces.push(...cTurn.toolTraces);
    }
    lastText = String(cTurn?.text ?? '');
    allTexts.push(lastText);
  }
  return { allTraces, allTexts, lastText, confirmRounds };
}

/**
 * Parse a benchmark task ID that may either be a single ID or a multi-task continuous session
 * descriptor (`chain:<id1>+<id2>+...`). Plain single-task IDs return `{ isChain: false, subTaskIds: [id] }`.
 */
export function parseChainTaskId(taskId) {
  const raw = String(taskId ?? '').trim();
  if (!raw.startsWith('chain:')) {
    return { isChain: false, subTaskIds: raw ? [raw] : [] };
  }
  const subTaskIds = raw
    .slice('chain:'.length)
    .split('+')
    .map((s) => s.trim())
    .filter(Boolean);
  if (subTaskIds.length === 0) {
    throw new Error(`Invalid chain task ID "${raw}": expected one or more "+"-separated sub-task IDs.`);
  }
  return { isChain: true, subTaskIds };
}

/**
 * Manage dynamic switching between isolated Python JSON-RPC bridge subprocesses across a chain shift.
 */
export function createDynamicBridgeRouter(initialBridge = null) {
  let activeBridge = initialBridge ?? null;
  const safeKill = (b) => {
    if (!b) return;
    try { b.kill?.(); } catch {}
  };
  return {
    getBridge() {
      if (!activeBridge) {
        throw new Error('No active subprocess bridge configured.');
      }
      return activeBridge;
    },
    setBridge(nextBridge, { killPrevious = true } = {}) {
      if (killPrevious && activeBridge && activeBridge !== nextBridge) {
        safeKill(activeBridge);
      }
      activeBridge = nextBridge ?? null;
      return activeBridge;
    },
    async sendOp(payload) {
      if (!activeBridge) {
        throw new Error('No active subprocess bridge configured.');
      }
      return activeBridge.sendOp(payload);
    },
    killCurrent() {
      const prev = activeBridge;
      activeBridge = null;
      safeKill(prev);
    },
  };
}

/**
 * Parse a B10 single task (`domain:id`) or single-domain shift (`chain:domain:id1+domain:id2+...`).
 */
export function parseB10TaskSpec(taskKey) {
  const { isChain, subTaskIds } = parseChainTaskId(taskKey);
  const subTasks = subTaskIds.map((sub) => {
    const colonIdx = sub.indexOf(':');
    const domain = colonIdx > 0 ? sub.slice(0, colonIdx).trim() : '';
    const rawId = colonIdx > 0 ? sub.slice(colonIdx + 1).trim() : '';
    if (!domain || !rawId) {
      throw new Error(`B10 task must have <domain>:<id> format (got "${sub}")`);
    }
    return { taskKey: sub, domain, rawId };
  });
  const domains = [...new Set(subTasks.map((t) => t.domain))];
  if (isChain && domains.length > 1) {
    throw new Error(`B10 chain task must use a single domain (got domains: ${domains.join(', ')})`);
  }
  return {
    isChain,
    domain: subTasks[0].domain,
    subTasks,
  };
}

/**
 * Format a live customer ticket prompt for B10 continuous shifts without synthetic log padding.
 */
export function formatB10ChainTicketPrompt({
  ticketIndex,
  totalTickets,
  domain,
  rawId,
  simulatedTime = '',
  initInfo,
}) {
  const scenario = initInfo?.user_scenario ?? {};
  const instructions = scenario?.instructions ?? {};
  const reason = instructions.reason_for_call ?? JSON.stringify(scenario);
  const known = instructions.known_info ?? '';
  const unknownRaw = instructions.unknown_info;
  const unknown = Array.isArray(unknownRaw)
    ? unknownRaw.filter(Boolean).join('; ')
    : String(unknownRaw ?? '').trim();
  const taskNote = instructions.task_instructions ?? '';

  return (
    `[Continuous Customer Service Shift — Ticket ${ticketIndex + 1}/${totalTickets} (${domain}:${rawId})]\n` +
    (simulatedTime ? `Simulated current date/time for this ticket: ${simulatedTime}\n` : '') +
    `A new customer has connected in a fresh clean environment for this ticket:\n` +
    `Reason: ${reason}\n` +
    (known ? `Provided info: ${known}\n` : '') +
    (unknown ? `Additional details customer would provide if asked: ${unknown}\n` : '') +
    (taskNote ? `Task notes: ${taskNote}\n` : '') +
    `\nPlease inspect their records with your tools, strictly obey all official ${domain} domain policy rules briefed at the start of the shift (Turn 1), and complete the requested action or explain any policy refusal.`
  );
}

/**
 * Aggregate B10 continuous-shift accuracy and post-compaction ticket accuracy.
 */
export function computeB10ShiftMetrics(subTaskResults) {
  const rows = Array.isArray(subTaskResults) ? subTaskResults : [];
  const totalCount = rows.length;
  const passedCount = rows.filter((x) => x?.passed === 1).length;
  const accuracyPct = totalCount > 0 ? Math.round((passedCount / totalCount) * 10000) / 100 : 0;
  const postCompactionTickets = rows.filter((x) => Boolean(x?.compactedBeforeTicket));
  const postCompactionTicketCount = postCompactionTickets.length;
  const postCompactionPassedCount = postCompactionTickets.filter((x) => x?.passed === 1).length;
  const postCompactionTicketAcc = postCompactionTicketCount > 0
    ? Math.round((postCompactionPassedCount / postCompactionTicketCount) * 10000) / 100
    : null;
  return {
    totalCount,
    passedCount,
    accuracyPct,
    postCompactionTicketCount,
    postCompactionPassedCount,
    postCompactionTicketAcc,
  };
}
