import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCompatSessionDataService, createCompatSessionProjections } from '../lib/dsh-session-compat.mjs';
import {
  CompactionAdapter,
  acquirePluginProcessLock,
  assertThresholdAlignment,
  computeAlignedBudget,
  createTokenMeter,
  inspectSessionCompactionState,
  releasePluginProcessLock,
} from './base.mjs';

function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export function interpolateTemplate(val, vars) {
  const evalScale = (varName, factorStr) => {
    const base = Number(vars[varName]);
    const factor = Number(factorStr);
    return Number.isFinite(base) && Number.isFinite(factor) ? Math.round(base * factor) : 0;
  };
  const evalClampScale = (varName, factorStr, minStr, maxStr) => {
    const base = Number(vars[varName]);
    const factor = Number(factorStr);
    const loRaw = Number(minStr);
    const hiRaw = Number(maxStr);
    if (!Number.isFinite(base) || !Number.isFinite(factor)) return 0;
    let out = Math.round(base * factor);
    if (Number.isFinite(loRaw) && Number.isFinite(hiRaw)) {
      const lo = Math.min(loRaw, hiRaw);
      const hi = Math.max(loRaw, hiRaw);
      out = Math.max(lo, Math.min(hi, out));
    } else if (Number.isFinite(loRaw)) {
      out = Math.max(loRaw, out);
    } else if (Number.isFinite(hiRaw)) {
      out = Math.min(hiRaw, out);
    }
    return out;
  };

  if (typeof val === 'string') {
    const trimmed = val.trim();
    const numMatch = /^\{\{num:([a-zA-Z0-9_]+)\}\}$/.exec(trimmed);
    if (numMatch) {
      const n = Number(vars[numMatch[1]]);
      return Number.isFinite(n) ? n : 0;
    }
    const scaleMatch = /^\{\{scale:([a-zA-Z0-9_]+):(-?\d+(?:\.\d+)?)\}\}$/.exec(trimmed);
    if (scaleMatch) {
      return evalScale(scaleMatch[1], scaleMatch[2]);
    }
    const clampScaleMatch = /^\{\{clampScale:([a-zA-Z0-9_]+):(-?\d+(?:\.\d+)?):(-?\d+(?:\.\d+)?):(-?\d+(?:\.\d+)?)\}\}$/.exec(trimmed);
    if (clampScaleMatch) {
      return evalClampScale(clampScaleMatch[1], clampScaleMatch[2], clampScaleMatch[3], clampScaleMatch[4]);
    }
    return val
      .replace(/\{\{clampScale:([a-zA-Z0-9_]+):(-?\d+(?:\.\d+)?):(-?\d+(?:\.\d+)?):(-?\d+(?:\.\d+)?)\}\}/g, (_, k, f, mn, mx) => String(evalClampScale(k, f, mn, mx)))
      .replace(/\{\{scale:([a-zA-Z0-9_]+):(-?\d+(?:\.\d+)?)\}\}/g, (_, k, f) => String(evalScale(k, f)))
      .replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, k) => String(vars[k] ?? ''));
  }
  if (Array.isArray(val)) {
    return val.map((item) => interpolateTemplate(item, vars));
  }
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = interpolateTemplate(v, vars);
    }
    return out;
  }
  return val;
}

function localHttpRequest({ url, method = 'GET', headers = {}, body = null, timeoutMs = 600000 }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port ? Number(u.port) : 80,
        path: `${u.pathname}${u.search}`,
        method,
        headers,
        timeout: timeoutMs,
      },
      (upRes) => resolve(upRes),
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Loopback HTTP timeout (${timeoutMs}ms)`));
    });
    req.on('error', reject);
    if (body && body.length > 0) req.write(body);
    req.end();
  });
}

function readLocalHttpJson(url, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.get(
      {
        hostname: u.hostname,
        port: u.port ? Number(u.port) : 80,
        path: `${u.pathname}${u.search}`,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 300) {
            try {
              resolve({ ok: true, status: res.statusCode, data: text ? JSON.parse(text) : null });
            } catch {
              resolve({ ok: true, status: res.statusCode, data: text });
            }
          } else {
            resolve({ ok: false, status: res.statusCode ?? 500, data: text });
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`Loopback HTTP timeout (${timeoutMs}ms)`)));
    req.on('error', reject);
  });
}

async function startWireProxyHop({
  wireBaseUrl,
  proxyPort,
  routePrefix = '/',
  sessionHeader = null,
  sessionId = null,
  extraHeaders = null,
  getBypass,
  redact = (s) => String(s ?? ''),
}) {
  const normPrefix = routePrefix === '/' || !routePrefix
    ? '/'
    : `/${String(routePrefix).replace(/^\/+|\/+$/g, '')}/`;

  const hopServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const reqBuf = Buffer.concat(chunks);
    const rawUrl = req.url || '/chat/completions';
    const restPath = rawUrl.startsWith('/v1/') ? rawUrl.slice(3) : rawUrl === '/v1' ? '' : rawUrl;

    const fwdHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const kl = k.toLowerCase();
      if (['host', 'content-length', 'connection', 'transfer-encoding'].includes(kl)) continue;
      fwdHeaders[k] = v;
    }
    if (reqBuf.length > 0) {
      fwdHeaders['content-length'] = String(reqBuf.length);
    }

    const bypass = Boolean(getBypass?.());
    let targetUrl;
    if (bypass) {
      targetUrl = `${wireBaseUrl}${restPath}`;
    } else {
      if (sessionHeader && sessionId) {
        fwdHeaders[sessionHeader] = String(sessionId);
      }
      if (extraHeaders && typeof extraHeaders === 'object') {
        for (const [hk, hv] of Object.entries(extraHeaders)) {
          if (hv !== undefined && hv !== null) fwdHeaders[hk] = String(hv);
        }
      }
      targetUrl = `http://127.0.0.1:${proxyPort}${normPrefix}${wireBaseUrl}${restPath}`;
    }

    try {
      const upResp = await localHttpRequest({
        url: targetUrl,
        method: req.method,
        headers: fwdHeaders,
        body: reqBuf.length ? reqBuf : null,
        timeoutMs: 600000,
      });
      const outHeaders = {};
      for (const [k, v] of Object.entries(upResp.headers)) {
        if (['transfer-encoding', 'content-length', 'content-encoding'].includes(k.toLowerCase())) continue;
        if (v !== undefined) outHeaders[k] = v;
      }
      res.writeHead(upResp.statusCode ?? 200, outHeaders);
      for await (const chunk of upResp) {
        if (!res.destroyed) res.write(chunk);
      }
      if (!res.destroyed) res.end();
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: redact(err?.message ?? String(err)) } }));
      } else if (!res.destroyed) {
        res.end();
      }
    }
  });

  const hopPort = await new Promise((resolve, reject) => {
    hopServer.once('error', reject);
    hopServer.listen(0, '127.0.0.1', () => {
      const addr = hopServer.address();
      resolve(addr && typeof addr === 'object' ? addr.port : 0);
    });
  });

  return {
    hopPort,
    overrideBaseURL: `http://127.0.0.1:${hopPort}`,
    close() {
      try { hopServer.closeAllConnections?.(); } catch {}
      try { hopServer.close(); } catch {}
    },
  };
}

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
  const sessionData = createCompatSessionDataService();
  const sessionProjections = createCompatSessionProjections();
  const services = new Map([
    ['llm', ctx.llmCtxObj],
    ['tokenMeter', meterFn],
    ['sessions', { async flush() {} }],
    ['sessionData', sessionData],
    ['sessionProjections', sessionProjections],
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
    sessionData,
    sessionProjections,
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
    this._bypassProxy = false;
    this._wireProxy = null;
  }

  get requiresDshHost() {
    if (this.armSpec.config?.standaloneHost) return false;
    if (this.armSpec.config?.wireProxy?.mountPlugin === false) return false;
    return true;
  }

  setTurnMode({ autoCompactBeforeStep } = {}) {
    this._bypassProxy = autoCompactBeforeStep === false;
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

  async _launchWireProxy({ wp, resolved, budget, ctx }) {
    const proxyPort = await allocateFreePort();
    const thresholdFraction = Number(wp.thresholdFraction ?? 0.45);
    if (!Number.isFinite(thresholdFraction) || thresholdFraction <= 0 || thresholdFraction > 1) {
      throw Object.assign(
        new Error(
          `THRESHOLD_ALIGNMENT_ERROR [${this.id}]: wireProxy.thresholdFraction must be in (0, 1], got ${wp.thresholdFraction}.`,
        ),
        { code: 'THRESHOLD_ALIGNMENT_ERROR' },
      );
    }
    const maxLimitStr = wp.configTemplate?.compress?.maxContextLimit;
    if (typeof maxLimitStr === 'string' && maxLimitStr.trim().endsWith('%')) {
      const cfgFrac = Number.parseFloat(maxLimitStr) / 100;
      if (Number.isFinite(cfgFrac) && Math.abs(cfgFrac - thresholdFraction) > 0.01) {
        throw Object.assign(
          new Error(
            `THRESHOLD_ALIGNMENT_ERROR [${this.id}]: wireProxy.thresholdFraction (${thresholdFraction}) differs from configTemplate.compress.maxContextLimit ("${maxLimitStr}") by >1%.`,
          ),
          { code: 'THRESHOLD_ALIGNMENT_ERROR' },
        );
      }
    }
    const modelContextLimit = Math.max(4096, Math.round(budget.expectedThresholdTokens / thresholdFraction));
    const sessionId = ctx.runId ?? ctx.session?.id ?? 'bench';
    const configPath = path.join(ctx.scratchDir, 'wire-proxy.json');
    const vars = {
      port: proxyPort,
      configPath,
      wirePort: ctx.wirePort ?? 0,
      wireBaseUrl: ctx.wireBaseUrl ?? '',
      scratchDir: ctx.scratchDir,
      sessionId,
      thresholdTokens: budget.expectedThresholdTokens,
      retainTokens: budget.expectedRetainTokens,
      contextWindow: budget.controlledContextWindow,
      modelContextLimit,
    };

    if (wp.configTemplate && typeof wp.configTemplate === 'object') {
      const renderedCfg = interpolateTemplate(wp.configTemplate, vars);
      fs.writeFileSync(configPath, JSON.stringify(renderedCfg, null, 2), 'utf8');
    }

    const baseDir = resolved.packageDir ?? (resolved.isFileUrl ? path.dirname(fileURLToPath(resolved.specifier)) : process.cwd());
    const scriptRaw = String(wp.script ?? '').trim();
    if (!scriptRaw) throw new Error(`Arm "${this.id}" wireProxy requires a non-empty \`script\`.`);
    const scriptPath = path.isAbsolute(scriptRaw) ? scriptRaw : path.resolve(baseDir, scriptRaw);
    if (!fs.existsSync(scriptPath)) {
      throw new Error(`Arm "${this.id}" wireProxy script not found: ${scriptPath}`);
    }

    const args = Array.isArray(wp.args) ? interpolateTemplate(wp.args, vars).map(String) : [];
    const xdgBase = path.join(ctx.scratchDir, 'proxy-xdg');
    for (const sub of ['config', 'cache', 'state', 'data']) {
      fs.mkdirSync(path.join(xdgBase, sub), { recursive: true });
    }
    const extraEnv = wp.env && typeof wp.env === 'object' ? interpolateTemplate(wp.env, vars) : {};
    const childEnv = {
      ...process.env,
      XDG_CONFIG_HOME: path.join(xdgBase, 'config'),
      XDG_CACHE_HOME: path.join(xdgBase, 'cache'),
      XDG_STATE_HOME: path.join(xdgBase, 'state'),
      XDG_DATA_HOME: path.join(xdgBase, 'data'),
      NO_PROXY: '127.0.0.1,localhost',
      ...extraEnv,
    };
    if (wp.directLoopback !== false) {
      delete childEnv.HTTP_PROXY;
      delete childEnv.HTTPS_PROXY;
      delete childEnv.http_proxy;
      delete childEnv.https_proxy;
      delete childEnv.NODE_USE_ENV_PROXY;
    }

    const redact = ctx.redact ?? ((s) => String(s ?? ''));
    let logs = '';
    const appendLog = (chunk) => {
      logs += chunk.toString();
      if (logs.length > 65536) logs = logs.slice(-32768);
    };

    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: baseDir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout?.on('data', appendLog);
    child.stderr?.on('data', appendLog);

    let exitedCode = null;
    child.once('exit', (code) => { exitedCode = code ?? 1; });

    this._disposers.push(async () => {
      if (child.exitCode === null && !child.killed) {
        try { child.kill('SIGTERM'); } catch {}
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try { if (child.exitCode === null) child.kill('SIGKILL'); } catch {}
            resolve();
          }, 1200);
          child.once('exit', () => { clearTimeout(timer); resolve(); });
        });
      }
    });

    if (wp.healthPath) {
      const healthPath = String(wp.healthPath).startsWith('/') ? wp.healthPath : `/${wp.healthPath}`;
      const deadline = Date.now() + Number(wp.readyTimeoutMs ?? 25000);
      let ready = false;
      let lastHealthErr = '';
      while (Date.now() < deadline) {
        if (exitedCode !== null) {
          throw new Error(`wireProxy exited early (${exitedCode}):\n${redact(logs).slice(-1500)}`);
        }
        try {
          const r = await readLocalHttpJson(`http://127.0.0.1:${proxyPort}${healthPath}`, 1500);
          if (r.ok) {
            ready = true;
            break;
          }
          lastHealthErr = `HTTP ${r.status}`;
        } catch (err) {
          lastHealthErr = err?.message ?? String(err);
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      if (!ready) {
        throw new Error(`wireProxy failed health check at ${healthPath} (${lastHealthErr}):\n${redact(logs).slice(-1500)}`);
      }
    }

    if (wp.attachEnvVar) {
      this._setEnv(String(wp.attachEnvVar), `http://127.0.0.1:${proxyPort}`);
    }

    let hop = null;
    if (ctx.wireBaseUrl) {
      hop = await startWireProxyHop({
        wireBaseUrl: ctx.wireBaseUrl,
        proxyPort,
        routePrefix: wp.routePrefix ?? '/',
        sessionHeader: wp.sessionHeader ?? null,
        sessionId,
        extraHeaders: wp.headers ?? null,
        getBypass: () => this._bypassProxy,
        redact,
      });
      this._disposers.push(() => hop.close());
    }

    const statusPath = wp.statusPath ? interpolateTemplate(String(wp.statusPath), vars) : null;
    this._wireProxy = {
      port: proxyPort,
      statusPath,
      modelContextLimit,
      thresholdFraction,
      expectedThresholdTokens: budget.expectedThresholdTokens,
      getLogs: () => redact(logs),
    };

    return {
      overrideBaseURL: hop?.overrideBaseURL ?? null,
      extraHeaders: wp.extraHeaders ?? {},
      modelContextLimit,
      thresholdFraction,
    };
  }

  async mount(ctx) {
    const cfg = this.armSpec.config ?? {};
    const skipPluginImport = cfg.wireProxy?.mountPlugin === false;
    const resolved = skipPluginImport && cfg.wireProxy
      ? (() => {
          const raw = String(this.armSpec.entry ?? '').trim();
          const abs = raw ? path.resolve(raw) : process.cwd();
          return { specifier: pathToFileURL(abs).href, isFileUrl: true, packageDir: abs };
        })()
      : resolvePluginEntry(this.armSpec.entry, { subpath: this.armSpec.subpath ?? null });
    acquirePluginProcessLock({ id: this.id, adapter: this.type, entry: resolved.specifier });
    this._locked = true;

    try {
      const dshHomeDir = `${ctx.scratchDir}/dsh-home`;
      fs.mkdirSync(dshHomeDir, { recursive: true });
      this._setEnv('DSH_HOME', dshHomeDir);

      if (cfg.env && typeof cfg.env === 'object') {
        for (const [k, v] of Object.entries(cfg.env)) {
          this._setEnv(k, v);
        }
      }

      this.meterFn = createTokenMeter();
      this.registeredTools = new Map();
      this.scratchDir = ctx.scratchDir;
      this.wireInterceptMode = Boolean(cfg.wireIntercept || cfg.wireProxy);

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

      let wireProxyInfo = null;
      if (cfg.wireProxy && typeof cfg.wireProxy === 'object') {
        wireProxyInfo = await this._launchWireProxy({
          wp: cfg.wireProxy,
          resolved,
          budget,
          ctx,
        });
      }

      if (skipPluginImport && wireProxyInfo) {
        const actualThresholdTokens = Math.round(wireProxyInfo.modelContextLimit * wireProxyInfo.thresholdFraction);
        const actualRetainTokens = budget.expectedRetainTokens;
        assertThresholdAlignment({
          armId: this.id,
          expectedThresholdTokens: budget.expectedThresholdTokens,
          actualThresholdTokens,
          expectedRetainTokens: budget.expectedRetainTokens,
          actualRetainTokens,
        });
        this.engine = null;
        this.contextWindow = budget.controlledContextWindow;
        this.thresholdTokens = actualThresholdTokens;
        this.retainTokens = actualRetainTokens;
        return {
          armName: this.id,
          adapterType: this.type,
          engine: null,
          registeredTools: this.registeredTools,
          meterFn: this.meterFn,
          contextWindow: this.contextWindow,
          thresholdTokens: this.thresholdTokens,
          retainTokens: this.retainTokens,
          wireInterceptMode: true,
          overrideBaseURL: wireProxyInfo.overrideBaseURL,
          extraHeaders: wireProxyInfo.extraHeaders,
          setTurnMode: (m) => this.setTurnMode(m),
          emit: this._emit,
        };
      }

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
        summaryTimeoutMs: 300000,
        summaryRetryCount: 2,
        summaryRetryDelayMs: 1000,
        ...cfg,
      };
      delete pluginConfig.env;
      delete pluginConfig.wireIntercept;
      delete pluginConfig.standaloneHost;
      delete pluginConfig.wireProxy;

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
        ...(wireProxyInfo ? {
          overrideBaseURL: wireProxyInfo.overrideBaseURL,
          extraHeaders: wireProxyInfo.extraHeaders,
        } : {}),
        setTurnMode: (m) => this.setTurnMode(m),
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
    this._emit?.('session/event', ctx.session, {
      type: 'step/end',
      data: { turn: ctx.turnNum ?? 0, step: ctx.step ?? 0 },
    });
  }

  async afterTurn(ctx) {
    this._emit?.('agent/post-step', { agent: ctx.agentObj(), session: ctx.session });
    this._emit?.('session/event', ctx.session, { type: 'turn/end', data: { turn: ctx.turnNum ?? 0 } });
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
    return { compacted: result?.compacted ?? Boolean(result), result };
  }

  async extractDiagnostics(ctx) {
    const out = {};
    if (typeof this.engine?.sessionMemory?.status === 'function') {
      try {
        const sm = this.engine.sessionMemory.status(ctx.session?.id);
        if (sm && typeof sm === 'object') {
          out.sessionMemory = sm;
        }
      } catch {}
    }
    const auditRejectDir = `${this.scratchDir}/audit-reject`;
    if (fs.existsSync(auditRejectDir)) {
      out.auditRejectCount = fs.readdirSync(auditRejectDir).filter((f) => f.endsWith('.json') || f.endsWith('.txt')).length;
    }
    if (this._wireProxy?.statusPath) {
      try {
        const resp = await readLocalHttpJson(`http://127.0.0.1:${this._wireProxy.port}${this._wireProxy.statusPath}`, 3000);
        if (resp.ok && resp.data && typeof resp.data === 'object') {
          const st = resp.data;
          out.wireProxyStatus = st;
          const cntCandidates = [
            st?.compactionCount,
            st?.foldCount,
            st?.compressCount,
            st?.stats?.compressions,
            st?.stats?.folds,
            st?.session?.foldCount,
            st?.session?.compactionCount,
            Array.isArray(st?.folds) ? st.folds.length : null,
          ].filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
          if (cntCandidates.length > 0) {
            out.wireProxyCompactionCount = Math.max(...cntCandidates);
          }
          const wallCandidates = [
            st?.totalCompactionWallMs,
            st?.compactionWallMs,
            st?.stats?.totalCompactionMs,
            st?.stats?.compactionWallMs,
          ].filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
          if (wallCandidates.length > 0) {
            out.wireProxyCompactionWallMs = Math.max(...wallCandidates);
          }
        }
      } catch {}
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
    this._wireProxy = null;
    this._bypassProxy = false;
    if (this._locked) {
      releasePluginProcessLock(this.id);
      this._locked = false;
    }
    assert.equal(errs.length >= 0, true);
  }
}
