"use strict";

const { adapterFor } = require("./adapters");
const { compile, nameParams } = require("./sql/compile");
const { parseSql } = require("./sql/parse");
const { assertResultSetsSupported } = require("./result-sets");
const { assertStatementSupported } = require("./capabilities");
const { assertOutputsSupported, byParamName } = require("./output-params");
const { Out } = require("./bound");
const {
  DbError,
  ConnectionError,
  PoolClosedError,
  QueueOverflowError,
  TimeoutError,
  ParameterError,
} = require("./errors");

const DEFAULTS = {
  poolMin: 0,
  poolMax: 10,
  idleTimeoutMs: 30_000,
  connectTimeoutMs: 15_000,
  queryTimeoutMs: 30_000,
  queueMax: 100,
  undefinedAsNull: false,
  /** Longest wait for in-flight queries during close; Node-RED allows 15 s. */
  drainMs: 10_000,
  /** Longest wait for the driver to close its pool — a hung driver must not block the next pool forever. */
  closeTimeoutMs: 5_000,
  /** Reconnect backoff bounds, applied on demand — no background timers. */
  retryMinMs: 1_000,
  retryMaxMs: 30_000,
};

const STATES = {
  IDLE: "idle",
  CONNECTING: "connecting",
  READY: "ready",
  FAILED: "failed",
  CLOSING: "closing",
  CLOSED: "closed",
};

/**
 * connection node id -> the promise of its previous pool closing. A pool with
 * the same key waits for it before connecting, so one connection node never
 * has two driver pools open at once — not even when Node-RED starts the new
 * node before the old one finished draining.
 */
const closingPools = new Map();

/**
 * Owns one driver pool and everything that keeps a Node-RED redeploy from
 * leaking it:
 *
 *  - shared by every query node on one connection, and closed only by that
 *    connection node — never because its query nodes went away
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
    // The connection node's id: the pool of a redeployed connection waits for
    // its predecessor (closingPools) instead of opening a second one beside it.
    this.key = this.config.key || null;

    this.state = STATES.IDLE;
    this.refs = 0;
    this._closing = null;

    // Admission control — see _acquireSlot.
    this._active = 0;
    this._waiters = [];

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
   * Called when a query node closes. Only the count drops: the pool belongs to
   * the connection node and lives exactly as long as it does. A deploy of
   * "modified nodes" that replaces every query node of a connection leaves the
   * connection node running — closing here left it with a closed pool and
   * every later query failing with PoolClosedError. Unused connections are
   * still given back by the driver's idleTimeoutMs.
   */
  async release() {
    this.refs = Math.max(0, this.refs - 1);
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
      throw new PoolClosedError("Connection is shutting down", { dialect: this.config.dialect });
    }

    // Refused before parsing or connecting: a product that cannot return
    // several result sets must not run the statement and then fail.
    const resultSets = options.resultSets === true;
    if (resultSets) assertResultSetsSupported(this.config.dialect);
    // The same for output parameters — and before compile, whose own refusal
    // (no bind key on a positional dialect) would not say why.
    if (Object.values(values || {}).some((v) => v instanceof Out)) assertOutputsSupported(this.config.dialect);
    // And a statement whose own text needs what this product has not got —
    // a ROLLBACK on CrateDB, which would otherwise be taken and do nothing.
    assertStatementSupported(this.config.dialect, sql);

    const parsed = this._parse(sql);
    const compiled = compile(parsed, values || {}, this.config.dialect, {
      undefinedAsNull: options.undefinedAsNull ?? this.config.undefinedAsNull,
    });

    const timeoutMs = options.timeoutMs ?? this.config.queryTimeoutMs;

    // The timeout covers connecting and waiting for a free slot, not just the
    // statement — from the caller's side that whole span is "the query".
    const run = this._withTimeout(this._run(compiled, { resultSets }), timeoutMs);

    this._inflight.add(run);
    try {
      const result = await run;
      // Rows are handed on exactly as the driver reported them, column names
      // included — Oracle's upper case is Oracle's, not ours to rewrite.
      return { ...result, sql: compiled.text };
    } catch (err) {
      // Errors this layer raised — a timeout, a full queue, a closed pool, an
      // already-translated connect failure — must not go through the driver's
      // translator a second time. It would not recognise the shape and would
      // downgrade every one of them to QueryError.
      const translated = err instanceof DbError ? err : withParamNames(this.adapter.translateError(err), compiled);
      if (translated instanceof ConnectionError) this._markBroken(translated);
      throw translated;
    } finally {
      this._inflight.delete(run);
    }
  }

  async _run(compiled, executeOptions) {
    const pool = await this._ensureReady();
    await this._acquireSlot();
    try {
      const result = await this.adapter.execute(pool, compiled, executeOptions);
      const shaped = executeOptions.resultSets ? withSetCounts(result) : { ...result };
      delete shaped.output;
      // The driver answers by bind key (p3); the flow asked by name (:total).
      if (compiled.outputs) shaped.output = byParamName(compiled.outputs, result.output);
      return shaped;
    } finally {
      this._releaseSlot();
    }
  }

  /**
   * Admission control, in front of whatever the driver does.
   *
   * Only `pg`'s pool queues without any bound, `mysql2` and `oracledb` take a
   * queue limit and `mssql` and `node:sqlite` take neither — so the "bounded
   * queue" the connection dialog promises was only true on two dialects. Doing
   * it here makes the limit mean the same thing everywhere, and gives the
   * timeout something to cover.
   */
  _acquireSlot() {
    if (this._active < this.config.poolMax) {
      this._active++;
      return Promise.resolve();
    }
    if (this._waiters.length >= this.config.queueMax) {
      return Promise.reject(
        new QueueOverflowError(
          `Too many queries waiting (${this._waiters.length}); the queue limit is ${this.config.queueMax}`,
          { dialect: this.config.dialect },
        ),
      );
    }
    return new Promise((resolve, reject) => {
      this._waiters.push({ resolve, reject });
    });
  }

  /** Hands the slot to the next waiter, or gives it back to the pool. */
  _releaseSlot() {
    const next = this._waiters.shift();
    if (next) next.resolve();
    else this._active = Math.max(0, this._active - 1);
  }

  /** Queries running right now, and queries waiting for a slot. */
  get stats() {
    return {
      state: this.state,
      active: this._active,
      waiting: this._waiters.length,
      inflight: this._inflight.size,
      refs: this.refs,
    };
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
      throw new PoolClosedError("Connection is shutting down", { dialect: this.config.dialect });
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

  async _connect() {
    // The previous pool of this connection node must be closed before this
    // one opens. close() always resolves and the driver's part is bounded by
    // closeTimeoutMs; the caller's query timeout covers the wait as well.
    const previous = this.key ? closingPools.get(this.key) : undefined;
    if (previous) await previous;
    if (this.state === STATES.CLOSING || this.state === STATES.CLOSED) {
      throw new PoolClosedError("Connection is shutting down", { dialect: this.config.dialect });
    }
    const config = { ...this.config };
    delete config.key; // the node id is ours, not a driver option
    return this.adapter.createPool({
      ...config,
      onPoolError: (err) => this._markBroken(err),
    });
  }

  /** Exponential backoff with jitter, so a dead server is not hammered. */
  _backoffMs() {
    const base = Math.min(this.config.retryMaxMs, this.config.retryMinMs * 2 ** Math.min(this._failures - 1, 10));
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
        reject(new TimeoutError(`Query exceeded ${timeoutMs} ms`, { dialect: this.config.dialect }));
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

      // Queries still waiting for a slot will never get one — telling them so
      // now is what keeps the drain below from waiting out its whole timeout.
      const waiters = this._waiters.splice(0);
      for (const waiter of waiters) {
        waiter.reject(new PoolClosedError("Connection is shutting down", { dialect: this.config.dialect }));
      }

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
          await Promise.race([Promise.resolve(this.adapter.closePool(pool)), sleep(this.config.closeTimeoutMs)]);
        } catch {
          // Nothing useful to do: the node is going away either way.
        }
      }

      this._emit(STATES.CLOSED);
      this._listeners.clear();
    })();

    if (this.key) {
      const key = this.key;
      const closing = this._closing;
      closingPools.set(key, closing);
      closing.finally(() => {
        if (closingPools.get(key) === closing) closingPools.delete(key);
      });
    }
    return this._closing;
  }
}

/**
 * A driver speaks of the placeholder it was handed (`@p3`, `$2`); the flow
 * wrote `:total`. Rewrites the translated error's message in place — only
 * for errors that just came from the driver, which is why it runs on the
 * translator's result and never on a DbError this layer raised. The driver's
 * own words stay on `driverMessage`.
 */
function withParamNames(err, compiled) {
  if (!(err instanceof DbError)) return err;
  const original = err.message;
  err.driverMessage = original;
  const named = nameParams(original, compiled);
  if (named !== original) {
    err.message = named;
    // The stack's first line was built from the old message.
    if (typeof err.stack === "string" && err.stack.includes(original))
      err.stack = err.stack.replace(original, () => named);
  }
  return err;
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer.unref) timer.unref();
  });
}

function normalizeConfig(config) {
  if (!config || typeof config !== "object") {
    throw new ParameterError("Connection config is required");
  }
  const merged = { ...DEFAULTS, ...config };

  for (const key of [
    "poolMin",
    "poolMax",
    "idleTimeoutMs",
    "connectTimeoutMs",
    "queryTimeoutMs",
    "queueMax",
    "drainMs",
    "closeTimeoutMs",
  ]) {
    merged[key] = toPositiveInt(merged[key], DEFAULTS[key], key);
  }
  if (merged.poolMax < 1) merged.poolMax = 1;
  if (merged.poolMin > merged.poolMax) merged.poolMin = merged.poolMax;

  return merged;
}

function toPositiveInt(value, fallback, key) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = typeof value === "number" ? value : Number.parseInt(String(value), 10);
  if (!Number.isFinite(n) || n < 0) {
    throw new ParameterError(`${key} must be a non-negative number, got ${JSON.stringify(value)}`);
  }
  return n;
}

/**
 * Rows per set, and their sum as rowCount — computed once here from the sets
 * every adapter returns, so no driver's own idea of "affected rows" (SQL
 * Server counts each statement inside the procedure) leaks into it.
 */
function withSetCounts(result) {
  const sets = Array.isArray(result.sets) ? result.sets : [];
  const rowCounts = sets.map((set) => set.length);
  return { sets, rowCounts, rowCount: rowCounts.reduce((a, b) => a + b, 0) };
}

module.exports = { ManagedPool, STATES, DEFAULTS };
