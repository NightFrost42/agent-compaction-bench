import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DshBasicAdapter } from '../adapters/dsh-basic.mjs';
import { resolveHostModules, tryResolveHostModules } from '../lib/config.mjs';
import { runDoctor } from '../lib/doctor.mjs';
import {
  createCompatSessionProjections,
  createDshSession,
  createInMemorySessionData,
  hasDshSessionRuntime,
  loadDshSessionModule,
} from '../lib/dsh-session-compat.mjs';
import { loadHostModules } from '../lib/openai-wire.mjs';
import { createBenchSession } from '../lib/session-runner.mjs';

function writePkg(baseDir, pkgName, indexCode) {
  const pkgDir = path.join(baseDir, '@deepseek-ai', pkgName);
  fs.mkdirSync(path.join(pkgDir, 'lib'), { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({ name: `@deepseek-ai/${pkgName}`, version: '0.0.0-test', type: 'module', main: 'lib/index.js' }),
  );
  fs.writeFileSync(path.join(pkgDir, 'lib', 'index.js'), indexCode);
}

test('hasDshSessionRuntime & tryResolveHostModules accept both dsh-session and dsh-session-store', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-host-res-'));
  try {
    const legacyDir = path.join(tmpRoot, 'legacy-022');
    const storeOnlyDir = path.join(tmpRoot, 'store-only');
    const alphaDir = path.join(tmpRoot, 'alpha-023');
    const emptyDir = path.join(tmpRoot, 'empty');
    fs.mkdirSync(emptyDir, { recursive: true });

    writePkg(legacyDir, 'dsh-session', 'export class Session {}');
    writePkg(storeOnlyDir, 'dsh-session-store', 'export class Session {}');
    writePkg(alphaDir, 'dsh-session', 'export const SESSION_FORMAT_VERSION = 4;');
    writePkg(alphaDir, 'dsh-session-store', 'export class Session {}');

    assert.equal(hasDshSessionRuntime(legacyDir), true);
    assert.equal(hasDshSessionRuntime(storeOnlyDir), true);
    assert.equal(hasDshSessionRuntime(alphaDir), true);
    assert.equal(hasDshSessionRuntime(emptyDir), false);

    assert.equal(tryResolveHostModules(legacyDir), legacyDir);
    assert.equal(tryResolveHostModules(storeOnlyDir), storeOnlyDir);
    assert.equal(tryResolveHostModules(alphaDir), alphaDir);
    assert.equal(resolveHostModules(storeOnlyDir), storeOnlyDir);

    const doc = runDoctor({
      cacheDir: path.join(tmpRoot, 'cache'),
      hostModules: storeOnlyDir,
      env: {},
      checkDockerFn: () => ({ available: false, reason: 'skipped' }),
      checkPythonFn: () => ({ available: false, pythonExe: null, envVar: 'PY', dataDir: tmpRoot, dataReady: false, dataEnvVar: 'DATA' }),
    });
    assert.equal(doc.dshHost.available, true);
    assert.equal(doc.dshHost.path, storeOnlyDir);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('loadDshSessionModule & loadHostModules load Session from dsh-session (0.2.2) and dsh-session-store (0.2.3)', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-host-load-'));
  try {
    const legacyDir = path.join(tmpRoot, 'legacy-022');
    const commonPkgs = {
      cordis: 'export class Context {}',
      'dsh-llm': 'export class BlockAssembler {}',
      'dsh-llm-pi-ai': 'export function apply() {} export function Config(v) { return v; }',
      'dsh-compaction-basic': 'export class BasicCompactionEngine {}',
      'dsh-compaction-tool-result-pruner': 'export class ToolResultPruner {}',
    };
    for (const [k, code] of Object.entries(commonPkgs)) writePkg(legacyDir, k, code);
    writePkg(
      legacyDir,
      'dsh-session',
      `export class Session { static create(id) { return { id, kind: 'legacy-create' }; } }
       export class SessionStore {}`,
    );

    const legacyMod = await loadDshSessionModule(legacyDir);
    assert.equal(typeof legacyMod.Session.create, 'function');
    assert.equal(typeof legacyMod.SessionStore, 'function');

    const legacyHost = await loadHostModules(legacyDir);
    assert.equal(legacyHost.hostMods, legacyDir);
    assert.equal(legacyHost.Session, legacyMod.Session);
    assert.equal(createDshSession(legacyHost, 's-022').kind, 'legacy-create');

    const alphaDir = path.join(tmpRoot, 'alpha-023');
    for (const [k, code] of Object.entries(commonPkgs)) writePkg(alphaDir, k, code);
    writePkg(
      alphaDir,
      'dsh-session',
      `export function SessionLogOffset(n) { return n; }
       export function SessionSeq(n) { return n; }
       export function buildSessionHeader(id) { return { version: 4, id, createdAt: 123, isSeeded: false }; }`,
    );
    writePkg(
      alphaDir,
      'dsh-session-store',
      `export class Session {
         constructor(data, mode) { this.data = data; this.mode = mode; this.id = data.header.id; }
         static fromData(data, options) { return new Session(data, options.mode); }
       }
       export class SessionStore {}`,
    );
    writePkg(alphaDir, 'dsh-session-projection', 'export class SessionProjectionRegistry {}');

    const alphaMod = await loadDshSessionModule(alphaDir);
    assert.equal(alphaMod.Session.create, undefined);
    assert.equal(typeof alphaMod.Session.fromData, 'function');
    assert.equal(typeof alphaMod.SessionStore, 'function');
    assert.equal(typeof alphaMod.buildSessionHeader, 'function');

    const alphaHost = await loadHostModules(alphaDir);
    assert.equal(alphaHost.hostMods, alphaDir);
    assert.equal(alphaHost.Session, alphaMod.Session);
    assert.equal(typeof alphaHost.SessionProjectionRegistry, 'function');

    const created = createDshSession(alphaHost, 's-023');
    assert.equal(created.mode, 'create');
    assert.equal(created.id, 's-023');
    assert.equal(created.data.header.version, 4);
    assert.equal(created.data.header.createdAt, 123);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('createDshSession & createBenchSession support Session.fromData-only (no Session.create) and incremental SessionData', async () => {
  class FromDataOnlySession {
    constructor(data, mode, projections = []) {
      this.data = data;
      this.mode = mode;
      this.projections = projections;
      this.log = [...data.snapshotEvents()];
      this.surface = { nodes: [], replaceGeneration: 0 };
    }

    static fromData(data, options) {
      assert.equal(options?.mode, 'create');
      return new FromDataOnlySession(data, options.mode, options.projections);
    }

    get id() {
      return this.data.header.id;
    }

    get seq() {
      return this.data.seq;
    }

    eventAt(seq) {
      return this.data.eventAt(seq);
    }

    readonlyView() {
      return this.data.readonlyView();
    }

    append(type, data, opts = {}) {
      const ev = {
        type,
        seq: this.log.length,
        time: Date.now(),
        data,
        ...(opts.surfaceOp ? { surfaceOp: opts.surfaceOp } : {}),
      };
      this.log.push(ev);
      this.data.append([ev]);
      if (opts.surfaceOp === 'append') {
        this.surface.nodes.push(ev.seq);
      }
      return ev;
    }

    requestHeader() {
      return this.data.evaluateState({
        key: 'requestHeader',
        init: () => null,
        apply: (state, event) => (event.type === 'request/header' ? event.data.header : state),
      }) ?? undefined;
    }
  }

  assert.equal(FromDataOnlySession.create, undefined);

  const session = createBenchSession(
    {
      Session: FromDataOnlySession,
      buildSessionHeader: (id) => ({ version: 4, id, createdAt: 999, isSeeded: false }),
      SessionLogOffset: (n) => n,
    },
    {
      benchId: 'P0',
      taskId: 'compat-task',
      modelSpec: { id: 'm1', model: 'gpt-4.1' },
      maxTokens: 4096,
      systemPrompt: 'Sys prompt',
    },
  );

  assert.equal(session.mode, 'create');
  assert.equal(session.data.writable, true);
  assert.equal(session.data.isEmpty, false);
  assert.equal(session.data.inheritedEventCount, 0);
  assert.equal(session.seq, 2);
  assert.equal(session.eventAt(0)?.type, 'request/header');
  assert.equal(session.eventAt(1)?.type, 'system/message');
  assert.equal(session.requestHeader()?.config?.model, 'gpt-4.1');

  // readonlyView must preserve stable identity for SessionProjectionRegistry WeakMap caches
  assert.equal(session.readonlyView(), session.readonlyView());
  const readSlice = await session.data.readEvents();
  assert.equal(readSlice.length, 2);
  assert.equal(session.data.snapshotEvents().length, 2);

  // Verify createInMemorySessionData incremental evaluateState across multiple appends
  const memData = createInMemorySessionData('mem-1');
  assert.equal(memData.isEmpty, true);
  let applyCount = 0;
  const counterDef = {
    key: 'counter',
    init: () => 0,
    apply: (s, ev) => {
      applyCount += 1;
      return ev.type === 'user/message' ? s + 1 : s;
    },
  };
  assert.equal(memData.evaluateState(counterDef), 0);
  memData.append([{ seq: 0, type: 'user/message', data: {} }]);
  assert.equal(memData.evaluateState(counterDef), 1);
  memData.append([{ seq: 1, type: 'turn/end', data: {} }]);
  assert.equal(memData.evaluateState(counterDef), 1);
  assert.equal(applyCount, 2);
});

test('DshBasicAdapter mounts both 0.2.2-rc.* (3-dep) and 0.2.3-alpha.4 (4-dep with sessionProjections)', async () => {
  class MockContext {
    constructor() {
      this._services = new Map();
      this._pending = [];
    }
    provide(name, val) {
      this._services.set(name, val);
    }
    get(name) {
      return this._services.get(name);
    }
    plugin(Target, config) {
      if (Target && typeof Target === 'object' && typeof Target.apply === 'function') {
        const p = Promise.resolve(Target.apply(this));
        this._pending.push(p);
        return { await: async () => { await Promise.all(this._pending); } };
      }
      if (typeof Target === 'function') {
        const inject = Array.isArray(Target.inject) ? Target.inject : [];
        for (const dep of inject) {
          assert.ok(this._services.has(dep), `Missing required service "${dep}" for ${Target.name}`);
        }
        new Target(this, config);
      }
      return { await: async () => {} };
    }
    async stop() {}
  }

  class MockToolResultPruner {}

  // 1. 0.2.2-rc.* shape (3 dependencies)
  class LegacyBasicEngine {
    static inject = ['llm', 'tokenMeter', 'sessions'];
    constructor(c, config) {
      c.provide('compaction', { config, async compactIfNeeded() { return null; } });
    }
  }
  const legacyAdapter = new DshBasicAdapter({ id: 'dsh-basic', adapter: 'dsh-basic' });
  await legacyAdapter.mount({
    host: { Context: MockContext, ToolResultPruner: MockToolResultPruner, BasicCompactionEngine: LegacyBasicEngine },
    modelSpec: { contextWindow: 100000 },
    effectiveWindow: 100000,
    maxTokens: 16384,
    thresholdRatio: 0.8,
    retainRatio: 0.1,
    llmCtxObj: {},
  });
  await legacyAdapter.dispose();

  // 2. 0.2.3-alpha.4 shape with SessionProjectionRegistry plugin
  let registryMounted = false;
  class MockSessionProjectionRegistry {
    constructor(c) {
      registryMounted = true;
      c.provide('sessionProjections', createCompatSessionProjections());
    }
  }
  class AlphaBasicEngine {
    static inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections'];
    constructor(c, config) {
      this.answeredRoute = c.get('sessionProjections').register({
        key: 'compactionAnsweredRoute',
        init: () => null,
        apply: (state, ev) => (ev.type === 'assistant/message' ? ev.data.message.source : state),
      });
      c.provide('compaction', this);
      this.config = config;
    }
    async compactIfNeeded() { return null; }
  }
  const alphaAdapter = new DshBasicAdapter({ id: 'dsh-basic', adapter: 'dsh-basic' });
  const mountedAlpha = await alphaAdapter.mount({
    host: {
      Context: MockContext,
      ToolResultPruner: MockToolResultPruner,
      BasicCompactionEngine: AlphaBasicEngine,
      SessionProjectionRegistry: MockSessionProjectionRegistry,
    },
    modelSpec: { contextWindow: 100000 },
    effectiveWindow: 100000,
    maxTokens: 16384,
    thresholdRatio: 0.8,
    retainRatio: 0.1,
    llmCtxObj: {},
  });
  assert.equal(registryMounted, true);

  const mockSess = {
    header: { version: 4, id: 's-proj' },
    inheritedEventCount: 0,
    _evs: [
      { seq: 0, type: 'assistant/message', data: { message: { source: { provider: 'bench', model: 'gpt-4.1' } } } },
    ],
    get seq() { return this._evs.length; },
    eventAt(seq) { return this._evs[seq]; },
  };
  const route = (await mountedAlpha.engine.answeredRoute).stateOf(mockSess);
  assert.deepEqual(route, { provider: 'bench', model: 'gpt-4.1' });
  await alphaAdapter.dispose();

  // 3. 0.2.3-alpha.4 shape fallback when SessionProjectionRegistry is absent
  const fallbackAdapter = new DshBasicAdapter({ id: 'dsh-basic', adapter: 'dsh-basic' });
  await fallbackAdapter.mount({
    host: {
      Context: MockContext,
      ToolResultPruner: MockToolResultPruner,
      BasicCompactionEngine: AlphaBasicEngine,
      SessionProjectionRegistry: null,
    },
    modelSpec: { contextWindow: 100000 },
    effectiveWindow: 100000,
    maxTokens: 16384,
    thresholdRatio: 0.8,
    retainRatio: 0.1,
    llmCtxObj: {},
  });
  await fallbackAdapter.dispose();
});
