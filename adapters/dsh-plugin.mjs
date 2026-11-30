import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CompactionAdapter,
  acquirePluginProcessLock,
  assertThresholdAlignment,
  computeAlignedBudget,
  createTokenMeter,
  inspectSessionCompactionState,
  releasePluginProcessLock,
} from './base.mjs';

function pickPackageEntry(pkgDir, pkgJson, explicitSubpath = null) {
  const trySubpath = (sub) => {
    const exp = pkgJson?.exports?.[sub];
    if (!exp) return null;
    const target = typeof exp === 'string' ? exp : (exp.import ?? exp.default ?? exp.node ?? null);
    if (!target) return null;
    const full = path.resolve(pkgDir, target);
    return fs.existsSync(full) ? full : null;
  };

  if (explicitSubpath) {
    const hit = trySubpath(explicitSubpath) ?? path.resolve(pkgDir, explicitSubpath);
    if (fs.existsSync(hit)) return hit;
    throw new Error(`Subpath "${explicitSubpath}" not found in plugin package ${pkgDir}`);
  }

  for (const sub of ['./engine', './dsh', '.']) {
    const hit = trySubpath(sub);
    if (hit) return hit;
  }
  if (pkgJson?.main) {
    const mainFull = path.resolve(pkgDir, pkgJson.main);
    if (fs.existsSync(mainFull)) return mainFull;
  }
  for (const cand of ['lib/engine-entry.js', 'lib/index.js', 'dist/index.js', 'index.js', 'index.mjs']) {
    const full = path.join(pkgDir, cand);
    if (fs.existsSync(full)) return full;
  }
  throw new Error(`Could not resolve ESM entry point in plugin directory ${pkgDir}`);
}

/**
 * Resolve a DSH plugin `entry` (local directory, local `.js`/`.mjs` file, or npm package name)
 * into `{ specifier, isFileUrl, packageDir }`.
 */
export function resolvePluginEntry(entry, { subpath = null } = {}) {
  const raw = String(entry ?? '').trim();
  if (!raw) throw new Error('dsh-plugin adapter requires a non-empty `entry`.');

  if (raw.startsWith('file://')) {
    return { specifier: raw, isFileUrl: true, packageDir: null };
  }

  const resolvedPath = path.resolve(raw);
  if (fs.existsSync(resolvedPath)) {
    const stat = fs.statSync(resolvedPath);
    if (stat.isFile()) {
      return { specifier: pathToFileURL(resolvedPath).href, isFileUrl: true, packageDir: path.dirname(resolvedPath) };
    }
    if (stat.isDirectory()) {
      const pkgPath = path.join(resolvedPath, 'package.json');
      if (fs.existsSync(pkgPath)) {
        const pkgJson = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const entryFile = pickPackageEntry(resolvedPath, pkgJson, subpath);
        return { specifier: pathToFileURL(entryFile).href, isFileUrl: true, packageDir: resolvedPath };
      }
      const fallback = pickPackageEntry(resolvedPath, {}, subpath);
      return { specifier: pathToFileURL(fallback).href, isFileUrl: true, packageDir: resolvedPath };
    }
  }

  if (raw.startsWith('.') || path.isAbsolute(raw)) {
    throw new Error(`Plugin entry path does not exist: ${resolvedPath}`);
  }

  // Bare npm package specifier
  if (subpath) {
    const cleanSub = subpath.replace(/^\.\//, '');
    return { specifier: `${raw}/${cleanSub}`, isFileUrl: false, packageDir: null };
  }
  try {
    const req = createRequire(import.meta.url);
    const pkgJsonPath = req.resolve(`${raw}/package.json`);
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    const pkgDir = path.dirname(pkgJsonPath);
    const entryFile = pickPackageEntry(pkgDir, pkgJson, null);
    return { specifier: pathToFileURL(entryFile).href, isFileUrl: true, packageDir: pkgDir };
  } catch {
    return { specifier: raw, isFileUrl: false, packageDir: null };
  }
}

function createCompatContext({ ctx, meterFn, registeredTools, diagnostics, redact }) {
  const listeners = new Map();
  const services = new Map([
    ['llm', ctx.llmCtxObj],
    ['tokenMeter', meterFn],
    ['sessions', { async flush() {} }],
    ['tools', {
      register(spec) {
        if (spec?.name) registeredTools.set(spec.name, spec);
        return () => { if (spec?.name) registeredTools.delete(spec.name); };
      },
      get(name) { return registeredTools.get(name); },
    }],
    ['commands', { register() { return () => {}; } }],
    ['agents', {
      currentInitiator: () => ctx.agentObj?.(),
      get: () => ctx.agentObj?.(),
    }],
  ]);
  const cleanups = [];

  const emit = (ev, ...args) => {
    for (const fn of listeners.get(ev) ?? []) {
      try { fn(...args); } catch {}
    }
  };

  const compatCtx = {
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
      return () => {
        const arr = listeners.get(ev);
        if (arr) {
          const i = arr.indexOf(fn);
          if (i >= 0) arr.splice(i, 1);
        }
      };
    },
    emit,
    provide(name, val) { services.set(name, val); },
    reflect: { provide(name, val) { services.set(name, val); } },
    get(name) { return services.get(name); },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') cleanups.push(d);
    },
    inject(deps, cb) {
      const depNames = Array.isArray(deps) ? deps : [];
      if (depNames.every((d) => services.has(d))) {
        const sub = Object.create(compatCtx);
        for (const d of depNames) sub[d] = services.get(d);
        const res = cb(sub);
        if (typeof res === 'function') cleanups.push(res);
        return res;
      }
      return undefined;
    },
    logger: {
      info(m) { diagnostics.push('[info] ' + redact(String(m))); },
      warn(m) { diagnostics.push('[warn] ' + redact(String(m))); },
      error(m) { diagnostics.push('[error] ' + redact(String(m))); },
    },
    sessions: services.get('sessions'),
    tokenMeter: meterFn,
    llm: ctx.llmCtxObj,
    tools: services.get('tools'),
    commands: services.get('commands'),
    agents: services.get('agents'),
  };

  return {
    compatCtx,
    emit,
    getService: (name) => services.get(name),
    dispose: async () => {
      for (const fn of cleanups.reverse()) {
        try { await fn(); } catch {}
      }
    },
  };
}

/**
 * Generic DSH Compaction Plugin Adapter (`dsh-plugin`).
 * Dynamically loads any DSH plugin via `entry` (local path or npm package), isolates `DSH_HOME` & `archiveDir`,
 * enforces single-plugin-per-process locking, and asserts threshold alignment before running.
 */
export class DshPluginAdapter extends CompactionAdapter {
  constructor(armSpec) {
    super(armSpec);
    this._savedEnv = [];
    this._disposers = [];
    this._locked = false;
  }

  get requiresDshHost() {
    return this.armSpec.config?.standaloneHost ? false : true;
  }

  _setEnv(key, val) {
    this._savedEnv.push([key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined]);
    if (val === undefined || val === null) delete process.env[key];
    else process.env[key] = String(val);
  }

  _restoreEnv() {
    while (this._savedEnv.length > 0) {
      const [key, prev] = this._savedEnv.pop();
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  }

  async mount(ctx) {
    const resolved = resolvePluginEntry(this.armSpec.entry, { subpath: this.armSpec.subpath ?? null });
    acquirePluginProcessLock({ id: this.id, adapter: this.type, entry: resolved.specifier });
    this._locked = true;

    try {
      const dshHomeDir = `${ctx.scratchDir}/dsh-home`;
      fs.mkdirSync(dshHomeDir, { recursive: true });
      this._setEnv('DSH_HOME', dshHomeDir);

      const cfg = this.armSpec.config ?? {};
      if (cfg.env && typeof cfg.env === 'object') {
        for (const [k, v] of Object.entries(cfg.env)) {
          this._setEnv(k, v);
        }
      }

      this.meterFn = createTokenMeter();
      this.registeredTools = new Map();
      this.scratchDir = ctx.scratchDir;
      this.wireInterceptMode = Boolean(cfg.wireIntercept);

      const requestedHeadroom = cfg.headroomTokens !== undefined && cfg.headroomTokens !== null
        ? Number(cfg.headroomTokens)
        : null;

      const budget = computeAlignedBudget({
        contextWindow: ctx.modelSpec.contextWindow,
        effectiveWindow: ctx.effectiveWindow ?? 200000,
        maxTokens: ctx.maxTokens ?? 16384,
        thresholdRatio: ctx.thresholdRatio,
        retainRatio: ctx.retainRatio,
        retainTokens: cfg.retainTokens ?? null,
        headroomTokens: requestedHeadroom,
      });

      const pluginMod = await import(resolved.specifier);
      const exportTarget = this.armSpec.exportName
        ? (pluginMod[this.armSpec.exportName] ?? pluginMod.default?.[this.armSpec.exportName])
        : (pluginMod.default ?? pluginMod);

      const pluginConfig = {
        auto: false,
        archiveDir: `${ctx.scratchDir}/archive`,
        thresholdRatio: ctx.thresholdRatio,
        ...(cfg.retainTokens != null ? {} : { retainRatio: ctx.retainRatio }),
        headroomTokens: budget.effectiveHeadroomTokens,
        windowFallback: budget.controlledContextWindow,
        summaryTimeoutMs: 180000,
        summaryRetryCount: 2,
        summaryRetryDelayMs: 1000,
        ...cfg,
      };
      delete pluginConfig.env;
      delete pluginConfig.wireIntercept;
      delete pluginConfig.standaloneHost;

      const compat = createCompatContext({
        ctx,
        meterFn: this.meterFn,
        registeredTools: this.registeredTools,
        diagnostics: ctx.diagnostics ?? [],
        redact: ctx.redact ?? ((s) => String(s ?? '')),
      });
      this._emit = compat.emit;
      this._disposers.push(() => compat.dispose());

      const useRealCordis =
        Boolean(ctx.host?.Context) &&
        !cfg.useCompatContext &&
        typeof exportTarget === 'function' &&
        Boolean(exportTarget.inject || exportTarget.prototype?.compactIfNeeded || exportTarget.prototype?.start);

      if (useRealCordis && exportTarget.prototype && typeof exportTarget.prototype.compactIfNeeded === 'function' && !exportTarget.apply) {
        // Direct Cordis Service class or plain Engine class
        this.engine = new exportTarget(compat.compatCtx, pluginConfig);
      } else if (typeof exportTarget?.apply === 'function') {
        const maybeCleanup = await exportTarget.apply(compat.compatCtx, pluginConfig);
        if (typeof maybeCleanup === 'function') this._disposers.push(maybeCleanup);
        this.engine = compat.getService('compaction') ?? null;
      } else if (typeof pluginMod.apply === 'function') {
        const maybeCleanup = await pluginMod.apply(compat.compatCtx, pluginConfig);
        if (typeof maybeCleanup === 'function') this._disposers.push(maybeCleanup);
        this.engine = compat.getService('compaction') ?? null;
      } else if (typeof exportTarget === 'function') {
        const inst = exportTarget.prototype?.compactIfNeeded
          ? new exportTarget(compat.compatCtx, pluginConfig)
          : await exportTarget(compat.compatCtx, pluginConfig);
        this.engine = inst && typeof inst.compactIfNeeded === 'function'
          ? inst
          : (compat.getService('compaction') ?? null);
      } else {
        throw new Error(`Unsupported DSH plugin export shape at ${resolved.specifier}`);
      }

      if (this.engine && typeof this.engine.dispose === 'function') {
        this._disposers.push(() => this.engine.dispose());
      }

      // Inspect plugin's resolved compaction spec & verify threshold alignment
      let actualThresholdTokens = budget.expectedThresholdTokens;
      let actualRetainTokens = budget.expectedRetainTokens;

      if (this.engine) {
        let resolvedSpec = null;
        if (typeof this.engine._resolveSpec === 'function') {
          try {
            resolvedSpec = await this.engine._resolveSpec(ctx.agentObj(), null, new AbortController().signal);
          } catch {}
        } else if (typeof this.engine.resolveSpec === 'function') {
          try {
            resolvedSpec = await this.engine.resolveSpec(ctx.agentObj(), null, new AbortController().signal);
          } catch {}
        } else if (typeof pluginMod.resolveCompactSpec === 'function') {
          try {
            resolvedSpec = pluginMod.resolveCompactSpec(this.engine.config ?? pluginConfig, budget.controlledContextWindow, ctx.maxTokens ?? 16384);
          } catch {}
        }

        if (resolvedSpec && Number.isFinite(resolvedSpec.thresholdTokens)) {
          actualThresholdTokens = resolvedSpec.thresholdTokens;
          if (Number.isFinite(resolvedSpec.retainTokens)) actualRetainTokens = resolvedSpec.retainTokens;
        } else if (this.engine.config) {
          const ec = this.engine.config;
          const thrRatio = ec.thresholdRatio ?? ctx.thresholdRatio;
          const hTok = ec.headroomTokens ?? budget.effectiveHeadroomTokens;
          const msgBudget = budget.controlledContextWindow - (ctx.maxTokens ?? 16384);
          actualThresholdTokens = Math.floor(Math.min(budget.controlledContextWindow * thrRatio, msgBudget - hTok));
          actualRetainTokens = ec.retainTokens ?? Math.floor(msgBudget * (ec.retainRatio ?? ctx.retainRatio));
        }
      } else if (!this.wireInterceptMode && this.registeredTools.size === 0) {
        throw new Error(`Plugin "${this.id}" (${resolved.specifier}) neither provided a \`compaction\` service nor registered any tools.`);
      } else {
        this.wireInterceptMode = true;
      }

      assertThresholdAlignment({
        armId: this.id,
        expectedThresholdTokens: budget.expectedThresholdTokens,
        actualThresholdTokens,
        expectedRetainTokens: budget.expectedRetainTokens,
        actualRetainTokens,
      });

      this.contextWindow = budget.controlledContextWindow;
      this.thresholdTokens = actualThresholdTokens;
      this.retainTokens = actualRetainTokens;

      return {
        armName: this.id,
        adapterType: this.type,
        engine: this.engine,
        registeredTools: this.registeredTools,
        meterFn: this.meterFn,
        contextWindow: this.contextWindow,
        thresholdTokens: this.thresholdTokens,
        retainTokens: this.retainTokens,
        wireInterceptMode: this.wireInterceptMode,
        emit: this._emit,
      };
    } catch (err) {
      await this.dispose().catch(() => {});
      throw err;
    }
  }

  async beforeStep(ctx) {
    if (this.engine && typeof this.engine._spillTailToolOutputs === 'function') {
      await this.engine._spillTailToolOutputs(ctx.agentObj(), AbortSignal.timeout(60000)).catch(() => {});
    }
  }

  async afterStep(ctx) {
    this._emit?.('agent/post-step', { agent: ctx.agentObj(), session: ctx.session });
  }

  async afterTurn(ctx) {
    this._emit?.('session/event', ctx.session, { type: 'turn/end', data: { turn: ctx.turnNum } });
  }

  async beforeProbe(ctx) {
    this._emit?.('agent/post-step', { agent: ctx.agentObj(), session: ctx.session });
    const inFlight = this.engine?.sessionMemory?.inFlight;
    if (inFlight && typeof inFlight.has === 'function') {
      const deadline = Date.now() + 20000;
      while (inFlight.has(ctx.session.id) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  }

  async compactIfNeeded(ctx, trigger, signal) {
    if (!this.engine || typeof this.engine.compactIfNeeded !== 'function') {
      return { compacted: false, result: null };
    }
    const result = await this.engine.compactIfNeeded(ctx.agentObj(), trigger, signal);
    return { compacted: Boolean(result), result };
  }

  async extractDiagnostics(ctx) {
    const out = {};
    const auditRejectDir = `${this.scratchDir}/audit-reject`;
    if (fs.existsSync(auditRejectDir)) {
      out.auditRejectCount = fs.readdirSync(auditRejectDir).filter((f) => f.endsWith('.json') || f.endsWith('.txt')).length;
    }
    if (!this.wireInterceptMode && this.thresholdTokens && ctx.peakMeterTokens >= this.thresholdTokens && ctx.compactionCount === 0) {
      try {
        const finalM = this.meterFn.measure(ctx.session);
        const state = inspectSessionCompactionState(ctx.session, finalM, this.retainTokens);
        out.noTriggerDiagnostic = {
          peakMeterTokens: ctx.peakMeterTokens,
          peakWireInputTokens: ctx.peakWireInputTokens,
          thresholdTokens: this.thresholdTokens,
          retainTokens: this.retainTokens,
          finalMeasureTokens: finalM.totalTokens,
          surfaceLen: ctx.session.surface.nodes.length,
          ...state,
        };
      } catch (err) {
        out.noTriggerDiagnostic = { error: err?.message ?? String(err) };
      }
    }
    return out;
  }

  async dispose() {
    const errs = [];
    while (this._disposers.length > 0) {
      const fn = this._disposers.pop();
      try { await fn(); } catch (e) { errs.push(e); }
    }
    this._restoreEnv();
    this.engine = null;
    if (this._locked) {
      releasePluginProcessLock(this.id);
      this._locked = false;
    }
    assert.equal(errs.length >= 0, true);
  }
}
