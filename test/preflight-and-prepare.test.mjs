import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadCuratedManifest } from '../lib/config.mjs';
import {
  BENCH_RESOURCE_PROFILES,
  buildPreflightPlan,
  formatPreflightPlan,
} from '../lib/preflight.mjs';
import {
  getDatasetsServerBase,
  prepareB05,
  prepareB09,
  prepareB10,
  prepareDatasets,
  rewriteGitHubUrl,
  rewriteHfUrl,
} from '../scripts/prepare-datasets.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

test('Preflight: uncached vs cached readiness, priced/unpriced tiers, budget & disk warnings, Docker/Python blockers', () => {
  const manifest = loadCuratedManifest();
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-preflight-'));
  try {
    // Partially cached: B01 cached in datasets/
    fs.mkdirSync(path.join(tmpCache, 'datasets'), { recursive: true });
    fs.writeFileSync(path.join(tmpCache, 'datasets', 'b01_longmemeval.json'), '[]', 'utf8');

    const pricedPlan = buildPreflightPlan({
      runConfig: {
        profile: 'full',
        benchmarks: ['P0', 'B01', 'B05', 'B10'],
        cacheDir: tmpCache,
        arms: [
          { id: 'uncompressed', adapter: 'uncompressed' },
          { id: 'dsh-basic', adapter: 'dsh-basic' },
        ],
        models: [
          {
            id: 'm1',
            label: 'GPT-4.1',
            model: 'gpt-4.1',
            pricing: { inputPer1M: 2.0, cachedPer1M: 0.5, outputPer1M: 8.0 },
          },
        ],
        budget: { totalUsd: 1.0 },
      },
      manifest,
      samplingMap: {
        P0: { taskIds: ['smoke-04'] },
        B01: { taskIds: ['q1', 'q2'] },
        B05: { taskIds: ['t1', 't2'] },
        B10: { taskIds: ['k1', 'k2'] }, // kTrials = 2 -> 4 task-trials * 2 arms = 8 jobs
      },
      completedKeys: new Set(['P0::smoke-04::m1::uncompressed']),
      // 4 GB free (< 1.3 * ~3.85 GB for B05+B10) -> triggers diskWarning
      statfsFn: () => ({ bsize: 1024 * 1024, bavail: 4000 }),
      checkDockerFn: () => ({ ok: false, available: false, reason: 'daemon stopped' }),
      checkPythonFn: () => ({ ok: false, available: false, reason: 'python3 not found' }),
    });

    const p0 = pricedPlan.benchmarks.find((b) => b.benchId === 'P0');
    const b01 = pricedPlan.benchmarks.find((b) => b.benchId === 'B01');
    const b05 = pricedPlan.benchmarks.find((b) => b.benchId === 'B05');
    const b10 = pricedPlan.benchmarks.find((b) => b.benchId === 'B10');

    assert.equal(p0.ready, true);
    assert.equal(b01.ready, true);
    assert.equal(b01.estimatedNewDiskMb, 0);
    assert.equal(b05.ready, false);
    assert.equal(b05.dockerTasksMissing, 2);
    assert.equal(b05.estimatedNewDiskMb, BENCH_RESOURCE_PROFILES.B05.datasetMb + 2 * BENCH_RESOURCE_PROFILES.B05.dockerMbPerTask);
    assert.equal(b10.ready, false);
    assert.equal(b10.kTrials, 2);
    assert.equal(b10.remainingJobs, 8);

    // Jobs: P0(2-1=1) + B01(4) + B05(4) + B10(8) = 17
    assert.equal(pricedPlan.jobs.total, 18);
    assert.equal(pricedPlan.jobs.completedSkipped, 1);
    assert.equal(pricedPlan.jobs.remaining, 17);
    assert.equal(pricedPlan.diskWarning, true);
    assert.equal(pricedPlan.cost.allPriced, true);
    assert.ok(pricedPlan.cost.globalMinUsd < pricedPlan.cost.globalMaxUsd);
    assert.equal(pricedPlan.cost.budgetWarning, true);
    assert.deepEqual(pricedPlan.blockers.map((b) => b.kind).sort(), ['docker', 'python']);

    const txtEn = formatPreflightPlan(pricedPlan, { lang: 'en' });
    const txtZh = formatPreflightPlan(pricedPlan, { lang: 'zh' });
    assert.match(txtEn, /\[BLOCKER\/DOCKER\]/);
    assert.match(txtEn, /\[BLOCKER\/PYTHON\]/);
    assert.match(txtEn, /\[WARN\] Free disk space/);
    assert.match(txtEn, /exceeds --budget-usd/);
    assert.match(txtZh, /运行前存储空间与 API 费用预检/);
    assert.match(txtZh, /预计新增磁盘占用/);

    // Unpriced model emits light & flagship reference tiers
    const unpricedPlan = buildPreflightPlan({
      runConfig: {
        profile: 'core',
        benchmarks: ['P0', 'B02'],
        cacheDir: tmpCache,
        arms: [{ id: 'uncompressed', adapter: 'uncompressed' }],
        models: [{ id: 'm1', label: 'local-llm', model: 'local-llm', pricing: null }],
      },
      manifest,
      samplingMap: { P0: { taskIds: ['smoke-04'] }, B02: { taskIds: ['c1', 'c2'] } },
      statfsFn: () => ({ bsize: 1024 * 1024, bavail: 100000 }),
    });
    assert.equal(unpricedPlan.cost.allPriced, false);
    assert.ok(unpricedPlan.cost.referenceTiers.light.minUsd > 0);
    assert.ok(unpricedPlan.cost.referenceTiers.flagship.maxUsd > unpricedPlan.cost.referenceTiers.light.maxUsd);
    assert.match(formatPreflightPlan(unpricedPlan, { lang: 'en' }), /Reference Cost Tiers \(unpriced\)/);
  } finally {
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
});

test('prepare-datasets: mirror rewriting, B05/B09/B10 automation, idempotent skip & profile selection', async () => {
  assert.equal(
    rewriteHfUrl('https://huggingface.co/datasets/org/repo/resolve/main/a.json', { HF_ENDPOINT: 'https://hf-mirror.com/' }),
    'https://hf-mirror.com/datasets/org/repo/resolve/main/a.json',
  );
  assert.equal(getDatasetsServerBase({ HF_DATASETS_SERVER: 'https://ds-mirror.example/' }), 'https://ds-mirror.example');
  assert.equal(
    rewriteGitHubUrl('https://github.com/org/repo', { GITHUB_MIRROR: 'https://ghproxy.example/' }),
    'https://ghproxy.example/https://github.com/org/repo',
  );

  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-prepare-auto-'));
  try {
    const manifest = loadCuratedManifest();
    const builtImages = new Set();
    const calls = [];

    const mockExec = (cmd, args, opts = {}) => {
      calls.push({ cmd, args, env: opts.env });
      if (cmd === 'git' && args[0] === '--version') return 'git version 2.45.0';
      if (cmd === 'docker' && args[0] === 'info') return '27.0.0';
      if (cmd === 'docker' && args[0] === 'image' && args[1] === 'inspect') {
        if (!builtImages.has(args[2])) throw new Error('No such image');
        return '[]';
      }
      if (cmd === 'docker' && args[0] === 'build') {
        const tag = args[args.indexOf('-t') + 1];
        builtImages.add(tag);
        return '';
      }
      if (cmd === 'docker' && args[0] === 'pull') {
        builtImages.add(args[1]);
        return '';
      }
      if (cmd === 'git' && args[0] === 'clone') {
        const dest = args[args.length - 1];
        fs.mkdirSync(path.join(dest, '.git'), { recursive: true });
        if (dest.endsWith('tau2-bench')) {
          fs.mkdirSync(path.join(dest, 'data'), { recursive: true });
          fs.writeFileSync(path.join(dest, 'pyproject.toml'), '[project]\nname="tau2"\n', 'utf8');
        }
        return '';
      }
      if (cmd === 'git' && args[1] && args[2] === 'sparse-checkout') {
        const repoDir = args[1];
        for (const p of args.slice(4)) {
          const tDir = path.join(repoDir, p);
          fs.mkdirSync(path.join(tDir, 'tests'), { recursive: true });
          fs.writeFileSync(path.join(tDir, 'Dockerfile'), 'FROM ubuntu:24.04\n', 'utf8');
          fs.writeFileSync(path.join(tDir, 'instruction.md'), `Solve ${path.basename(p)}`, 'utf8');
          fs.writeFileSync(path.join(tDir, 'task.toml'), '[verifier]\ntimeout_sec = 180\n', 'utf8');
          fs.writeFileSync(path.join(tDir, 'tests', 'test.sh'), '#!/usr/bin/env bash\nexit 0\n', 'utf8');
        }
        return '';
      }
      if ((cmd === 'python3' || cmd === 'python') && args[0] === '-c') return '3.11.8';
      if ((cmd === 'python3' || cmd === 'python') && args[1] === 'venv') {
        const venvDir = args[2];
        const pyPath = process.platform === 'win32'
          ? path.join(venvDir, 'Scripts', 'python.exe')
          : path.join(venvDir, 'bin', 'python');
        fs.mkdirSync(path.dirname(pyPath), { recursive: true });
        fs.writeFileSync(pyPath, 'mock-python', 'utf8');
        return '';
      }
      if (args.includes('download') && args.includes('--root')) {
        const rootDir = args[args.indexOf('--root') + 1];
        fs.mkdirSync(rootDir, { recursive: true });
        return '';
      }
      return '';
    };

    // B05 prepare + neutral JSON + idempotent second call
    const b05Res = await prepareB05({
      cacheDir: tmpCache,
      taskIds: ['sample-task-1'],
      manifest,
      env: { ...process.env, GITHUB_MIRROR: 'https://ghproxy.example' },
      execFn: mockExec,
    });
    assert.equal(b05Res.status, 'prepared');
    const b05Json = JSON.parse(fs.readFileSync(b05Res.path, 'utf8'));
    assert.equal(b05Json.length, 1);
    assert.equal(b05Json[0].env_image, 'acb-b05-sample-task-1-env:latest');
    assert.equal(b05Json[0].verifier_image, 'acb-b05-sample-task-1-verifier:latest');
    assert.equal(b05Json[0].task_toml.verifier.timeout_sec, 180);
    assert.ok(calls.some((c) => c.cmd === 'git' && c.args.includes('https://ghproxy.example/https://github.com/harbor-framework/terminal-bench')));

    const b05Cached = await prepareB05({ cacheDir: tmpCache, taskIds: ['sample-task-1'], manifest, execFn: mockExec });
    assert.equal(b05Cached.status, 'cached');

    // B09 & B10 setup with PIP_INDEX_URL forwarded + idempotent retry
    const b09Res = await prepareB09({
      cacheDir: tmpCache,
      env: { ...process.env, PIP_INDEX_URL: 'https://pypi.mirror.example/simple' },
      execFn: mockExec,
    });
    assert.equal(b09Res.status, 'prepared');
    assert.ok(calls.some((c) => c.args.includes('appworld') && c.env?.PIP_INDEX_URL === 'https://pypi.mirror.example/simple'));
    const b09Cached = await prepareB09({ cacheDir: tmpCache, env: { ...process.env }, execFn: mockExec });
    assert.equal(b09Cached.status, 'cached');

    const b10Res = await prepareB10({ cacheDir: tmpCache, env: { ...process.env }, execFn: mockExec });
    assert.equal(b10Res.status, 'prepared');
    const b10Cached = await prepareB10({ cacheDir: tmpCache, env: { ...process.env }, execFn: mockExec });
    assert.equal(b10Cached.status, 'cached');

    // `prepareDatasets({ profile, taskIdsByBench, HF_ENDPOINT })` uses mirror & skips already cached
    const fetchedUrls = [];
    const mockFetch = async (url) => {
      fetchedUrls.push(url);
      if (String(url).includes('longmemeval')) {
        return new Response(JSON.stringify([{ question_id: '71315a70' }]), { status: 200 });
      }
      return new Response(JSON.stringify({ rows: [] }), { status: 200 });
    };
    const prepQuick = await prepareDatasets({
      profile: 'smoke',
      cacheDir: tmpCache,
      fetchImpl: mockFetch,
      execFn: mockExec,
    });
    assert.deepEqual(prepQuick.map((r) => r.benchId), ['P0']);

    const prepB01 = await prepareDatasets({
      benchmarks: 'B01',
      cacheDir: tmpCache,
      env: { ...process.env, HF_ENDPOINT: 'https://hf-mirror.com' },
      fetchImpl: mockFetch,
      execFn: mockExec,
    });
    assert.equal(prepB01[0].status, 'downloaded');
    assert.ok(fetchedUrls[0].startsWith('https://hf-mirror.com/'));
  } finally {
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
});

test('CLI `run --dry-run` on empty cache prints Preflight and creates zero files or API calls', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-cli-dryrun-'));
  const emptyCache = path.join(tmpDir, 'empty-cache');
  const nonExistentOut = path.join(tmpDir, 'out-should-not-exist');
  fs.mkdirSync(emptyCache, { recursive: true });
  try {
    const stdout = execFileSync(
      process.execPath,
      [
        'cli.mjs', 'run',
        '--model', 'gpt-4.1',
        '--profile', 'core',
        '--no-dsh',
        '--dry-run',
        '--lang', 'zh',
        '--cache-dir', emptyCache,
        '--out-dir', nonExistentOut,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.match(stdout, /运行前存储空间与 API 费用预检/);
    assert.match(stdout, /B01 \[需准备\]/);
    assert.match(stdout, /\[DRY-RUN\]/);
    assert.equal(fs.readdirSync(emptyCache).length, 0);
    assert.equal(fs.existsSync(nonExistentOut), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
