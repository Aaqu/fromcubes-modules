'use strict';

const { adapterFor } = require('./adapters');
const { compile } = require('./sql/compile');
const { parseSql } = require('./sql/parse');
const { applyCase } = require('./rows');
const { ConnectionError, PoolClosedError, TimeoutError, ParameterError } = require('./errors');

const DEFAULTS = {
  poolMin: 0,
  poolMax: 10,
  idleTimeoutMs: 30_000,
  connectTimeoutMs: 15_000,
  queryTimeoutMs: 30_000,
  queueMax: 100,
  caseStyle: 'preserve',
  undefinedAsNull: false,
  /** Longest wait for in-flight queries during close; Node-RED allows 15 s. */
  drainMs: 10_000,
  /** Reconnect backoff bounds, applied on demand — no background timers. */
  retryMinMs: 1_000,
  retryMaxMs: 30_000,
};

const STATES = {
  IDLE: 'idle',
  CONNECTING: 'connecting',
  READY: 'ready',
  FAILED: 'failed',
  CLOSING: 'closing',
  CLOSED: 'closed',
};

/**
 * Owns one driver pool and everything that keeps a Node-RED redeploy from
 * leaking it:
 *
 *  - reference counted, so ten query nodes on one connection share one pool
 *  - connects lazily, on the first query
 *  - tracks in-flight queries and drains them before closing
 *  - reconnects with exponential backoff, on demand rather than on a timer,
 *    because a stray timer is exactly what survives an unload
 *  - refuses new work once closing, instead of resurrecting the pool
 */
class ManagedPool {
  constructor(config) {
    this.config = normalizeConfig(config);
    // config.adapter is an injection point for tests and for embedding a custom
    // driver; production paths resolve it from the dialect.
    this.adapter = this.config.adapter || adapterFor(this.config.dialect);

    this.state = STATES.IDLE;
    this.refs = 0;
    this._closing = null;

    this._pool = null;
    this._connecting = null;
    this._inflight = new Set();
    this._parsed = new Map(); // sql text -> parsed statement
    this._lastError = null;
    this._failures = 0;
    this._retryAt = 0;
    this._listeners = new Set();
  }

  /** Called by a node that wants to use this connection. */
  retain() {
    this.refs++;
  }

  /**
   * Called when a node closes. The pool shuts down once nobody holds it, which
   * is what makes a redeploy release sockets instead of stacking pools.
   */
  async release() {
    this.refs = Math.max(0, this.refs - 1);
    if (this.refs === 0 && (this.state === STATES.READY || this.state === STATES.CONNECTING)) {
      await this.close();
    }
  }

  /** Subscribe to state changes; returns an unsubscribe function. */
  onStatus(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _emit(state, detail) {
    this.state = state;
    for (const listener of this._listeners) {
      try {
        listener(state, detail);
      } catch {
        // A broken status handler must not take the query path down with it.
      }
    }
  }

  get inflightCount() {
    return this._inflight.size;
  }

  /**
   * Runs a statement. `sql` is the text typed into the node; `values` come from
   * msg. They meet only inside compile(), which binds every value as a
   * parameter.
   */
  async query(sql, values, options = {}) {
    if (this.state === STATES.CLOSING || this.state === STATES.CLOSED) {
      throw new PoolClosedError('Connection is shutting down', { dialect: this.config.dialect });
    }

    const parsed = this._parse(sql);
    const compiled = compile(parsed, values || {}, this.config.dialect, {
      undefinedAsNull: options.undefinedAsNull ?? this.config.undefinedAsNull,
    });

    const pool = await this._ensureReady();

    const timeoutMs = options.timeoutMs ?? this.config.queryTimeoutMs;
    const run = this._withTimeout(this.adapter.execute(pool, compiled), timeoutMs);

    this._inflight.add(run);
    try {
      const result = await run;
      return {
        ...result,
        rows: applyCase(result.rows, options.caseStyle ?? this.config.caseStyle),
        sql: compiled.text,
      };
    } catch (err) {
      const translated = this.adapter.translateError(err);
      if (translated instanceof ConnectionError) this._markBroken(translated);
      throw translated;
    } finally {
      this._inflight.delete(run);
    }
  }

  /** Parses once per statement text — the node's SQL does not change per message. */
  _parse(sql) {
    const cached = this._parsed.get(sql);
    if (cached) return cached;

    const parsed = parseSql(sql, this.config.dialect);
    // The cache is keyed by node-configured SQL, so it is bounded in practice.
    // The guard is here for the API being used programmatically.
    if (this._parsed.size > 500) this._parsed.clear();
    this._parsed.set(sql, parsed);
    return parsed;
  }

  async _ensureReady() {
    if (this.state === STATES.READY && this._pool) return this._pool;
    if (this.state === STATES.CLOSING || this.state === STATES.CLOSED) {
      throw new PoolClosedError('Connection is shutting down', { dialect: this.config.dialect });
    }
    // Single-flight: ten messages arriving at once open one pool, not ten.
    if (this._connecting) return this._connecting;

    if (this.state === STATES.FAILED && Date.now() < this._retryAt) {
      throw this._lastError;
    }

    this._emit(STATES.CONNECTING);
    this._connecting = this._connect()
      .then((pool) => {
        this._pool = pool;
        this._failures = 0;
        this._lastError = null;
        this._emit(STATES.READY);
        return pool;
      })
      .catch((err) => {
        const translated = this.adapter.translateError(err);
        this._failures++;
        this._lastError = translated;
        this._retryAt = Date.now() + this._backoffMs();
        this._emit(STATES.FAILED, translated);
        throw translated;
      })
      .finally(() => {
        this._connecting = null;
      });

    return this._connecting;
  }

  _connect() {
    return this.adapter.createPool({
      ...this.config,
      onPoolError: (err) => this._markBroken(err),
    });
  }

  /** Exponential backoff with jitter, so a dead server is not hammered. */
  _backoffMs() {
    const base = Math.min(
      this.config.retryMaxMs,
      this.config.retryMinMs * 2 ** Math.min(this._failures - 1, 10),
    );
    return Math.round(base * (0.5 + Math.random() * 0.5));
  }

  /**
   * The driver reported the pool is unusable. Drop it so the next query
   * reconnects, rather than serving from a pool of dead sockets.
   */
  _markBroken(err) {
    if (this.state === STATES.CLOSING || this.state === STATES.CLOSED) return;

    this._lastError = err;
    this._failures++;
    this._retryAt = Date.now() + this._backoffMs();
    this._emit(STATES.FAILED, err);

    const pool = this._pool;
    this._pool = null;
    if (pool) {
      // Best effort: the pool is already broken, a failing close changes nothing.
      Promise.resolve(this.adapter.closePool(pool)).catch(() => {});
    }
  }

  /**
   * Rejects when the driver takes too long. The adapters also set native
   * timeouts; this is the backstop for drivers that have none, and it always
   * clears its timer so nothing keeps the event loop alive.
   */
  _withTimeout(promise, timeoutMs) {
    if (!timeoutMs || timeoutMs <= 0) return promise;

    let timer;
    const timeout = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new TimeoutError(`Query exceeded ${timeoutMs} ms`, { dialect: this.config.dialect }),
        );
      }, timeoutMs);
      if (timer.unref) timer.unref();
    });

    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  /**
   * Waits for in-flight queries (bounded by drainMs), then closes the driver
   * pool. Safe to call twice; always resolves so a node's done() is never lost.
   */
  async close(options = {}) {
    if (this.state === STATES.CLOSED) return;
    if (this._closing) return this._closing;

    this._closing = (async () => {
      this._emit(STATES.CLOSING);

      const drainMs = options.drainMs ?? this.config.drainMs;
      if (this._inflight.size > 0) {
        await Promise.race([Promise.allSettled([...this._inflight]), sleep(drainMs)]);
      }
      this._inflight.clear();

      const pool = this._pool;
      this._pool = null;
      this._parsed.clear();

      if (pool) {
        try {
          await this.adapter.closePool(pool);
        } catch {
          // Nothing useful to do: the node is going away either way.
        }
      }

      this._emit(STATES.CLOSED);
      this._listeners.clear();
    })();

    return this._closing;
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer.unref) timer.unref();
  });
}

function normalizeConfig(config) {
  if (!config || typeof config !== 'object') {
    throw new ParameterError('Connection config is required');
  }
  const merged = { ...DEFAULTS, ...config };

  for (const key of [
    'poolMin',
    'poolMax',
    'idleTimeoutMs',
    'connectTimeoutMs',
    'queryTimeoutMs',
    'queueMax',
    'drainMs',
  ]) {
    merged[key] = toPositiveInt(merged[key], DEFAULTS[key], key);
  }
  if (merged.poolMax < 1) merged.poolMax = 1;
  if (merged.poolMin > merged.poolMax) merged.poolMin = merged.poolMax;

  return merged;
}

function toPositiveInt(value, fallback, key) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isFinite(n) || n < 0) {
    throw new ParameterError(`${key} must be a non-negative number, got ${JSON.stringify(value)}`);
  }
  return n;
}

module.exports = { ManagedPool, STATES, DEFAULTS };
