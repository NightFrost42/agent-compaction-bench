import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { buildPricingSpec } from '../lib/config.mjs';
import { createOpenAiWire } from '../lib/openai-wire.mjs';
import {
  budgetSnapshot, reserveAttempt, settleAttempt, materializeBilling, recordBillingEvent, readBillingEvents,
} from '../lib/billing.mjs';

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-holds-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const budget = { totalUsd: 1, hardUsd: 1 };
const id = { jobAttemptId: 'job', requestId: 'request', attempt: 1, arm: 'a', benchId: 'B01', taskId: 't', modelId: 'm' };
const send = wire => wire.dispatch({ body: JSON.stringify({ model: 'm', messages: [], max_tokens: 500 }) });
function mock(t, dir, fetchImpl, retries = []) {
  const pricing = buildPricingSpec({ inputPer1M: 100, cachedPer1M: 10, cacheWritePer1M: 200, outputPer1M: 1200 });
  const wire = createOpenAiWire({
    ...id, runDir: dir, budget, armName: 'a', gatewayRetryDelaysMs: retries, fetchImpl,
    modelSpec: { baseUrl: 'http://127.0.0.1:1/v1', id: 'm', model: 'm', pricing },
  });
  t.after(() => wire.close());
  return wire;
}
const response = (status, usage) => new Response(JSON.stringify({ usage }), {
  status, headers: { 'content-type': 'application/json' },
});
const zero = { prompt_tokens: 0, completion_tokens: 0 };

test('process contention cannot oversubscribe, stale PID recovery keeps unknown spend separate', async t => {
  const dir = workspace(t);
  const moduleUrl = new URL('../lib/billing.mjs', import.meta.url).href;
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => promisify(execFile)(
    process.execPath, ['--input-type=module', '-e',
      'import {reserveAttempt} from ' + JSON.stringify(moduleUrl) + ';\n' +
      'const result = reserveAttempt(' + JSON.stringify(dir) + ', {totalUsd:1}, ' +
      JSON.stringify({ ...id, requestId: 'request-' + i }) + ', 0.6); console.log(result);'],
    { windowsHide: true }).catch(error => {
      assert.match(error.stderr, /BUDGET_HARD_STOP/);
      return { stdout: 'stopped' };
    })));
  assert.equal(results.filter(r => r.stdout.trim() === '0.6').length, 1);
  const view = budgetSnapshot(dir);
  assert.equal(view.inFlight, 0);
  assert.equal(view.uncertainUsd, 0.6);
  const { totals } = materializeBilling(dir, { budget });
  assert.equal(totals.globalUsd, null);
  assert.equal(totals.recoveredReservations, 1);
  assert.equal(totals.totalRequests, 1);
  assert.throws(() => reserveAttempt(dir, budget, id, 0.5), /HARD_STOP/);
  assert.equal(reserveAttempt(dir, budget, id, 0.4), 0.4);
  assert.equal(settleAttempt(dir, { ...id, usd: 0 }), true);
  assert.equal(settleAttempt(dir, { ...id, usd: 0 }), false);
  assert.equal(readBillingEvents(dir).length, 2);
});

test('a settled key wins over stale holds, corrupted state fails closed', t => {
  const dir = workspace(t);
  reserveAttempt(dir, budget, id, 0.7);
  assert.throws(() => reserveAttempt(dir, budget, id, 0.1), /already dispatched/);
  assert.equal(reserveAttempt(dir, budget, { ...id, attempt: 2 }, 0.6), null);
  recordBillingEvent(dir, { ...id, usd: 0.15, reservedUsd: 0.7 });
  assert.deepEqual(budgetSnapshot(dir), { globalUsd: 0.15, uncertainUsd: 0, unbounded: 0, inFlight: 0, reservedUsd: 0 });
  fs.writeFileSync(path.join(dir, 'budget-inflight.json'), 'damaged');
  assert.throws(() => reserveAttempt(dir, budget, { ...id, attempt: 2 }, 0.1), /HARD_STOP/);
});

test('a second process can use released capacity only after actual settlement', async t => {
  const dir = workspace(t);
  const code = [
    'import { reserveAttempt, settleAttempt } from ' + JSON.stringify(new URL('../lib/billing.mjs', import.meta.url).href) + ';',
    'const dir = ' + JSON.stringify(dir) + ', id = ' + JSON.stringify(id) + ';',
    'const hold = reserveAttempt(dir, { totalUsd: 1 }, id, 0.8);',
    'process.once("message", () => { settleAttempt(dir, { ...id, usd: 0.1 }); process.disconnect(); });',
    'process.send(hold);',
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', code],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => { if (child.exitCode == null) child.kill(); });
  const signal = AbortSignal.timeout(15000);
  const exit = once(child, 'exit', { signal });
  const [held] = await once(child, 'message', { signal });
  assert.equal(held, 0.8);
  assert.equal(budgetSnapshot(dir).reservedUsd, 0.8);
  const next = { ...id, requestId: 'next' };
  assert.equal(reserveAttempt(dir, budget, next, 0.8), null);
  child.send('settle');
  assert.equal((await exit)[0], 0);
  assert.equal(reserveAttempt(dir, budget, next, 0.8), 0.8);
  settleAttempt(dir, { ...next, usd: 0.85 });
  const totals = materializeBilling(dir, { budget }).totals;
  assert.equal(totals.globalUsd, 0.95);
  assert.equal(totals.uncertainUsd, 0);
  assert.equal(totals.underestimatedRequests, 1);
  assert.equal(totals.recoveredReservations, 0);
});

test('same-process parallel dispatch waits for release and charges only reported spend', async t => {
  const dir = workspace(t);
  let active = 0, max = 0;
  const wire = mock(t, dir, async () => {
    max = Math.max(max, ++active);
    await new Promise(resolve => setTimeout(resolve, 20));
    active--;
    return response(200, { prompt_tokens: 10, completion_tokens: 1 });
  });
  const both = await Promise.all([send(wire), send(wire)]);
  assert.equal(max, 1);
  assert.deepEqual(both.map(r => r.status), [200, 200]);
  assert.equal(budgetSnapshot(dir).globalUsd, 0.0044);
  assert.equal(budgetSnapshot(dir).inFlight, 0);
  assert.equal(readBillingEvents(dir).length, 2);
});

test('each physical retry is admitted separately, explicit zero releases and missing usage holds capacity', async t => {
  const dir = workspace(t);
  let calls = 0;
  const wire = mock(t, dir, async () => ++calls === 1 ? response(503, zero) : response(200), [0]);
  await send(wire);
  assert.equal(calls, 2);
  const rows = readBillingEvents(dir);
  assert.deepEqual(rows.map(e => [e.attempt, e.usd]), [[1, 0], [2, null]]);
  assert.equal(budgetSnapshot(dir).uncertainUsd, rows[1].reservedUsd);
  assert.equal((await send(wire)).status, 429);
  assert.equal(calls, 2);
  assert.equal(readBillingEvents(dir).length, 2);
});

test('transport failure releases the live hold and prevents a retry beyond the remaining budget', async t => {
  const dir = workspace(t);
  let calls = 0;
  const wire = mock(t, dir, async () => { calls++; throw new Error('offline'); }, [0]);
  assert.equal((await send(wire)).status, 429);
  assert.equal(calls, 1);
  assert.equal(budgetSnapshot(dir).inFlight, 0);
  assert.equal(readBillingEvents(dir)[0].retried, true);
  assert.ok(budgetSnapshot(dir).uncertainUsd >= 0.6);
});
