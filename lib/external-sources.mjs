import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { BENCHMARKS_ROOT } from './config.mjs';
import { DATASET_CANDIDATES, checkSourceIndex } from './dataset-paths.mjs';
import { findFile, sourceGroups } from './holdout.mjs';
import { sourceCatalog, sourceIndex } from './source-audit.mjs';
import { assertReadOnlyOutput, fileDigest } from './run-integrity.mjs';

export function prepareSource(flags) {
  for (const name of Object.keys(flags)) {
    if (!['source','cache-dir','dry-run'].includes(name)) throw new Error('Unsupported prepare-source flag --' + name);
  }
  const spec = sourceCatalog().find(s => s.source === flags.source);
  if (!spec) throw new Error('Use --source contextbench|longbench-v2 and --cache-dir <local cache>.');
  const [bid, candidate] = Object.entries(DATASET_CANDIDATES).find(([,s]) => s.source === spec.source);
  const cache = path.resolve(flags['cache-dir'] ?? path.join(BENCHMARKS_ROOT,'.cache'));
  const root = path.join(cache,spec.source);
  const dir = path.join(cache,'datasets');
  const index = path.join(dir,candidate.files[0]);
  assertReadOnlyOutput(path.join(BENCHMARKS_ROOT,'runs'),dir);
  assertReadOnlyOutput(root,dir);
  const data = sourceIndex(spec.source,root);
  const sha256 = createHash('sha256').update(data).digest('hex');
  checkSourceIndex(bid,sha256);
  if (fs.existsSync(index)) checkSourceIndex(bid,fileDigest(index));
  else if (!flags['dry-run']) {
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(index,data,{flag:'wx'});
  }
  return {bid,source:spec.source,revision:spec.revision,tasks:JSON.parse(data).items.length,
    sha256,index,dryRun:Boolean(flags['dry-run'])};
}

export function verifierCommand(cacheDir) {
  return [process.env.ACB_CONTEXTBENCH_PYTHON || 'python','-I','-B','-X','utf8',
    path.join(BENCHMARKS_ROOT,'workers','contextbench_bridge.py'),cacheDir];
}

export function configureExternal(config,flags) {
  const mode = flags['document-mode'] ?? 'replay';
  if (!['native','replay'].includes(mode) || (flags['document-mode'] != null && !config.benchmarks.includes('B16'))) {
    throw new Error('--document-mode replay|native requires B16.');
  }
  config.externalSources = {};
  config.externalProtocol = {};
  for (const bid of config.benchmarks) {
    const candidate = DATASET_CANDIDATES[bid];
    if (!candidate?.source) continue;
    const track = config.manifest.benchmarks[bid];
    for (const model of config.models) {
      const window = Math.min(model.contextWindow,track.contextWindow);
      const reserve = bid === 'B15' ? 2048 : Math.min(2048,model.maxTokens);
      if (!Number.isSafeInteger(window) || !Number.isSafeInteger(model.maxTokens) || model.maxTokens < 1 ||
          window - reserve < Math.floor(window * track.thresholdRatio)) {
        throw new Error('COMPACTION_INVALID_BUDGET: external track must fit its trigger and reply reserve.');
      }
    }
    if (!flags.split && !flags.paper && config.sampling.mode !== 'custom' &&
        !(config.sampling.mode === 'random' && (config.sampling.benchLimits?.[bid] ?? config.sampling.limit) > 0)) {
      throw new Error('EXTERNAL_SELECTION: specify a paper, partition, custom IDs or --sampling random --limit.');
    }
    const spec = sourceCatalog().find(s => s.source === candidate.source);
    const index = findFile(config.cacheDir,candidate);
    if (!index) throw new Error('Run prepare-source --source ' + spec.source + ' --cache-dir <cache> first.');
    checkSourceIndex(bid,fileDigest(index));
    const {items} = JSON.parse(fs.readFileSync(index,'utf8'));
    const files = spec.files.map(f => {
      const p = path.join(config.cacheDir,spec.source,f.name);
      if (fileDigest(p) !== f.sha256) throw new Error('SOURCE_DIGEST_MISMATCH: ' + f.name);
      return p;
    });
    config.externalSources[bid] = {index,files,revision:spec.revision,ids:items.map(r => r.id),groups:sourceGroups(bid,items),
      sizes:Object.fromEntries(items.map(r => [r.id,bid === 'B15'
        ? {operations:r.operations,streamedTokens:r.streamedTokens} : {contextBytes:r.contextBytes}]))};
    if (bid === 'B15') {
      const [cmd,...args] = verifierCommand(config.cacheDir);
      const check = spawnSync(cmd,[...args,'--check'],{encoding:'utf8',timeout:30000});
      if (check.status !== 0) throw new Error('CONTEXT_VERIFIER_UNAVAILABLE: ' +
        (check.error?.code || check.stdout || 'check ACB_CONTEXTBENCH_PYTHON, pinned verifier and tokenizer.'));
      config.externalProtocol[bid] = {mode:'reply', ...JSON.parse(check.stdout),verifierRevision:spec.verifierRevision};
    } else config.externalProtocol[bid] = {mode};
  }
}

export function externalTask(config,bid,id) {
  const entry = config.externalSources[bid];
  const bytes = fs.readFileSync(entry.index);
  checkSourceIndex(bid,createHash('sha256').update(bytes).digest('hex'));
  const item = JSON.parse(bytes).items.find(r => r.id === id);
  if (!item) throw new Error('UNKNOWN_EXTERNAL_TASK');
  return {item,entry,protocol:config.externalProtocol[bid]};
}

export function parseChoice(text) {
  const clean = String(text ?? '').trim().replace(/\*\*/g,'');
  const match = /^(?:(?:the\s+)?(?:final\s+)?answer\s*(?:is\s*|:\s*)?)?(?:\(([A-D])\)|([A-D]))[.!]?$/i.exec(clean);
  return match ? (match[1] || match[2]).toUpperCase() : null;
}

export function* documentChunks(text, size = 8192) {
  if (!Number.isSafeInteger(size) || size < 2) throw new Error('Invalid document chunk size.');
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + size,text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end-1])) end--;
    yield text.slice(i,end);
    i = end;
  }
}
