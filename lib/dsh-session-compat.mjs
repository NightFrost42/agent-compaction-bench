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

/**
 * Create an in-memory writable `SessionData` implementation compatible with
 * `@deepseek-ai/dsh-session-store`'s `Session.fromData(data, { mode: 'create' })`.
 */
export function createInMemorySessionData(
  id,
  { buildSessionHeader = null, SessionLogOffset = null, inheritedEventCount = 0 } = {},
) {
  const sessionId = String(id || `session-${randomUUID().slice(0, 8)}`);
  const rawHeader = typeof buildSessionHeader === 'function'
    ? buildSessionHeader(sessionId)
    : { version: 4, id: sessionId, createdAt: Date.now(), isSeeded: false };
  const header = Object.freeze({ ...rawHeader });
  const toOffset = (n) => (typeof SessionLogOffset === 'function' ? SessionLogOffset(n) : n);
  const inherited = toOffset(inheritedEventCount);
  const events = [];
  let fullSnapshot = null;
  const stateCache = new WeakMap();

  const snapshotEvents = (fromSeq = 0, toSeqExclusive = events.length) => {
    if (fromSeq === 0 && toSeqExclusive === events.length) {
      fullSnapshot ??= Object.freeze([...events]);
      return fullSnapshot;
    }
    return Object.freeze(events.slice(fromSeq, toSeqExclusive));
  };

  const evaluateState = (definition) => {
    let entry = stateCache.get(definition);
    if (!entry) {
      entry = {
        state: definition.init(header, inherited),
        cursor: 0,
      };
      stateCache.set(definition, entry);
    }
    while (entry.cursor < events.length) {
      entry.state = definition.apply(entry.state, events[entry.cursor]);
      entry.cursor += 1;
    }
    return entry.state;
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
    });
    return Session.fromData(data, {
      mode: 'create',
      ...(projections.length > 0 ? { projections } : {}),
    });
  }

  throw new Error('Unsupported DSH Session class: expected Session.create() or Session.fromData().');
}

/**
 * Lightweight `sessionProjections` compatibility fallback when `SessionProjectionRegistry`
 * is unavailable (e.g. unit-test mocks).
 */
export function createCompatSessionProjections() {
  const cache = new WeakMap();

  const computeState = (definition, session) => {
    let bySession = cache.get(definition);
    if (!bySession) {
      bySession = new WeakMap();
      cache.set(definition, bySession);
    }
    let cell = bySession.get(session);
    if (!cell) {
      cell = {
        state: definition.init(session.header, session.inheritedEventCount ?? 0),
        cursor: 0,
      };
      bySession.set(session, cell);
    }
    const seqTotal = typeof session.seq === 'number' ? session.seq : 0;
    while (cell.cursor < seqTotal) {
      const ev = typeof session.eventAt === 'function' ? session.eventAt(cell.cursor) : undefined;
      if (ev !== undefined) {
        cell.state = definition.apply(cell.state, ev);
      }
      cell.cursor += 1;
    }
    return cell.state;
  };

  return {
    register(definition) {
      const handle = {
        async dispose() {},
        stateOf: (session) => computeState(definition, session),
        readerFor: (session) => () => handle.stateOf(session),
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
  };
}
