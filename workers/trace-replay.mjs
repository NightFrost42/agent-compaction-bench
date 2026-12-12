import net from 'node:net';
import dgram from 'node:dgram';
import dns from 'node:dns';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { randomUUID, createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createCompactionAdapter } from '../adapters/index.mjs';
import { computeAlignedBudget,assertThresholdAlignment,estimateFullMessageTokens } from '../adapters/base.mjs';
import { createDshSession } from '../lib/dsh-session-compat.mjs';
import { createStandaloneHost, loadHostModules } from '../lib/openai-wire.mjs';
import { inspectSurface,compareSurface,observeResources } from '../lib/long-session.mjs';

// Prevent accidental provider traffic from trusted adapters. This is not a
// security sandbox for arbitrary plugin code. Keep transport and logs private.
const denied = () => { throw new Error('OFFLINE_ONLY'); };
globalThis.fetch = denied;
net.Socket.prototype.connect = denied;
net.Server.prototype.listen = denied;
dgram.createSocket = denied;
for (const lib of [dns,dns.promises]) for (const k of Object.keys(lib)) if (/^(lookup|resolve|reverse)/.test(k)) lib[k] = denied;
for (const key of ['spawn','exec','execFile','fork','spawnSync','execSync','execFileSync']) childProcess[key] = denied;
syncBuiltinESMExports();

function append(session,m) {
  const message = {...m,id:randomUUID()};
  if (m.role === 'toolResult') message.toolCallId = m.source.callId;
  session.append(m.role === 'toolResult' ? 'tool/result' : m.role+'/message',
    m.role === 'user' ? message : {message},{surfaceOp:'append'});
}

async function replay({spec,trace,plan,scratch,idleMs,hostModules}) {
  const host = hostModules ? await loadHostModules(hostModules) : createStandaloneHost();
  const resources = observeResources(scratch);
  const modelSpec = {model:'offline-fixed',id:'offline',contextWindow:plan.window,maxTokens:plan.reserve};
  const session = createDshSession(host,'trace');
  session.append('request/header',{header:{config:{...modelSpec,provider:'bench'}},reason:'initial'});
  const messages = () => session.surface.nodes.map(n => session.deriveEventMessage(session.eventAt(n))).filter(Boolean);
  const agent = () => ({session,options:{provider:'bench',model:modelSpec.model},runMaintenance:fn => fn(new AbortController().signal)});
  const requests = [], seen = new Set();
  let exhausted = false;
  const llmCtxObj = {
    resolveModelInfo:async () => ({defaultMaxTokens:plan.reserve,context:{contextWindow:plan.window}}),
    async *stream(req) {
      const input = req.messages ?? [];
      const hash = createHash('sha256').update(JSON.stringify([input.map(m => [m.role,m.content,m.toolCallId ?? m.source?.callId]),
        req.maxTokens,req.temperature,req.reasoningEffort,req.tools])).digest('hex');
      const response = trace.responses?.[requests.length];
      if (response === undefined) { exhausted = true; throw new Error('FIXED_RESPONSE_EXHAUSTED'); }
      requests.push({messages:input.length,estimatedTokens:input.reduce((s,m) => s+estimateFullMessageTokens(m),0),
        maxTokens:Number.isSafeInteger(req.maxTokens) ? req.maxTokens : null,repeat:seen.has(hash)});
      seen.add(hash);
      yield {type:'text-delta',index:0,text:response};
      yield {type:'finish',reason:{kind:'stop'}};
    },
  };
  const ctx = {session,host,agentObj:agent,runId:'offline',scratchDir:scratch,
    modelSpec,llmCtxObj,surfaceMessages:messages,activeToolDefs:() => [],diagnostics:[],redact:() => '',
    effectiveWindow:plan.window,maxTokens:plan.reserve,thresholdRatio:plan.thresholdRatio,retainRatio:plan.retainRatio};
  const budget = computeAlignedBudget({...ctx,contextWindow:plan.window});
  let adapter, mounted;
  async function mount() {
    adapter = createCompactionAdapter(spec);
    if (adapter.requiresDshHost && host.isStandalone) throw new Error('UNSUPPORTED_TRACE_ADAPTER');
    mounted = await adapter.mount(ctx);
    if (mounted.wireInterceptMode) throw new Error('UNSUPPORTED_TRACE_ADAPTER');
    if (adapter.type !== 'uncompressed') {
      try {
        assertThresholdAlignment({armId:spec.id,...budget,actualThresholdTokens:mounted.thresholdTokens,
          actualRetainTokens:mounted.retainTokens});
      } catch { throw new Error('TRACE_BUDGET_MISMATCH'); }
    }
  }
  const checks = [];
  let generation = 0, previousCompaction = false, idle = null;
  try {
    resources.startMount();
    await mount();
    resources.mounted();
    for (const [index,event] of trace.events.entries()) {
      let remountMs = null;
      if (event.reopen) {
        const start = performance.now();
        await adapter.dispose();
        await mount();
        remountMs = Math.round((performance.now()-start)*100)/100;
      }
      for (const m of event.messages) append(session,m);
      const trigger = event.trigger ?? 'pressure';
      const before = inspectSurface(messages());
      const beforeTokens = mounted.meterFn.measure(session).totalTokens;
      const start = resources.sample(), offset = requests.length;
      let outcome;
      if (trigger !== 'skip') {
        await adapter.beforeStep(ctx);
        outcome = await adapter.compactIfNeeded(ctx,trigger,AbortSignal.timeout(30000));
        await adapter.afterStep(ctx);
      }
      const local = resources.diff(start,resources.sample());
      const afterTokens = mounted.meterFn.measure(session).totalTokens;
      const selection = compareSurface(before,inspectSurface(messages()));
      const compacted = trigger !== 'skip' && (Boolean(outcome?.compacted) || afterTokens < beforeTokens);
      if (compacted) generation++;
      checks.push({event:index+1,trigger,beforeTokens,afterTokens,compacted,generation,
        repeatedWithoutInput:compacted && previousCompaction && !event.messages.length,
        overBudget:afterTokens > plan.window-plan.reserve,selection,local,remountMs,
        requestOffset:offset,requestCount:requests.length-offset});
      previousCompaction = compacted || (previousCompaction && !event.messages.length);
    }
    if (idleMs) {
      const start = resources.sample(), count = requests.length;
      await new Promise(resolve => setTimeout(resolve,idleMs));
      idle = {...resources.diff(start,resources.sample()),rssBytes:process.memoryUsage.rss(),requests:requests.length-count};
    }
  } finally {
    await adapter?.dispose();
    if (exhausted) throw new Error('FIXED_RESPONSE_EXHAUSTED');
  }
  return {arm:spec.id,generations:generation,requests,checks,idle,resources:resources.result()};
}

process.once('message',async input => {
  let result;
  try { result = {ok:true,data:await replay(input)}; }
  catch (err) {
    const allowed = ['FIXED_RESPONSE_EXHAUSTED','UNSUPPORTED_TRACE_ADAPTER','OFFLINE_ONLY','TRACE_BUDGET_MISMATCH'];
    result = {ok:false,error:allowed.includes(err?.message) ? err.message : 'TRACE_WORKER_ERROR'};
  }
  process.send(result,() => process.exit(0));
});
