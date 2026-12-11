import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DshBasicAdapter } from '../adapters/dsh-basic.mjs';
import { DshPluginAdapter } from '../adapters/dsh-plugin.mjs';
import { resolveHostModules, tryResolveHostModules } from '../lib/config.mjs';
import { runDoctor } from '../lib/doctor.mjs';
import {
  createCompatSessionDataService,
  createCompatSessionProjections,
  createDshSession,
  createInMemorySessionData,
  hasDshSessionRuntime,
  loadDshSessionModule,
} from '../lib/dsh-session-compat.mjs';
import { createOpenAiPiAdapter, loadHostModules } from '../lib/openai-wire.mjs';
import { appendSyntheticTurn, createBenchSession } from '../lib/session-runner.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BENCHMARKS_ROOT = path.resolve(HERE, '..');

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

test('createInMemorySessionData & DshBasicAdapter support DSH 0.3.0-alpha.1 getState/getStates & optional pi-ai', async () => {
  // 1. Direct SessionData getState/getStates contract matching 0.3.0-alpha.1 SessionStateEntry
  const data = createInMemorySessionData('sess-030-mock', {
    buildSessionHeader: (id) => ({ version: 4, id, createdAt: 42, isSeeded: false }),
    SessionLogOffset: (n) => n,
    SessionSeq: (n) => n,
  });

  assert.equal(data.getState('unregistered_key'), undefined);
  assert.deepEqual(data.getState('requestHeader'), {
    value: null,
    meta: { seq: -1, registered: true, error: false },
  });
  assert.deepEqual(data.getState('requestContext'), {
    value: null,
    meta: { seq: -1, registered: true, error: false },
  });
  const initTools = data.getState('toolHistory');
  assert.equal(initTools?.meta.registered, true);
  assert.equal(initTools?.meta.error, false);
  assert.deepEqual(initTools?.value?.active, []);

  // Mock 0.3.0-alpha.1 Session.fromData-only class reading this.data.getState(key)
  class GetStateSession {
    constructor(backingData, mode) {
      this.data = backingData;
      this.mode = mode;
      this.surface = { nodes: [], replaceGeneration: 0 };
    }
    static fromData(backingData, options) {
      return new GetStateSession(backingData, options.mode);
    }
    get id() { return this.data.header.id; }
    get seq() { return this.data.seq; }
    eventAt(seq) { return this.data.eventAt(seq); }
    readonlyView() { return this.data.readonlyView(); }
    append(type, payload, opts = {}) {
      const ev = { type, seq: this.data.seq, time: Date.now(), data: payload, ...(opts.surfaceOp ? { surfaceOp: opts.surfaceOp } : {}) };
      this.data.append([ev]);
      if (opts.surfaceOp === 'append') this.surface.nodes.push(ev.seq);
      return ev;
    }
    requestHeader() {
      const entry = this.data.getState('requestHeader');
      if (entry?.meta?.error) throw entry.error;
      return entry?.value ?? undefined;
    }
    requestContext() {
      const entry = this.data.getState('requestContext');
      if (entry?.meta?.error) throw entry.error;
      return entry?.value ?? undefined;
    }
    toolHistory() {
      const entry = this.data.getState('toolHistory');
      if (entry?.meta?.error) throw entry.error;
      return entry?.value;
    }
  }

  const sess = createBenchSession(
    {
      Session: GetStateSession,
      buildSessionHeader: (id) => ({ version: 4, id, createdAt: 100, isSeeded: false }),
      SessionLogOffset: (n) => n,
      SessionSeq: (n) => n,
    },
    {
      benchId: 'P0',
      taskId: 'getstate-mock',
      modelSpec: { id: 'm1', model: 'gpt-4.1' },
      maxTokens: 4096,
      systemPrompt: 'Sys prompt',
      customTools: [{ name: 'read_log', description: 'Read log', parameters: { type: 'object', properties: {} } }],
    },
  );

  assert.equal(sess.requestHeader()?.config?.model, 'gpt-4.1');
  assert.equal(sess.requestHeader()?.tools?.length, 1);
  assert.equal(sess.requestContext(), undefined);
  sess.append('request/context', { provider: 'bench', model: 'gpt-4.1', route: 'r1' });
  assert.deepEqual(sess.requestContext(), { provider: 'bench', model: 'gpt-4.1', route: 'r1' });

  const th = sess.toolHistory();
  assert.equal(th.pool.length, 1);
  assert.equal(th.pool[0].name, 'read_log');
  assert.deepEqual(th.available, ['read_log']);

  // Verify readonlyView exposes identical getState & getStates
  const view = sess.readonlyView();
  assert.equal(view, sess.readonlyView());
  assert.equal(view.getState('requestHeader')?.value?.config?.model, 'gpt-4.1');
  const multi = view.getStates(['requestHeader', 'requestContext']);
  assert.equal(multi.asOfSeq, 2);
  assert.equal(multi.states.requestHeader.config.model, 'gpt-4.1');
  assert.equal(multi.states.requestContext.route, 'r1');

  // Verify registerState + error containment
  sess.data.registerState({
    key: 'customCounter',
    stateVersion: 1,
    init: () => 0,
    apply: (s, ev) => {
      if (ev.type === 'user/message') return s + 1;
      if (ev.type === 'turn/end') throw new Error('boom-state');
      return s;
    },
  });
  assert.equal(sess.data.getState('customCounter')?.value, 0);
  sess.append('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  assert.equal(sess.data.getState('customCounter')?.value, 1);
  sess.append('turn/end', { turn: 1 });
  const errEntry = sess.data.getState('customCounter');
  assert.equal(errEntry?.meta?.error, true);
  assert.match(String(errEntry?.error?.message), /boom-state/);

  // 2. loadHostModules & createOpenAiPiAdapter when dsh-llm-pi-ai is absent (0.3.0-alpha.1 layout)
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-host-030-'));
  try {
    const dir030 = path.join(tmpRoot, 'host-030');
    writePkg(dir030, 'cordis', 'export class Context {}');
    writePkg(dir030, 'dsh-llm', 'export class BlockAssembler {}');
    writePkg(dir030, 'dsh-compaction-basic', 'export class BasicCompactionEngine {}');
    writePkg(dir030, 'dsh-compaction-tool-result-pruner', 'export class ToolResultPruner {}');
    writePkg(dir030, 'dsh-session', 'export function SessionLogOffset(n){return n;} export function SessionSeq(n){return n;} export function buildSessionHeader(id){return {version:4,id,createdAt:1,isSeeded:false};}');
    writePkg(dir030, 'dsh-session-store', 'export class Session { static fromData(d,o){return {data:d,mode:o.mode};} } export class SessionStore {}');
    writePkg(dir030, 'dsh-session-projection', 'export class SessionProjectionRegistry { static inject = ["sessionData"]; }');

    const host030 = await loadHostModules(dir030);
    assert.equal(host030.pi, null);
    const piFallback = createOpenAiPiAdapter(host030, 'http://127.0.0.1:1/v1', { id: 'm1', model: 'gpt-4.1', contextWindow: 100000, maxTokens: 4096 }, { apiKey: 'k', redact: (s) => s });
    assert.equal(typeof piFallback.adapter.stream, 'function');

    // 3. DshBasicAdapter provides sessionData when SessionProjectionRegistry.inject includes 'sessionData'
    class MockContext {
      constructor() { this._services = new Map(); this._pending = []; }
      provide(name, val) { this._services.set(name, val); }
      get(name) { return this._services.get(name); }
      plugin(Target, config) {
        if (Target && typeof Target === 'object' && typeof Target.apply === 'function') {
          const p = Promise.resolve(Target.apply(this));
          this._pending.push(p);
          return { await: async () => { await Promise.all(this._pending); } };
        }
        if (typeof Target === 'function') {
          for (const dep of Target.inject ?? []) {
            assert.ok(this._services.has(dep), `Missing required service "${dep}" for ${Target.name}`);
          }
          new Target(this, config);
        }
        return { await: async () => {} };
      }
      async stop() {}
    }
    class MockProj030 {
      static inject = ['sessionData'];
      constructor(c) {
        this._sd = c.get('sessionData');
        c.provide('sessionProjections', { register: (def) => this._sd.register(def) });
      }
    }
    class MockBasic030 {
      static inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections'];
      constructor(c, cfg) {
        this.answeredRoute = c.get('sessionProjections').register({
          key: 'compactionAnsweredRoute',
          init: () => null,
          apply: (s, ev) => (ev.type === 'assistant/message' ? ev.data.message.source : s),
        });
        this.config = cfg;
        c.provide('compaction', this);
      }
      async compactIfNeeded() { return null; }
    }
    const basic030 = new DshBasicAdapter({ id: 'dsh-basic', adapter: 'dsh-basic' });
    const mounted030 = await basic030.mount({
      host: {
        Context: MockContext,
        ToolResultPruner: class {},
        BasicCompactionEngine: MockBasic030,
        SessionProjectionRegistry: MockProj030,
      },
      modelSpec: { contextWindow: 100000 },
      effectiveWindow: 100000,
      maxTokens: 16384,
      thresholdRatio: 0.8,
      retainRatio: 0.1,
      llmCtxObj: {},
    });
    assert.ok(mounted030.engine);
    const compatSd = createCompatSessionDataService();
    assert.equal(compatSd.getState(sess, 'requestHeader')?.value?.config?.model, 'gpt-4.1');
    await basic030.dispose();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

function discoverLocalRuntime030() {
  const envMods = process.env.DSH_HOST_MODULES || process.env.DSH_TEST_NODE_MODULES;
  if (envMods && fs.existsSync(path.join(envMods, '@deepseek-ai', 'dsh-session-data', 'package.json'))) {
    return envMods;
  }
  const siblingRoot = path.resolve(BENCHMARKS_ROOT, '..');
  if (!fs.existsSync(siblingRoot)) return null;
  for (const ent of fs.readdirSync(siblingRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const cand = path.join(siblingRoot, ent.name, '.local', 'host-runtime-0.3.0-alpha.1', 'node_modules');
    if (fs.existsSync(path.join(cand, '@deepseek-ai', 'dsh-session-store', 'package.json'))) {
      return cand;
    }
  }
  return null;
}

function discoverSiblingCompactionPlugin() {
  const siblingRoot = path.resolve(BENCHMARKS_ROOT, '..');
  if (!fs.existsSync(siblingRoot)) return null;
  for (const ent of fs.readdirSync(siblingRoot, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.name === path.basename(BENCHMARKS_ROOT)) continue;
    const dir = path.join(siblingRoot, ent.name);
    const pkgPath = path.join(dir, 'package.json');
    if (!fs.existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg?.engines?.dsh && (pkg?.exports?.['./dsh'] || pkg?.exports?.['./engine'])) {
        return dir;
      }
    } catch {}
  }
  return null;
}

test('real 0.3.0-alpha.1 host runtime: createDshSession, DshBasicAdapter & DshPluginAdapter work without getState errors', async (t) => {
  const hostPath = discoverLocalRuntime030();
  if (!hostPath) {
    t.skip('No local 0.3.0-alpha.1 host runtime found on disk');
    return;
  }

  const host = await loadHostModules(hostPath);
  const modelSpec = { id: 'm1', model: 'mock-model', contextWindow: 40000 };
  const session = createBenchSession(host, {
    benchId: 'P0',
    taskId: 'real-030-session',
    modelSpec,
    maxTokens: 4096,
    systemPrompt: 'System prompt.',
    customTools: [{ name: 'read_log', description: 'Read log', parameters: { type: 'object', properties: {} } }],
  });

  assert.equal(session.requestHeader()?.config?.model, 'mock-model');
  assert.equal(session.requestContext(), undefined);
  session.append('request/context', { provider: 'bench', model: 'mock-model', route: 'primary' });
  assert.deepEqual(session.requestContext(), { provider: 'bench', model: 'mock-model', route: 'primary' });
  assert.equal(session.toolHistory()?.tools?.[0]?.name, 'read_log');

  const big = 'Smoke payload line alpha beta gamma delta epsilon zeta eta theta. '.repeat(80);
  for (let turn = 1; turn <= 6; turn++) {
    appendSyntheticTurn(session, {
      turn,
      userText: `Turn ${turn}: ${big}`,
      toolCalls: [{ name: 'read_log', arguments: { file: `a${turn}.log` }, result: big }],
      assistantText: `Turn ${turn} complete.`,
      modelSpec,
    });
  }
  session.append('turn/start', { turn: 7 });
  session.append('user/message', {
    id: 'u-7',
    role: 'user',
    content: [{ type: 'text', text: 'Continue.' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' });

  const llmCtxObj = {
    async resolveModelInfo() {
      return { context: { contextWindow: 10000 }, defaultMaxTokens: 1024 };
    },
    async *stream() {
      yield { type: 'text-delta', index: 0, text: 'Mock 0.3.0-alpha.1 summary.' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };

  const basic = new DshBasicAdapter({ id: 'dsh-basic', adapter: 'dsh-basic' });
  await basic.mount({
    host,
    session,
    modelSpec: { id: 'm1', model: 'mock-model', contextWindow: 10000 },
    effectiveWindow: 10000,
    maxTokens: 1024,
    thresholdRatio: 0.20,
    retainRatio: 0.05,
    llmCtxObj,
  });
  const basicRes = await basic.compactIfNeeded(
    {
      session,
      agentObj: () => ({
        session,
        options: { provider: 'bench', model: 'mock-model' },
        runMaintenance: (fn) => fn(new AbortController().signal),
      }),
    },
    'pressure',
    new AbortController().signal,
  );
  assert.equal(basicRes.compacted, true);
  await basic.dispose();

  // Verify DshPluginAdapter loading a sibling DSH compaction plugin (in isolated subprocess for lock isolation)
  const siblingPluginDir = discoverSiblingCompactionPlugin();
  assert.equal(typeof DshPluginAdapter, 'function');
  if (siblingPluginDir) {
    const tmpScratch = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-sib-030-'));
    try {
      const wireUrl = pathToFileURL(path.join(BENCHMARKS_ROOT, 'lib', 'openai-wire.mjs')).href;
      const runnerUrl = pathToFileURL(path.join(BENCHMARKS_ROOT, 'lib', 'session-runner.mjs')).href;
      const pluginAdapterUrl = pathToFileURL(path.join(BENCHMARKS_ROOT, 'adapters', 'dsh-plugin.mjs')).href;
      const subScript = `
        import assert from 'node:assert/strict';
        import { loadHostModules } from ${JSON.stringify(wireUrl)};
        import { appendSyntheticTurn, createBenchSession } from ${JSON.stringify(runnerUrl)};
        import { DshPluginAdapter } from ${JSON.stringify(pluginAdapterUrl)};

        const [hostPath, pluginEntry, scratchDir] = process.argv.slice(1);
        const host = await loadHostModules(hostPath);
        const modelSpec = { id: 'm1', model: 'mock-model', contextWindow: 40000 };
        const session = createBenchSession(host, {
          benchId: 'P0',
          taskId: 'plugin-030',
          modelSpec,
          maxTokens: 4096,
          systemPrompt: 'System prompt.',
        });
        const filler = 'Smoke payload line alpha beta gamma delta epsilon zeta eta theta. '.repeat(35);
        for (let t = 1; t <= 8; t++) {
          appendSyntheticTurn(session, {
            turn: t,
            userText: 'Turn ' + t + ': ' + filler,
            toolCalls: [{ name: 'read_log', arguments: { file: 'a' + t + '.log' }, result: filler }],
            assistantText: 'Turn ' + t + ' complete.',
            modelSpec,
          });
        }
        session.append('turn/start', { turn: 9 });
        session.append('user/message', {
          id: 'u-9',
          role: 'user',
          content: [{ type: 'text', text: 'Continue.' }],
          source: { kind: 'user' },
        }, { surfaceOp: 'append' });

        const llmCtxObj = {
          async resolveModelInfo() {
            return { context: { contextWindow: 40000 }, defaultMaxTokens: 4096 };
          },
          async *stream() {
            yield {
              type: 'text-delta',
              index: 0,
              text: [
                '## 1. Active Constraints and Parameters',
                '- Keep system constraints.',
                '## 2. Verified State and Artifacts',
                '- Turns 1-8 processed.',
                '## 3. Decisions, Open Issues and Next',
                '- Continue with turn 9.',
                '## 4. Verbatim User Anchors',
                '- Continue.',
              ].join('\\n'),
            };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        };

        const adapter = new DshPluginAdapter({ id: 'sibling-plugin', adapter: 'dsh-plugin', entry: pluginEntry });
        const mounted = await adapter.mount({
          host,
          session,
          scratchDir,
          modelSpec,
          effectiveWindow: 40000,
          maxTokens: 4096,
          thresholdRatio: 0.14,
          retainRatio: 0.03,
          llmCtxObj,
          redact: (s) => s,
          diagnostics: [],
          agentObj: () => ({
            session,
            options: { provider: 'bench', model: 'mock-model' },
            runMaintenance: (fn) => fn(new AbortController().signal),
          }),
        });
        const comp = await adapter.compactIfNeeded(
          {
            session,
            agentObj: () => ({
              session,
              options: { provider: 'bench', model: 'mock-model' },
              runMaintenance: (fn) => fn(new AbortController().signal),
            }),
          },
          'pressure',
          new AbortController().signal,
        );
        await adapter.dispose();
        console.log(JSON.stringify({ thresholdTokens: mounted.thresholdTokens, compacted: comp.compacted }));
      `;
      const out = await new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--input-type=module', '-e', subScript, hostPath, siblingPluginDir, tmpScratch],
          { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => { stdout += d.toString(); });
        child.stderr.on('data', (d) => { stderr += d.toString(); });
        child.on('close', (code) => {
          if (code !== 0) reject(new Error(`plugin 0.3.0-alpha.1 subprocess exited ${code}: ${stderr}`));
          else resolve(JSON.parse(stdout.trim()));
        });
      });
      assert.equal(out.compacted, true);
      assert.ok(out.thresholdTokens > 0);
    } finally {
      fs.rmSync(tmpScratch, { recursive: true, force: true });
    }
  }
});
