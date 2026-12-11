import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Return true when `resolvedDir` contains either `@deepseek-ai/dsh-session` (0.2.2-rc.*)
 * or `@deepseek-ai/dsh-session-store` (0.2.3-alpha.4+).
 */
export function hasDshSessionRuntime(resolvedDir) {
  return (
    fs.existsSync(path.join(resolvedDir, '@deepseek-ai', 'dsh-session', 'package.json')) ||
    fs.existsSync(path.join(resolvedDir, '@deepseek-ai', 'dsh-session-store', 'package.json'))
  );
}

/**
 * Return an existing `@deepseek-ai/dsh-session*` `package.json` path suitable as a `createRequire` anchor.
 */
export function resolveDshSessionAnchorPkg(hostMods) {
  const sessionPkg = path.join(hostMods, '@deepseek-ai', 'dsh-session', 'package.json');
  if (fs.existsSync(sessionPkg)) return sessionPkg;
  return path.join(hostMods, '@deepseek-ai', 'dsh-session-store', 'package.json');
}

/**
 * Load `Session`, `SessionStore`, and session helpers from either DSH `0.2.2-rc.*`
 * (`@deepseek-ai/dsh-session`) or DSH `0.2.3-alpha.4+` (`@deepseek-ai/dsh-session-store`).
 */
export async function loadDshSessionModule(hostMods) {
  const sessionEntry = path.join(hostMods, '@deepseek-ai', 'dsh-session', 'lib', 'index.js');
  const sessionStoreEntry = path.join(hostMods, '@deepseek-ai', 'dsh-session-store', 'lib', 'index.js');

  const [sessionMod, sessionStoreMod] = await Promise.all([
    fs.existsSync(sessionEntry) ? import(pathToFileURL(sessionEntry).href) : Promise.resolve(null),
    fs.existsSync(sessionStoreEntry) ? import(pathToFileURL(sessionStoreEntry).href) : Promise.resolve(null),
  ]);

  const Session = sessionStoreMod?.Session ?? sessionMod?.Session ?? null;
  const SessionStore = sessionStoreMod?.SessionStore ?? sessionMod?.SessionStore ?? null;
  if (!Session) {
    throw new Error(
      `DSH host runtime at ${hostMods} exports neither @deepseek-ai/dsh-session#Session nor @deepseek-ai/dsh-session-store#Session.`,
    );
  }

  return {
    Session,
    SessionStore,
    sessionMod,
    sessionStoreMod,
    buildSessionHeader: sessionMod?.buildSessionHeader ?? null,
    SessionLogOffset: sessionMod?.SessionLogOffset ?? null,
    SessionSeq: sessionMod?.SessionSeq ?? null,
    checkSessionLog: sessionMod?.checkSessionLog ?? null,
  };
}

function canonicalHeader(header) {
  const adapterDefaults = header?.adapterDefaults;
  return {
    config: header.config,
    ...(adapterDefaults?.reasoningEffort === true || adapterDefaults?.maxTokens === true
      ? { adapterDefaults }
      : {}),
    ...(header?.tools !== undefined && header.tools.length > 0 ? { tools: header.tools } : {}),
  };
}

const poolIndexes = new WeakMap();

function indexOfPool(pool) {
  let index = poolIndexes.get(pool);
  if (index === undefined) {
    const texts = pool.map((tool) => JSON.stringify(tool));
    index = { texts, ids: new Map(texts.map((text, id) => [text, id])) };
    poolIndexes.set(pool, index);
  }
  return index;
}

function internTools(pool, tools) {
  let index = indexOfPool(pool);
  let extended;
  const texts = [];
  const ids = tools.map((tool) => {
    const text = JSON.stringify(tool);
    texts.push(text);
    let id = index.ids.get(text);
    if (id === undefined) {
      id = (extended ?? pool).length;
      extended ??= [...pool];
      extended.push(tool);
      index = {
        texts: [...index.texts, text],
        ids: new Map(index.ids).set(text, id),
      };
      poolIndexes.set(extended, index);
    }
    return id;
  });
  return { pool: extended ?? pool, ids, texts };
}

function headerAt(head, seq) {
  for (let node = head; node !== undefined && node.seq >= seq; node = node.prev) {
    if (node.seq === seq) return node;
  }
  return undefined;
}

function createToolHistoryState() {
  return {
    pool: [],
    headers: undefined,
    declared: Object.create(null),
    active: [],
    available: [],
    baselineSeq: undefined,
    history: { tools: [], updates: [] },
  };
}

function advanceToolHistory(state, event) {
  if (event.type !== 'request/header' && event.type !== 'developer/message') return state;
  const next = {
    pool: state.pool,
    headers: state.headers,
    declared: state.declared,
    active: state.active,
    available: state.available,
    baselineSeq: state.baselineSeq,
    history: state.history,
  };
  if (event.type === 'request/header') {
    const tools = event.data.header.tools ?? [];
    const interned = internTools(next.pool, tools);
    next.pool = interned.pool;
    next.headers = { seq: event.seq, tools: interned.ids, prev: next.headers };
    const pooled = indexOfPool(next.pool).texts;
    const redeclared = tools.some((tool, pos) => {
      const before = Object.hasOwn(next.declared, tool.name) ? next.declared[tool.name] : undefined;
      return before !== undefined && pooled[before] !== interned.texts[pos];
    });
    if (next.baselineSeq === undefined || event.data.reason === 'series' || event.data.startsSeries || redeclared) {
      next.baselineSeq = event.seq;
      const declared = Object.create(null);
      tools.forEach((tool, pos) => {
        declared[tool.name] = interned.ids[pos];
      });
      next.declared = declared;
      next.history = { tools: interned.ids, updates: [] };
      next.available = [...new Set(tools.map((tool) => tool.name))];
    }
    next.active = interned.ids;
    return next;
  }

  const { message, headerSeq } = event.data;
  const declaredBy = headerSeq === undefined ? undefined : headerAt(next.headers, headerSeq);
  const additions = message.content.flatMap((block) => {
    if (block.type !== 'tool-addition') return [];
    const id = declaredBy?.tools.find((tid) => next.pool[tid]?.name === block.toolName);
    if (id === undefined) throw new Error(`tool history: missing definition for ${block.toolName}`);
    return [id];
  });
  if (additions.length > 0) {
    next.declared = Object.assign(Object.create(null), next.declared);
    for (const id of additions) next.declared[next.pool[id].name] = id;
  }
  next.available = [...next.available];
  for (const block of message.content) {
    if (block.type === 'tool-addition' && !next.available.includes(block.toolName)) {
      next.available.push(block.toolName);
    } else if (block.type === 'tool-removal') {
      next.available = next.available.filter((name) => name !== block.toolName);
    }
  }
  next.history = {
    tools: next.history.tools,
    updates: [...next.history.updates, { messageId: message.id, additions }],
  };
  return next;
}

const BUILTIN_SESSION_STATE_DEFS = [
  {
    key: 'requestHeader',
    init: () => null,
    apply: (state, event) => (event.type === 'request/header' ? canonicalHeader(event.data.header) : state),
  },
  {
    key: 'requestContext',
    init: () => null,
    apply: (state, event) => (event.type === 'request/context' ? { ...event.data } : state),
  },
  {
    key: 'toolHistory',
    init: createToolHistoryState,
    apply: advanceToolHistory,
  },
];

/**
 * Create an in-memory writable `SessionData` implementation compatible with
 * `@deepseek-ai/dsh-session-store`'s `Session.fromData(data, { mode: 'create' })`
 * across both `0.2.3-alpha.4` (`evaluateState`) and `0.3.0-alpha.1` (`getState` / `getStates`).
 */
export function createInMemorySessionData(
  id,
  { buildSessionHeader = null, SessionLogOffset = null, SessionSeq = null, inheritedEventCount = 0, stateDefinitions = [] } = {},
) {
  const sessionId = String(id || `session-${randomUUID().slice(0, 8)}`);
  const rawHeader = typeof buildSessionHeader === 'function'
    ? buildSessionHeader(sessionId)
    : { version: 4, id: sessionId, createdAt: Date.now(), isSeeded: false };
  const header = Object.freeze({ ...rawHeader });
  const toOffset = (n) => (typeof SessionLogOffset === 'function' ? SessionLogOffset(n) : n);
  const toSeq = (n) => (typeof SessionSeq === 'function' ? SessionSeq(n) : n);
  const inherited = toOffset(inheritedEventCount);
  const events = [];
  let fullSnapshot = null;
  const evalCache = new WeakMap();
  const keyedDefs = new Map();
  const keyedCells = new Map();

  for (const def of BUILTIN_SESSION_STATE_DEFS) {
    keyedDefs.set(def.key, def);
  }
  for (const def of stateDefinitions ?? []) {
    if (def && typeof def.key === 'string') keyedDefs.set(def.key, def);
  }

  const snapshotEvents = (fromSeq = 0, toSeqExclusive = events.length) => {
    if (fromSeq === 0 && toSeqExclusive === events.length) {
      fullSnapshot ??= Object.freeze([...events]);
      return fullSnapshot;
    }
    return Object.freeze(events.slice(fromSeq, toSeqExclusive));
  };

  const advanceCell = (cell, def) => {
    if (cell.failure !== undefined) return cell;
    while (cell.observedSeq + 1 < events.length) {
      const nextSeq = cell.observedSeq + 1;
      try {
        cell.state = def.apply(cell.state, events[nextSeq]);
        cell.observedSeq = nextSeq;
      } catch (error) {
        cell.failure = { error };
        break;
      }
    }
    return cell;
  };

  const evaluateState = (definition) => {
    let entry = evalCache.get(definition);
    if (!entry) {
      entry = {
        state: definition.init(header, inherited),
        observedSeq: -1,
        failure: undefined,
      };
      evalCache.set(definition, entry);
    }
    advanceCell(entry, definition);
    if (entry.failure !== undefined) throw entry.failure.error;
    return entry.state;
  };

  const getState = (key) => {
    const def = keyedDefs.get(key);
    if (!def) return undefined;
    let cell = keyedCells.get(key);
    if (!cell) {
      cell = {
        def,
        state: def.init(header, inherited),
        observedSeq: -1,
        failure: undefined,
      };
      keyedCells.set(key, cell);
    }
    advanceCell(cell, def);
    const meta = {
      seq: cell.observedSeq >= 0 ? toSeq(cell.observedSeq) : -1,
      ...(def.stateVersion !== undefined ? { stateVersion: def.stateVersion } : {}),
      registered: true,
      error: cell.failure !== undefined,
    };
    return cell.failure === undefined
      ? { value: cell.state, meta }
      : { value: cell.state, meta, error: cell.failure.error };
  };

  const getStates = (keys) => {
    const selected = keys === undefined ? null : (keys instanceof Set ? keys : new Set(keys));
    const states = {};
    const meta = {};
    let failure;
    for (const key of keyedDefs.keys()) {
      if (selected !== null && !selected.has(key)) continue;
      const entry = getState(key);
      if (entry === undefined) continue;
      states[key] = entry.value;
      meta[key] = entry.meta;
      if (entry.meta.error && failure === undefined) failure = { error: entry.error };
    }
    return {
      asOfSeq: events.length === 0 ? -1 : toSeq(events.length - 1),
      states,
      meta,
      ...failure,
    };
  };

  const registerState = (definition) => {
    if (!definition || typeof definition.key !== 'string') {
      throw new TypeError('registerState requires a state definition with a string key');
    }
    if (keyedDefs.get(definition.key) !== definition) {
      keyedDefs.set(definition.key, definition);
      keyedCells.delete(definition.key);
    }
  };

  const readonlyView = Object.freeze({
    get header() {
      return header;
    },
    get inheritedEventCount() {
      return inherited;
    },
    get seq() {
      return toOffset(events.length);
    },
    get isEmpty() {
      return events.length === 0;
    },
    eventAt(seq) {
      if (!Number.isInteger(seq) || seq < 0 || seq >= events.length) return undefined;
      return events[seq];
    },
    snapshotEvents,
    readEvents(fromSeq = 0, toSeqExclusive = events.length) {
      return Promise.resolve(snapshotEvents(fromSeq, toSeqExclusive));
    },
    evaluateState,
    getState,
    getStates,
    async fork() {
      throw new Error('In-memory benchmark SessionData does not support fork()');
    },
  });

  return {
    get header() {
      return header;
    },
    get inheritedEventCount() {
      return inherited;
    },
    get seq() {
      return toOffset(events.length);
    },
    get isEmpty() {
      return events.length === 0;
    },
    get writable() {
      return true;
    },
    eventAt(seq) {
      return readonlyView.eventAt(seq);
    },
    snapshotEvents,
    readEvents(fromSeq = 0, toSeqExclusive = events.length) {
      return readonlyView.readEvents(fromSeq, toSeqExclusive);
    },
    evaluateState,
    getState,
    getStates,
    registerState,
    readonlyView() {
      return readonlyView;
    },
    append(batch) {
      if (!Array.isArray(batch) || batch.length === 0) return;
      for (const ev of batch) events.push(ev);
      fullSnapshot = null;
    },
    async flush() {},
    async close() {},
    fork: readonlyView.fork,
  };
}

/**
 * Construct a detached `Session` across `0.2.2-rc.*` (`Session.create`),
 * `0.2.3-alpha.4+` (`Session.fromData`), and `StandaloneSession`.
 */
export function createDshSession(hostOrSessionClass, id, { projections = [] } = {}) {
  const isClass = typeof hostOrSessionClass === 'function';
  const Session = isClass ? hostOrSessionClass : hostOrSessionClass?.Session;
  if (!Session) {
    throw new Error('createDshSession requires a Session class or host object containing Session.');
  }

  if (typeof Session.create === 'function') {
    return projections.length > 0
      ? Session.create(id, undefined, undefined, undefined, projections)
      : Session.create(id);
  }

  if (typeof Session.fromData === 'function') {
    const data = createInMemorySessionData(id, {
      buildSessionHeader: isClass ? null : (hostOrSessionClass?.buildSessionHeader ?? null),
      SessionLogOffset: isClass ? null : (hostOrSessionClass?.SessionLogOffset ?? null),
      SessionSeq: isClass ? null : (hostOrSessionClass?.SessionSeq ?? null),
    });
    return Session.fromData(data, {
      mode: 'create',
      ...(projections.length > 0 ? { projections } : {}),
    });
  }

  throw new Error('Unsupported DSH Session class: expected Session.create() or Session.fromData().');
}

function viewKeyOf(subject) {
  return subject && typeof subject.readonlyView === 'function' ? subject.readonlyView() : subject;
}

function createStateServiceCore() {
  const defsByKey = new Map();
  const cellsByDef = new WeakMap();

  const readCell = (definition, subject) => {
    const view = viewKeyOf(subject);
    let byView = cellsByDef.get(definition);
    if (!byView) {
      byView = new WeakMap();
      cellsByDef.set(definition, byView);
    }
    let cell = byView.get(view);
    if (!cell) {
      cell = {
        state: definition.init(view.header, view.inheritedEventCount ?? 0),
        observedSeq: -1,
        failure: undefined,
      };
      byView.set(view, cell);
    }
    if (cell.failure === undefined) {
      const seqTotal = typeof view.seq === 'number' ? view.seq : 0;
      while (cell.observedSeq + 1 < seqTotal) {
        const nextSeq = cell.observedSeq + 1;
        const ev = typeof view.eventAt === 'function' ? view.eventAt(nextSeq) : undefined;
        try {
          if (ev !== undefined) {
            cell.state = definition.apply(cell.state, ev);
          }
          cell.observedSeq = nextSeq;
        } catch (error) {
          cell.failure = { error };
          break;
        }
      }
    }
    return cell;
  };

  return {
    register(definition) {
      if (definition && typeof definition.key === 'string' && !defsByKey.has(definition.key)) {
        defsByKey.set(definition.key, definition);
      }
      const handle = {
        async dispose() {},
        stateOf: (subject) => {
          const cell = readCell(definition, subject);
          if (cell.failure !== undefined) throw cell.failure.error;
          return cell.state;
        },
        readerFor: (subject) => () => handle.stateOf(subject),
      };
      const ready = Promise.resolve(handle);
      const dispose = () => Promise.resolve();
      return Object.assign(dispose, {
        then: (onFulfilled, onRejected) => ready.then(onFulfilled, onRejected),
        catch: (onRejected) => ready.catch(onRejected),
        finally: (onFinally) => ready.finally(onFinally),
        [Symbol.toStringTag]: 'Promise',
      });
    },
    getState(subject, key) {
      const view = viewKeyOf(subject);
      const direct = typeof view?.getState === 'function' ? view.getState(key) : undefined;
      if (direct !== undefined) return direct;
      const def = defsByKey.get(key);
      if (!def) return undefined;
      const cell = readCell(def, view);
      const meta = {
        seq: cell.observedSeq,
        ...(def.stateVersion !== undefined ? { stateVersion: def.stateVersion } : {}),
        registered: true,
        error: cell.failure !== undefined,
      };
      return cell.failure === undefined
        ? { value: cell.state, meta }
        : { value: cell.state, meta, error: cell.failure.error };
    },
    getStates(subject, keys) {
      const view = viewKeyOf(subject);
      if (typeof view?.getStates === 'function' && defsByKey.size === 0) {
        return view.getStates(keys);
      }
      const selected = keys === undefined ? null : (keys instanceof Set ? keys : new Set(keys));
      const states = {};
      const meta = {};
      let failure;
      const allKeys = new Set([
        ...(typeof view?.getStates === 'function' ? Object.keys(view.getStates(keys).states ?? {}) : []),
        ...defsByKey.keys(),
      ]);
      for (const key of allKeys) {
        if (selected !== null && !selected.has(key)) continue;
        const entry = this.getState(view, key);
        if (entry === undefined) continue;
        states[key] = entry.value;
        meta[key] = entry.meta;
        if (entry.meta.error && failure === undefined) failure = { error: entry.error };
      }
      const seqTotal = typeof view?.seq === 'number' ? view.seq : 0;
      return {
        asOfSeq: seqTotal === 0 ? -1 : seqTotal - 1,
        states,
        meta,
        ...failure,
      };
    },
  };
}

/**
 * Lightweight `sessionProjections` compatibility fallback when `SessionProjectionRegistry`
 * is unavailable (e.g. unit-test mocks).
 */
export function createCompatSessionProjections() {
  const core = createStateServiceCore();
  return {
    register: (definition) => core.register(definition),
  };
}

/**
 * Lightweight `sessionData` compatibility service for `SessionProjectionRegistry`
 * in DSH `0.3.0-alpha.1+` where `SessionProjectionRegistry` injects `sessionData`.
 */
export function createCompatSessionDataService() {
  return createStateServiceCore();
}
