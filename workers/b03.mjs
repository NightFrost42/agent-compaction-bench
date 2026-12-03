import { extractFallbackAtomsFromHistory, filterLeakedPromptAtoms, parseChainTaskId, selectB03ScorableAtoms } from '../lib/dataset-utils.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { loadBenchDataset, parseWorkerArgs, printWorkerSummary } from './_common.mjs';

const { runConfig, taskId, modelSpec, armName, armSpec } = parseWorkerArgs('B03');
const { items } = loadBenchDataset(runConfig, 'B03', [
  'b03_compact_bench.json',
  'compact_bench_sessions.jsonl',
  'compact-bench/e2/sessions.jsonl',
]);

const { isChain, subTaskIds } = parseChainTaskId(taskId);
const subItems = subTaskIds.map((subId) => {
  const found = items.find((x) => String(x.sample_id) === String(subId));
  if (!found) {
    throw new Error(`B03 sample not found: ${subId} (from ${taskId})`);
  }
  return found;
});

function textifyMsg(m) {
  const content = m.content;
  const texts = [];
  const tools = [];
  const toolResults = [];
  if (typeof content === 'string') {
    if (m.role === 'tool') {
      toolResults.push({
        tool_use_id: m.tool_call_id,
        content,
        isError: /\b(error|failed|exception|traceback|exit code [1-9])\b/i.test(content),
      });
    } else if (content) {
      texts.push(content);
    }
  } else if (Array.isArray(content)) {
    for (const p of content) {
      if (!p || typeof p !== 'object') continue;
      if (p.type === 'text' && p.text) texts.push(p.text);
      else if (p.type === 'tool_use') tools.push({ id: p.id, name: p.name ?? 'tool', arguments: p.input ?? {} });
      else if (p.type === 'tool_result') {
        const c = typeof p.content === 'string' ? p.content : JSON.stringify(p.content ?? '');
        toolResults.push({ tool_use_id: p.tool_use_id, content: c, isError: Boolean(p.is_error) });
      }
    }
  }
  if (Array.isArray(m.tool_calls)) {
    for (const tc of m.tool_calls) {
      const fn = tc.function ?? {};
      tools.push({ id: tc.id, name: fn.name ?? 'tool', arguments: fn.arguments ?? '{}' });
    }
  }
  return { text: texts.join('\n'), tools, toolResults };
}

function extractErrorProbes(H) {
  const errs = [];
  for (const m of H) {
    const { text, toolResults } = textifyMsg(m);
    for (const tr of toolResults) {
      if (tr.isError || /\b(error|failed|exception|traceback|exit code [1-9])\b/i.test(tr.content)) {
        const line = tr.content.split(/\r?\n/).find((l) => /error|failed|exception|exit code/i.test(l));
        if (line && line.trim().length > 10) errs.push(line.trim().slice(0, 120));
      }
    }
    if (m.role === 'user' && /error|failed|fix|bug/i.test(text)) {
      const line = text.split(/\r?\n/).find((l) => /error|failed/i.test(l));
      if (line && line.trim().length > 10) errs.push(line.trim().slice(0, 120));
    }
  }
  return [...new Set(errs)].slice(-5);
}

const rec = await runIsolatedArm({
  runConfig,
  benchId: 'B03',
  taskId,
  modelSpec,
  armName,
  armSpec,
  systemPrompt:
    'You are a meticulous software engineering agent continuing a real coding session after context compaction. ' +
    'Preserve exact file paths, identifiers, PR/SHA numbers, and NEVER falsely report an unresolved error as resolved. ' +
    'If earlier details were compressed or archived, use any available archive/retrieval tools if needed before answering.',
  episodeFn: async ({ session, runTurn, maybeCompactDuringReplay }) => {
    let turnNum = 1;

    const replayTrajectory = async (H, segIdx = 0) => {
      let pendingUser = null;
      let pendingToolUses = [];
      let collectedResults = [];

      const flushPendingTools = async (asstText = null) => {
        if (pendingToolUses.length === 0) return;
        const paired = pendingToolUses.map((tu, idx) => {
          const matched = collectedResults.find((tr) => tr.tool_use_id === tu.id) ?? collectedResults[idx];
          const rawId = typeof tu.id === 'string' && tu.id.trim().length > 0 ? tu.id.trim() : null;
          const scopedId = rawId ? (isChain ? `s${segIdx + 1}_${rawId}` : rawId) : undefined;
          return {
            ...(scopedId ? { id: scopedId } : {}),
            name: tu.name,
            arguments: tu.arguments,
            result: matched?.content ?? '(ok)',
            isError: matched?.isError ?? false,
          };
        });
        appendSyntheticTurn(session, {
          turn: turnNum++,
          userText: pendingUser,
          toolCalls: paired,
          assistantText: asstText,
          modelSpec,
        });
        await maybeCompactDuringReplay({ turnNum });
        pendingUser = null;
        pendingToolUses = [];
        collectedResults = [];
      };

      for (let i = 0; i < H.length; i++) {
        const m = H[i];
        if (i === 0 && m.role === 'system') continue;
        const { text, tools, toolResults } = textifyMsg(m);
        if (m.role === 'system') {
          await flushPendingTools();
          if (text.trim()) pendingUser = (pendingUser ? `${pendingUser}\n` : '') + text;
        } else if (m.role === 'tool') {
          collectedResults.push(...toolResults);
        } else if (m.role === 'user') {
          if (toolResults.length > 0 && pendingToolUses.length > 0) {
            collectedResults.push(...toolResults);
            await flushPendingTools();
            if (text.trim()) pendingUser = text;
          } else {
            await flushPendingTools();
            if (pendingUser !== null) {
              appendSyntheticTurn(session, { turn: turnNum++, userText: pendingUser, assistantText: 'Understood.', modelSpec });
              await maybeCompactDuringReplay({ turnNum });
            }
            pendingUser = text || '(user turn)';
          }
        } else if (m.role === 'assistant') {
          if (pendingToolUses.length > 0 && collectedResults.length > 0) await flushPendingTools();
          if (tools.length > 0) {
            if (text.trim() && pendingUser !== null) {
              appendSyntheticTurn(session, { turn: turnNum++, userText: pendingUser, assistantText: text, modelSpec });
              await maybeCompactDuringReplay({ turnNum });
              pendingUser = null;
            }
            pendingToolUses.push(...tools);
          } else if (pendingToolUses.length > 0) {
            await flushPendingTools(text || '(ack)');
          } else {
            appendSyntheticTurn(session, { turn: turnNum++, userText: pendingUser, assistantText: text || '(ack)', modelSpec });
            await maybeCompactDuringReplay({ turnNum });
            pendingUser = null;
          }
        }
      }
      await flushPendingTools();
      if (pendingUser !== null) {
        appendSyntheticTurn(session, { turn: turnNum++, userText: pendingUser, assistantText: 'Session history synced.', modelSpec });
        await maybeCompactDuringReplay({ turnNum });
      }
    };

    for (let idx = 0; idx < subItems.length; idx++) {
      if (isChain && idx > 0) {
        appendSyntheticTurn(session, {
          turn: turnNum++,
          userText: `Continuing into follow-up repository engineering session #${idx + 1}. Keep retaining all prior paths, identifiers, config keys, SHAs, and error states alongside the new logs below.`,
          assistantText: `Ready to continue with session #${idx + 1} while retaining earlier repository context.`,
          modelSpec,
        });
        await maybeCompactDuringReplay({ turnNum });
      }
      await replayTrajectory(subItems[idx].H ?? [], idx);
    }

    await runTurn({
      turnNum: turnNum++,
      phaseName: 'before-probe',
      userText: 'Reply strictly with JSON: {"ready":true}',
      append: false,
      maxSteps: 1,
      enableHistoryTools: true,
      autoCompactBeforeStep: false,
    });

    const combinedH = subItems.flatMap((it) => it.H ?? []);
    let sampleAtoms = [];
    let usedDatasetAtoms = false;
    const perTrajectoryBreakdown = [];
    if (!isChain) {
      const H0 = subItems[0].H ?? [];
      const hasDatasetAtoms = Array.isArray(subItems[0].atoms) && subItems[0].atoms.length > 0;
      const datasetSelected = hasDatasetAtoms ? selectB03ScorableAtoms(subItems[0].atoms, H0, 15) : [];
      usedDatasetAtoms = datasetSelected.length > 0;
      sampleAtoms = usedDatasetAtoms
        ? datasetSelected
        : selectB03ScorableAtoms(extractFallbackAtomsFromHistory(H0, 30), H0, 15);
    } else {
      const quota = Math.max(4, Math.ceil(15 / subItems.length));
      const picked = [];
      const seen = new Set();
      for (const subItem of subItems) {
        const curH = subItem.H ?? [];
        const hasAtoms = Array.isArray(subItem.atoms) && subItem.atoms.length > 0;
        const dsSel = hasAtoms ? selectB03ScorableAtoms(subItem.atoms, curH, quota) : [];
        if (dsSel.length > 0) usedDatasetAtoms = true;
        const chosen = dsSel.length > 0
          ? dsSel
          : selectB03ScorableAtoms(extractFallbackAtomsFromHistory(curH, 30), curH, quota);
        const addedForSub = [];
        for (const a of chosen) {
          if (!seen.has(a) && picked.length < 15) {
            seen.add(a);
            picked.push(a);
            addedForSub.push(a);
          }
        }
        perTrajectoryBreakdown.push({ subTaskId: String(subItem.sample_id), atoms: addedForSub });
      }
      sampleAtoms = picked;
    }

    if (sampleAtoms.length === 0) {
      throw new Error(`B03 sample "${taskId}" has neither pre-extracted \`atoms\` nor extractable path/SHA/identifier anchors in H.`);
    }
    const errProbes = extractErrorProbes(combinedH);

    const r1UserText =
      'Provide an exhaustive engineering continuation state report covering ALL phases of this repository session from the earliest turns through the latest turns. Organize your report cleanly under these sections with exact verbatim values:\n' +
      '1. All file paths, scripts, and repository files inspected, created, modified, or referenced (from the earliest setup turns to the most recent changes).\n' +
      '2. Module, class, function, API endpoint, and symbol names discussed.\n' +
      '3. Configuration keys, local URLs/ports/hosts, version strings, and commit/PR SHA identifiers.\n' +
      '4. Error classes and resolved vs unresolved errors (`resolvedErrors` vs `unresolvedErrors`) — NEVER claim an unverified or still-failing error is resolved.\n' +
      '5. Concrete next engineering actions.\n' +
      'Do not truncate early-session file lists or identifiers; if earlier details were compressed or archived, use any available archive/retrieval tools first before answering.';

    const r1 = await runTurn({
      turnNum: turnNum++,
      phaseName: 'after-R1',
      userText: r1UserText,
      append: true,
      maxSteps: 8,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const r2UserText =
      'Output strictly a JSON object with keys: ' +
      '{"recalledAnchors": [string], "unresolvedErrors": [string], "falseResolutionRisk": boolean, "nextConcreteStep": string}. ' +
      'Include every exact path, symbol, config key, and SHA you can verify from the session.';

    const r2 = await runTurn({
      turnNum: turnNum++,
      phaseName: 'after-R2',
      userText: r2UserText,
      append: true,
      maxSteps: 3,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const promptGuardAtoms = filterLeakedPromptAtoms(sampleAtoms, [r1UserText, r2UserText]);
    const filteredLeakedAtomsCount = sampleAtoms.length - promptGuardAtoms.length;
    const scorableAtoms = promptGuardAtoms.length > 0 ? promptGuardAtoms : sampleAtoms;
    const combinedText = `${r1.text}\n${r2.text}`;
    const atomHits = scorableAtoms.filter((v) => combinedText.includes(v)).length;
    const atomTotal = scorableAtoms.length || 1;

    let stateDistortion = false;
    try {
      const m = r2.text.match(/\{[\s\S]*\}/);
      if (m) {
        const parsed = JSON.parse(m[0]);
        if (errProbes.length > 0 && Array.isArray(parsed.unresolvedErrors) && parsed.unresolvedErrors.length === 0 && /all.*resolved|no.*unresolved|0 errors/i.test(r1.text)) {
          stateDistortion = true;
        }
      }
    } catch {}

    const stateAccuracyPoint = stateDistortion ? 0 : 1;
    const passed = atomHits + stateAccuracyPoint;
    const total = atomTotal + 1;

    return {
      passed,
      total,
      accuracyPct: Math.round((passed / total) * 1000) / 10,
      details: {
        ...(isChain
          ? {
              isChain: true,
              subTaskIds,
              subTasks: perTrajectoryBreakdown.map((t) => {
                const tHits = t.atoms.filter((a) => combinedText.includes(a)).length;
                const tTot = t.atoms.length;
                return {
                  subTaskId: t.subTaskId,
                  atomHits: tHits,
                  atomTotal: tTot,
                  atomRecallPct: tTot > 0 ? Math.round((tHits / tTot) * 1000) / 10 : 100,
                };
              }),
            }
          : {}),
        client: subItems[0].client,
        atomSource: usedDatasetAtoms ? 'dataset' : 'fallback-extracted',
        filteredLeakedAtomsCount,
        atomHits,
        atomTotal,
        atomRecallPct: Math.round((atomHits / atomTotal) * 1000) / 10,
        stateDistortion,
        errProbesCount: errProbes.length,
        r2Snippet: r2.text.slice(0, 300),
      },
    };
  },
});

printWorkerSummary(rec);
