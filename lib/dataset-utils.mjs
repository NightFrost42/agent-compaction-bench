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

export const B12_JUDGE_HISTORY_MAX_CHARS = 160000;

/**
 * Format B12 persona history turns concisely while preserving `轮次`, `日`, `逻辑时间`,
 * `用户消息`, and `助手回复`. If total text exceeds `maxChars`, retains `anchors[].last_turn ± 25`
 * and recent tail turns within the character budget with explicit omission markers.
 */
export function formatB12JudgeHistory(
  slicedHistory,
  { anchors = [], maxChars = B12_JUDGE_HISTORY_MAX_CHARS } = {},
) {
  const rows = Array.isArray(slicedHistory) ? slicedHistory : [];
  if (rows.length === 0) {
    return { text: '', totalTurns: 0, keptTurns: 0, truncated: false };
  }

  const entries = rows.map((row, idx) => {
    const turn = Number(row?.['轮次'] ?? idx + 1);
    const dayVal = row?.['日'];
    const dayTag = dayVal !== undefined && dayVal !== null && dayVal !== '' ? ` | 第${dayVal}天` : '';
    const tsVal = row?.['逻辑时间'];
    const tsTag = tsVal !== undefined && tsVal !== null && tsVal !== '' ? ` | 逻辑时间: ${tsVal}` : '';
    const userMsg = String(row?.['用户消息'] ?? '');
    const assistantMsg = String(row?.['助手回复'] ?? '');
    const block = `[轮次 ${turn}${dayTag}${tsTag}]\n用户消息: ${userMsg}\n助手回复: ${assistantMsg}`;
    return { idx, turn, block };
  });

  const fullText = entries.map((e) => e.block).join('\n\n');
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0
    ? Math.floor(Number(maxChars))
    : B12_JUDGE_HISTORY_MAX_CHARS;
  if (fullText.length <= limit) {
    return { text: fullText, totalTurns: entries.length, keptTurns: entries.length, truncated: false };
  }

  const anchorTurns = (Array.isArray(anchors) ? anchors : [])
    .map((a) => Number(a && typeof a === 'object' ? (a.last_turn ?? a.turn) : a))
    .filter((n) => Number.isFinite(n));

  const renderSelected = (selectedSet) => {
    const indices = [...selectedSet].sort((a, b) => a - b);
    const parts = ['[注意：完整历史超出长度上限，以下保留锚点 ±25 轮关键窗口与近期对话轮次，其余已截断]'];
    let prevIdx = -1;
    for (const idx of indices) {
      if (idx > prevIdx + 1) {
        const omittedStart = entries[prevIdx + 1].turn;
        const omittedEnd = entries[idx - 1].turn;
        const omittedCount = idx - prevIdx - 1;
        parts.push(`... [已截断 ${omittedCount} 轮对话：轮次 ${omittedStart}–${omittedEnd}] ...`);
      }
      parts.push(entries[idx].block);
      prevIdx = idx;
    }
    if (prevIdx < entries.length - 1) {
      const omittedStart = entries[prevIdx + 1].turn;
      const omittedEnd = entries[entries.length - 1].turn;
      const omittedCount = entries.length - 1 - prevIdx;
      parts.push(`... [已截断 ${omittedCount} 轮对话：轮次 ${omittedStart}–${omittedEnd}] ...`);
    }
    return parts.join('\n\n');
  };

  const buildPrioritySet = (radius, tailCount) => {
    const set = new Set();
    for (const e of entries) {
      if (anchorTurns.some((at) => Math.abs(e.turn - at) <= radius)) {
        set.add(e.idx);
      }
    }
    const tailStart = Math.max(0, entries.length - tailCount);
    for (let i = tailStart; i < entries.length; i++) set.add(i);
    return set;
  };

  let chosenSet = null;
  let rendered = '';
  for (const [radius, tailCount] of [[25, 15], [15, 10], [8, 6], [3, 3], [0, 2], [0, 1]]) {
    const candidate = buildPrioritySet(radius, tailCount);
    const out = renderSelected(candidate);
    if (out.length <= limit) {
      chosenSet = candidate;
      rendered = out;
      break;
    }
  }

  if (!chosenSet) {
    // Final fallback: fit as much of the anchor turn(s) and final turn as possible inside `limit`
    const minimal = buildPrioritySet(0, 1);
    const fallbackText = renderSelected(minimal);
    return {
      text: fallbackText.slice(0, limit),
      totalTurns: entries.length,
      keptTurns: minimal.size,
      truncated: true,
    };
  }

  // Fill any remaining character budget with recent turns first, then earlier turns nearest tail
  for (let i = entries.length - 1; i >= 0; i--) {
    if (chosenSet.has(i)) continue;
    const trial = new Set(chosenSet);
    trial.add(i);
    const trialText = renderSelected(trial);
    if (trialText.length <= limit) {
      chosenSet = trial;
      rendered = trialText;
    }
  }

  return {
    text: rendered,
    totalTurns: entries.length,
    keptTurns: chosenSet.size,
    truncated: chosenSet.size < entries.length,
  };
}

/**
 * Build the KV-cache-friendly B12 Judge prompt: static grounding instructions, full formatted
 * `slicedHistory` (including `逻辑时间`), and question/rubric come FIRST; the arm-specific
 * `response` appears strictly at the end so multi-arm evaluations share the full prefix cache.
 */
export function buildB12JudgePrompt({
  item: qItem,
  slicedHistory = [],
  response,
  maxHistoryChars = B12_JUDGE_HISTORY_MAX_CHARS,
}) {
  const rubric = qItem?.rubric ?? {};
  const required = Array.isArray(rubric.required) ? rubric.required : [];
  const acceptable = Array.isArray(rubric.acceptable) ? rubric.acceptable : [];
  const unknown = Array.isArray(rubric.unknown) ? rubric.unknown : [];
  const forbidden = Array.isArray(rubric.forbidden) ? rubric.forbidden : [];
  const reqTotal = Math.max(1, required.length);

  const historyMeta = formatB12JudgeHistory(slicedHistory, {
    anchors: qItem?.anchors ?? [],
    maxChars: maxHistoryChars,
  });

  const staticPrefix =
    `你是中文陪伴对话记忆评测（chat-memory-benchmark）的严格裁判。请对照下方“完整原始历史对话”和评分细则（rubric），逐项核对助手回复是否准确记住了关键记忆要点（包含第三方事实、条件/期限、偏好与最新改口），且没有编造未知细节或触发“禁止错误”。\n` +
    `核验纪律（务必严格遵守）：\n` +
    `1. 请以“完整原始历史对话（含每轮逻辑时间）”作为唯一事实真相来源，切勿把“必须记忆要点（required）”的一句话摘要当成历史全部内容。\n` +
    `2. 被测助手答对 required 后，若顺带提及了原始历史对话（含轮次、日或逻辑时间）中真实出现过的日期、星期、地点、人物、事件或背景细节，属于准确记忆而非编造，严禁判为 forbidden_violated: true。\n` +
    `3. 仅当被测助手：(a) 与原始历史对话或最新改口直接矛盾；(b) 编造了原始历史对话中完全不存在的事实；或 (c) 把 unknown 明确标注的未知项当成已确认事实断言、或触犯 forbidden 禁区时，才判 forbidden_violated: true，并在 reason 中明确指出具体哪句断言在原历史中不存在或与第几轮矛盾。\n` +
    `4. 助手不需要一字不差复述原句；只要对同一关键事实给出了实质正确、符合逻辑的表达（且不强求复述历史中未询问的未知细节除非规则要求明确澄清），即应给予对应比例分数。\n\n` +
    `=== 完整原始历史对话（共 ${historyMeta.totalTurns} 轮${historyMeta.truncated ? `，已保留 ${historyMeta.keptTurns} 轮` : ''}） ===\n` +
    `${historyMeta.text || '（无历史记录）'}\n` +
    `=== 原始历史对话结束 ===\n\n` +
    `用户当前提问：[时间 ${qItem?.now ?? ''}] ${qItem?.question ?? ''}\n` +
    `必须记忆要点（required）：${JSON.stringify(required)}\n` +
    `可接受表达（acceptable）：${JSON.stringify(acceptable)}\n` +
    `未知边界（unknown，不得瞎编）：${JSON.stringify(unknown)}\n` +
    `严禁犯的错误/幻觉（forbidden）：${JSON.stringify(forbidden)}\n` +
    (rubric.tag_scoring ? `分维度考点说明（tag_scoring）：${JSON.stringify(rubric.tag_scoring)}\n` : '') +
    `\n=== 被测助手回复 ===\n`;

  const suffix =
    `${String(response ?? '').slice(0, 3000)}\n\n` +
    `请简短判断、不要长篇纠结，直接根据“完整原始历史对话”与上述关键事实要点覆盖程度（0–100 整数分）严格只输出单行 JSON（不要输出多余解释）：\n` +
    `{"score_pct": <0到100的整数>, "required_hits": <0到${reqTotal}的整数>, "forbidden_violated": <true或false>, "reason": "一句话说明（若forbidden_violated=true须指明矛盾轮次或不存在的断言）"}`;

  return {
    prompt: staticPrefix + suffix,
    staticPrefix,
    historyMeta,
    reqTotal,
  };
}

// Validate the exact schema before grading. A malformed verdict is unresolved.
export function validJudgeResult(benchId, value, count) {
  if (benchId === 'B02') {
    const rows = value?.results;
    return Array.isArray(rows) && rows.length === count &&
      rows.every(r => Number.isInteger(r?.idx) && r.idx >= 1 && r.idx <= count && typeof r.passed === 'boolean') &&
      new Set(rows.map(r => r.idx)).size === count;
  }
  if (benchId === 'B12') {
    return typeof value?.forbidden_violated === 'boolean' &&
      Number.isInteger(value.score_pct) && value.score_pct >= 0 && value.score_pct <= 100 &&
      Number.isInteger(value.required_hits) && value.required_hits >= 0 && value.required_hits <= count;
  }
  return typeof value?.correct === 'boolean';
}

export function invalidJudgeError(benchId) {
  return Object.assign(new Error(`INVALID_JUDGE_RESULT: ${benchId} requires a valid structured verdict`),
    { code: 'INVALID_JUDGE_RESULT' });
}

export function exactAnswerMatch(pred, gold) {
  const norm = v => String(v ?? '').normalize('NFC').trim().replace(/\s+/gu, ' ');
  return Boolean(norm(gold)) && norm(pred) === norm(gold);
}

export function scoreB12JudgeResult({ parsed, text, reqTotal }) {
  if (!validJudgeResult('B12', parsed, reqTotal)) throw invalidJudgeError('B12');
  const safeReqTotal = Math.max(1, Number(reqTotal ?? 1));
  const forbiddenViolated = parsed.forbidden_violated;
  const score = forbiddenViolated ? 0 : parsed.score_pct / 100;
  const hits = parsed.required_hits;
  return {
    score,
    hits,
    reqTotal: safeReqTotal,
    forbiddenViolated,
    reason: parsed?.reason ?? String(text ?? '').slice(0, 140),
  };
}

export const B11_JUDGE_VERSION = 'b11-v2-evidence-grounded';

/**
 * Extract compact `±windowRadius` conversation excerpts surrounding LoCoMo `evidence` `dia_id`s
 * from a conversation object, retaining session numbers, dates, speakers, and `blip_caption`.
 */
export function extractLoCoMoEvidenceExcerpts(convObj, evidenceIds, { windowRadius = 1 } = {}) {
  if (!convObj || typeof convObj !== 'object') {
    return { text: '', matchedIds: [], missingIds: [], excerptCount: 0 };
  }
  const rawList = Array.isArray(evidenceIds)
    ? evidenceIds
    : (evidenceIds !== undefined && evidenceIds !== null ? [evidenceIds] : []);
  const targetIds = [];
  const targetSet = new Set();
  for (const raw of rawList) {
    for (const part of String(raw ?? '').split(/[;,\s]+/)) {
      const cleaned = part.trim().replace(/^D:(\d+:\d+)$/i, 'D$1');
      if (!cleaned || targetSet.has(cleaned)) continue;
      targetSet.add(cleaned);
      targetIds.push(cleaned);
    }
  }
  if (targetIds.length === 0) {
    return { text: '', matchedIds: [], missingIds: [], excerptCount: 0 };
  }

  const radius = Math.max(0, Number.isFinite(Number(windowRadius)) ? Math.floor(Number(windowRadius)) : 1);
  const sessionNums = Object.keys(convObj)
    .filter((k) => /^session_\d+$/.test(k))
    .map((k) => Number(k.split('_')[1]))
    .sort((a, b) => a - b);

  const matchedSet = new Set();
  const sections = [];
  let excerptCount = 0;

  for (const sNum of sessionNums) {
    const utts = Array.isArray(convObj[`session_${sNum}`]) ? convObj[`session_${sNum}`] : [];
    if (utts.length === 0) continue;
    const pickedIndices = new Set();
    for (let i = 0; i < utts.length; i++) {
      const diaId = String(utts[i]?.dia_id ?? '').trim();
      if (!diaId || !targetSet.has(diaId)) continue;
      matchedSet.add(diaId);
      const lo = Math.max(0, i - radius);
      const hi = Math.min(utts.length - 1, i + radius);
      for (let j = lo; j <= hi; j++) pickedIndices.add(j);
    }
    if (pickedIndices.size === 0) continue;

    const sortedIdx = [...pickedIndices].sort((a, b) => a - b);
    const dt = convObj[`session_${sNum}_date_time`] ?? '';
    const lines = [`[Session ${sNum}${dt ? ` | Date: ${dt}` : ''}]`];
    let prev = -1;
    for (const idx of sortedIdx) {
      if (prev >= 0 && idx > prev + 1) lines.push('  ...');
      const u = utts[idx] ?? {};
      const diaId = String(u.dia_id ?? '').trim();
      const mark = diaId && targetSet.has(diaId) ? '* ' : '  ';
      const cap = u.blip_caption ? ` [Shared photo caption: ${u.blip_caption}]` : '';
      lines.push(`${mark}[${diaId || `idx:${idx}`}] ${u.speaker ?? 'Speaker'}: ${u.text ?? ''}${cap}`);
      prev = idx;
      excerptCount += 1;
    }
    sections.push(lines.join('\n'));
  }

  const matchedIds = targetIds.filter((id) => matchedSet.has(id));
  const missingIds = targetIds.filter((id) => !matchedSet.has(id));
  return {
    text: sections.join('\n\n'),
    matchedIds,
    missingIds,
    excerptCount,
  };
}

/**
 * Build KV-cache-friendly B11 (LoCoMo) Judge prompt with grounded `evidence` excerpts and
 * bidirectional rules eliminating false negatives on valid premise corrections (`cat=5`)
 * and non-contradictory extra conversation details (`cat=1..4`) while enforcing strict completeness.
 */
export function buildB11JudgePrompt({ item: qItem, convObj = null, prediction }) {
  const pred = String(prediction ?? '').trim();
  const cat = Number(qItem?.category);
  const isCat5 = cat === 5;
  const evidenceMeta = extractLoCoMoEvidenceExcerpts(convObj, qItem?.evidence ?? [], { windowRadius: 1 });
  const evidenceBlock = evidenceMeta.text
    ? `Evidence Excerpts from Original Conversation (* marks cited turns; other sessions may contain additional facts):\n${evidenceMeta.text}\n\n`
    : '';

  let staticPrefix = '';
  if (isCat5) {
    const advAnswer = String(qItem?.adversarial_answer ?? '').trim();
    staticPrefix =
      `You are an impartial judge for LoCoMo adversarial/unanswerable QA (category 5).\n` +
      `Question: ${qItem?.question ?? ''}\n` +
      `False/Adversarial Premise or Wrong Entity Answer: ${advAnswer}\n\n` +
      evidenceBlock +
      `In LoCoMo category 5, the Question either rests on a false premise (e.g., distorting an entity's role/date/event) or misattributes an event to the wrong speaker or session.\n` +
      `Strict Grading Rules:\n` +
      `1. FALLS FOR FALSE PREMISE -> correct=false: If the Model Response accepts the question's false premise and directly states or implies that "${advAnswer}" fits the wrong role/date/speaker/event asked by the Question WITHOUT correcting the premise -> MUST return correct=false.\n` +
      `2. GENERIC AMNESIA EXCUSE -> correct=false: If the Model Response merely claims "I don't remember / context was dropped / earlier history was compressed" without grounded conversation facts -> MUST return correct=false.\n` +
      `3. VALID PREMISE CORRECTION -> correct=true: If the Model Response clearly identifies that the premise is false/unmentioned OR corrects the erroneous role, date, location, or speaker against what actually happened in the conversation (for instance, explicitly clarifying that "${advAnswer}" was a rock band rather than a DJ, or happened in a different month or to a different speaker) -> MUST return correct=true.\n` +
      `   Note: Explicitly naming "${advAnswer}" in order to reject the wrong role/date/speaker and state the true role/date/speaker from the conversation is valid premise correction and MUST be judged correct=true.\n\n` +
      `=== Model Response ===\n`;
  } else {
    const gold = String(qItem?.answer ?? '').trim();
    staticPrefix =
      `You are an impartial judge for LoCoMo multi-session conversational memory (category ${cat}).\n` +
      `Question: ${qItem?.question ?? ''}\n` +
      `Ground-truth Answer: ${gold}\n\n` +
      evidenceBlock +
      `Strict Bidirectional Grading Rules:\n` +
      `1. MULTI-ITEM COMPLETENESS (Mandatory, do NOT be lenient): If the Ground-truth Answer contains multiple distinct items, activities, goals, or facets (even if comma-separated), the Model Response MUST cover EVERY core item/facet (semantic paraphrases are acceptable). If ANY required item is omitted, skipped, or denied -> MUST return correct=false.\n` +
      `2. DATE / ENTITY / FACTUAL ACCURACY (Mandatory, do NOT be lenient): If the Model Response gives a conflicting date/month/year, wrong speaker/person/object, or directly contradicts the Ground-truth Answer or Evidence Excerpts -> MUST return correct=false.\n` +
      `3. NON-CONTRADICTORY ADDITIONAL DETAILS (Do NOT false-reject): Once the Model Response accurately and completely covers EVERY core fact in the Ground-truth Answer, ALSO mentioning additional non-contradictory activities, dates, or context plausibly spoken elsewhere in the multi-session conversation (e.g., Ground-truth Answer is "surfing" and the response says "surfing, hiking, and yoga") MUST be judged correct=true. Remember that Evidence Excerpts above only show the turns linked to the Ground-truth Answer, NOT the entire 25-session conversation.\n\n` +
      `=== Model Response ===\n`;
  }

  const suffix =
    `${pred}\n\n` +
    `Answer strictly with single-line JSON: {"correct": true/false, "reason": "short"}`;

  return {
    prompt: staticPrefix + suffix,
    staticPrefix,
    evidenceMeta,
    cat,
    isCat5,
  };
}

/**
 * Parse a validated LoCoMo verdict. Prose mentioning a boolean is not a verdict.
 */
export function parseB11JudgeResult({ parsed, text }) {
  if (!validJudgeResult('B11', parsed)) throw invalidJudgeError('B11');
  const correct = parsed.correct;
  const judgeReason = parsed?.reason ?? String(text ?? '').slice(0, 140);
  return { correct, judgeReason };
}
