import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { BENCHMARKS_ROOT, normalizeArms, tryResolveHostModules } from './config.mjs';
import { computeAlignedBudget } from '../adapters/base.mjs';
import { assertReadOnlyOutput } from './run-integrity.mjs';
import { renderStudy } from './study-report.mjs';

const fail = reason => { throw new Error('INVALID_REPLAY_TRACE: '+reason); };
function fields(obj, keys) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || Object.keys(obj).some(k => !keys.includes(k))) fail('unexpected fields');
}
const nonempty = v => typeof v === 'string' && v.trim().length > 0;

// Only accept data here. Arm entries, credentials, URLs and output locations
// are never derived from the trace. Redaction is the supplier's responsibility.
export function validateTrace(input) {
  fields(input,['version','redacted','events','responses','window','reserve','thresholdRatio','retainRatio']);
  if (input.version !== 1 || input.redacted !== true) fail('supply a licensed, redacted version 1 trace');
  const {window=32768,reserve=2048,thresholdRatio=.8,retainRatio=.1,events,responses=[]} = input;
  if (!Number.isSafeInteger(window) || !Number.isSafeInteger(reserve) || reserve <= 0 ||
      !Number.isFinite(thresholdRatio) || !Number.isFinite(retainRatio) ||
      !(0 < retainRatio && retainRatio < thresholdRatio && thresholdRatio < 1) ||
      window-reserve < Math.floor(window*thresholdRatio)) fail('invalid window, reserve or ratios');
  const budget = computeAlignedBudget({contextWindow:window,effectiveWindow:window,maxTokens:reserve,thresholdRatio,retainRatio});
  if (!Array.isArray(events) || !events.length || !Array.isArray(responses) || !responses.every(nonempty)) fail('events or responses');
  let count = 0;
  for (const e of events) {
    fields(e,['messages','trigger','reopen']);
    if (!Array.isArray(e.messages) || !['manual','pressure','skip'].includes(e.trigger ?? 'pressure') ||
        (e.reopen != null && typeof e.reopen !== 'boolean')) fail('invalid event');
    for (const m of e.messages) {
      fields(m,['role','content','source','isError','toolCallId']);
      if (!['system','user','assistant','toolResult'].includes(m.role) || !Array.isArray(m.content) || !m.content.length) fail('message');
      if (m.role === 'toolResult') {
        fields(m.source,['kind','callId','toolName']);
        if (m.source.kind !== 'tool-result' || !nonempty(m.source.callId) || !nonempty(m.source.toolName) ||
            (m.toolCallId !== undefined && m.toolCallId !== m.source.callId) ||
            (m.isError !== undefined && typeof m.isError !== 'boolean')) fail('tool result');
      } else if (m.source || m.toolCallId || m.isError != null) fail('unexpected tool metadata');
      for (const b of m.content) {
        if (b?.type === 'text') {
          fields(b,['type','text']);
          if (typeof b.text !== 'string') fail('text');
        } else {
          fields(b,['type','id','name','arguments']);
          if (m.role !== 'assistant' || b.type !== 'tool-call' || !nonempty(b.id) ||
              !nonempty(b.name) || typeof b.arguments !== 'string') fail('tool call');
        }
      }
      count++;
    }
  }
  if (!count) fail('empty history');
  return {window,reserve,thresholdRatio,retainRatio,threshold:budget.expectedThresholdTokens,
    retainedTarget:budget.expectedRetainTokens,events:events.length,messages:count,responses:responses.length};
}

const needsHost = a => a.adapter === 'dsh-basic' || (a.adapter === 'dsh-plugin' && !a.config?.standaloneHost);

function runArm(spec,trace,plan,idleMs,hostModules) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(),'acb-trace-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(path|systemroot|windir|lang|lc_all|pathext)$/i.test(k)));
  Object.assign(env,{HOME:scratch,USERPROFILE:scratch,TEMP:scratch,TMP:scratch,TMPDIR:scratch});
  return new Promise((resolve,reject) => {
    const child = fork(path.join(BENCHMARKS_ROOT,'workers','trace-replay.mjs'),[],{
      env,execArgv:[],stdio:['ignore','ignore','ignore','ipc'],windowsHide:true,
    });
    let result,expired = false;
    const timer = setTimeout(() => { expired = true; child.kill(); },120000);
    child.once('message',data => { result = data; });
    child.once('error',() => reject(new Error('TRACE_WORKER_ERROR')));
    child.once('exit',code => {
      clearTimeout(timer);
      if (expired || code || !result?.ok) {
        const reason = ['FIXED_RESPONSE_EXHAUSTED','UNSUPPORTED_TRACE_ADAPTER','OFFLINE_ONLY','TRACE_BUDGET_MISMATCH']
          .includes(result?.error) ? result.error : 'TRACE_WORKER_ERROR';
        reject(new Error(expired ? 'TRACE_TIMEOUT' : reason));
      } else resolve(result.data);
    });
    child.send({spec,trace,plan,scratch,idleMs,hostModules:needsHost(spec) ? hostModules : null});
  }).finally(() => fs.rmSync(scratch,{recursive:true,force:true,maxRetries:3}));
}

export async function replayTrace(flags) {
  for (const key of Object.keys(flags)) {
    if (!['input','config','arms','no-dsh','host-modules','idle-ms','out-dir','lang','dry-run'].includes(key)) fail('unsupported flag');
  }
  if (!nonempty(flags.input)) fail('use --input <file>');
  const idleMs = Number(flags['idle-ms'] ?? 0);
  if (!Number.isSafeInteger(idleMs) || idleMs < 0 || idleMs > 10000) fail('idle-ms must be 0 to 10000');
  const raw = fs.readFileSync(flags.input);
  let trace;
  try { trace = JSON.parse(raw); } catch { fail('malformed JSON'); }
  const plan = validateTrace(trace);
  if (flags.config && fs.realpathSync(flags.config) === fs.realpathSync(flags.input)) fail('separate the trusted arm config from input');
  const config = flags.config ? JSON.parse(fs.readFileSync(flags.config,'utf8')) : {};
  const noDsh = [true,'true'].includes(flags['no-dsh'] ?? config.noDsh ?? config['no-dsh']);
  const arms = normalizeArms({flagsArms:flags.arms,fileArms:config.arms,noDsh,
    configDir:flags.config ? path.dirname(path.resolve(flags.config)) : process.cwd()});
  for (const a of arms) if (a.entry && fs.existsSync(a.entry) && fs.realpathSync(a.entry) === fs.realpathSync(flags.input)) {
    fail('the trace cannot be loaded as an adapter');
  }
  if (!arms.length || arms.some(a => !/^[\w.-]+$/.test(a.id) || a.config?.wireIntercept || a.config?.wireProxy ||
      !['generic-fn','dsh-basic','dsh-plugin','uncompressed','head-drop'].includes(a.adapter))) fail('unsupported offline arm');
  const out = flags['out-dir'] ? path.resolve(flags['out-dir']) : null;
  if (out) {
    assertReadOnlyOutput(path.join(BENCHMARKS_ROOT,'runs'),out);
    for (const ext of ['json','md','html']) {
      const file = path.join(out,'trace-replay.'+ext);
      if (fs.existsSync(file)) fail('choose a fresh destination');
    }
  }
  const result = {kind:'trace-replay',version:1,eligibleForLeaderboard:false,
    inputSha256:createHash('sha256').update(raw).digest('hex'),plan,idleMs,arms:arms.map(a => a.id),runs:[]};
  if (!flags['dry-run']) {
    const needsDsh = arms.some(needsHost);
    const hostModules = needsDsh ? tryResolveHostModules(flags['host-modules'] ?? config.hostModules) : null;
    if (needsDsh && !hostModules) throw new Error('DSH host runtime not found. Pass --host-modules <path> or use --no-dsh for standalone replay.');
    for (const arm of arms) result.runs.push(await runArm(arm,trace,plan,idleMs,hostModules));
  }
  const json = JSON.stringify(result,null,2)+'\n';
  if (!out || flags['dry-run']) { process.stdout.write(json); return; }
  const {md,html} = renderStudy(result,flags.lang === 'zh');
  fs.mkdirSync(out,{recursive:true});
  for (const [ext,content] of Object.entries({json,md,html})) fs.writeFileSync(path.join(out,'trace-replay.'+ext),content,{flag:'wx'});
  console.log(path.join(out,'trace-replay.html'));
}
