import path from 'node:path';
import fs from 'node:fs';
import { BENCHMARKS_ROOT } from './config.mjs';
import { analyzeStudy, loadStudy } from './study.mjs';
import { compareStudies } from './regression.mjs';
import { analyzeSeries } from './series.mjs';
import { buildSplit, readSplit } from './holdout.mjs';
import { buildPaper, readPaper } from './paper.mjs';
import { auditSource, sourceCatalog } from './source-audit.mjs';
import { assertReadOnlyOutput } from './run-integrity.mjs';
import { atomicWriteFileSync } from './file-lock.mjs';
import { renderStudy } from './study-report.mjs';

function list(value) {
  if (typeof value !== 'string') throw new Error('Expected a comma-separated list.');
  return value.split(',').map(s => s.trim()).filter(Boolean);
}

export function studyCommand(command, flags) {
  const roots = [path.join(BENCHMARKS_ROOT, 'runs')];
  const groups = flags['group-file'] && command !== 'audit-source' ? readSplit(flags['group-file']) : null;
  const read = dir => {
    const study = loadStudy(dir, { officialOnly: Boolean(flags['official-only']), weights: flags.weights, groups });
    roots.push(study.root);
    return study;
  };
  let result;
  if (command === 'audit-source') {
    for (const key of Object.keys(flags)) {
      if (!['list','source','source-dir','lang','out-dir','dry-run'].includes(key)) throw new Error('Unsupported audit-source flag --' + key);
    }
    if (flags.list) { process.stdout.write(JSON.stringify(sourceCatalog(),null,2) + '\n'); return; }
    result = auditSource(flags.source,flags['source-dir']);
    roots.push(flags['source-dir'],path.join(BENCHMARKS_ROOT,'.cache'));
  } else if (['analyze', 'stability'].includes(command)) result = analyzeStudy(read(flags['run-dir']));
  else if (command === 'compare') {
    if (flags.weights) throw new Error('compare uses paired task accuracy. Use analyze for weighted retention.');
    if (flags['margin-pp'] === true || flags['margin-pp'] === '') throw new Error('Missing --margin-pp value.');
    const a = read(flags['base-run']);
    const b = flags['candidate-run'] === flags['base-run'] ? a : read(flags['candidate-run']);
    result = compareStudies(a, b, { baseArm: flags['base-arm'], candidateArm: flags['candidate-arm'],
      marginPp: flags['margin-pp'] == null ? null : Number(flags['margin-pp']) });
  } else if (command === 'series') {
    if (flags.weights) throw new Error('series uses unweighted per-task accuracy.');
    result = analyzeSeries(list(flags['run-dirs']).map(read));
  } else {
    const cacheDir = path.resolve(flags['cache-dir'] ?? path.join(BENCHMARKS_ROOT, '.cache'));
    const historyDir = path.resolve(flags['history-dir'] ?? roots[0]);
    roots.push(cacheDir, historyDir);
    const benchmarks = flags.benchmarks != null ? list(flags.benchmarks).map(b => b.toUpperCase()) : undefined;
    const seed = Number(flags.seed ?? 42);
    if (command === 'paper') {
      if (typeof flags.split !== 'string') throw new Error('Use --split <split.json> for a frozen source pool.');
      if (['sampling','tasks','limit','bench-limits','seeds','repeats','profile','weights'].some(k => flags[k] != null)) {
        throw new Error('PAPER_CONFLICT: use --size, --categories and --benchmarks to select a paper.');
      }
      for (const k of ['size','seed','round']) if (flags[k] != null && !/^\d+$/.test(flags[k])) throw new Error('Invalid --' + k);
      result = buildPaper({ cacheDir, historyDir, seed, benchmarks, split: readSplit(flags.split),
        partition: flags.partition, board: flags.board, size: Number(flags.size),
        exclude: flags['exclude-paper'] == null ? null : readPaper(flags['exclude-paper']),
        round: flags.round == null ? null : Number(flags.round),
        categories: flags.categories == null ? undefined : list(flags.categories).map(s => s.toLowerCase()) });
    } else {
      const split = buildSplit({ cacheDir, historyDir, seed, benchmarks });
      if (command === 'split') result = split;
      else {
        const { datasets, checksum, ...summary } = split;
        result = { ...summary, kind: 'audit', splitChecksum: checksum };
      }
    }
  }
  const json = JSON.stringify(result, null, 2) + '\n';
  if (!flags['out-dir'] || flags['dry-run']) { process.stdout.write(json); return; }
  const out = path.resolve(flags['out-dir']);
  for (const source of roots) assertReadOnlyOutput(source, out);
  const dest = ext => path.join(out, result.kind + '.' + ext);
  if (['split','paper','source-audit'].includes(result.kind) && fs.existsSync(dest('json')) && fs.readFileSync(dest('json'), 'utf8') !== json) {
    throw new Error(result.kind.toUpperCase() + '_EXISTS: choose a new destination for a different ' + result.kind + '.');
  }
  if (command === 'paper') for (const ext of ['json','md','html']) {
    assertReadOnlyOutput(flags.split, dest(ext));
    if (flags['exclude-paper']) assertReadOnlyOutput(flags['exclude-paper'], dest(ext));
  }
  const { md, html } = renderStudy(result, flags.lang === 'zh');
  for (const [ext, data] of Object.entries({ json, md, html })) atomicWriteFileSync(dest(ext), data);
  console.log(dest('html'));
}
