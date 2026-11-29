import { afterEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { ManagedPool, STATES } = require("../../lib/pool.js");
const {
  PoolClosedError,
  QueueOverflowError,
  TimeoutError,
  ConnectionError,
  QueryError,
} = require("../../lib/errors.js");

/** A driver stand-in that records every pool it hands out and every close. */
function fakeAdapter(overrides = {}) {
  const state = { created: 0, closed: 0, executed: [], pools: [] };

  const adapter = {
    dialect: "postgres",
    async createPool(config) {
      state.created++;
      const pool = { id: state.created, onPoolError: config.onPoolError };
      state.pools.push(pool);
      return pool;
    },
    async execute(pool, compiled) {
      state.executed.push(compiled);
      return { rows: [{ id: 1, first_name: "a" }], rowCount: 1 };
    },
    async closePool() {
      state.closed++;
    },
    translateError(err) {
      return err instanceof Error ? err : new QueryError(String(err));
    },
    ...overrides,
  };

  return { adapter, state };
}

function makePool(overrides = {}, config = {}) {
  const { adapter, state } = fakeAdapter(overrides);
  const pool = new ManagedPool({ dialect: "postgres", adapter, ...config });
  return { pool, state };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ManagedPool — lifecycle", () => {
  it("does not connect until the first query", async () => {
    const { pool, state } = makePool();
    expect(state.created).toBe(0);
    expect(pool.state).toBe(STATES.IDLE);

    await pool.query("SELECT :a", { a: 1 });
    expect(state.created).toBe(1);
    expect(pool.state).toBe(STATES.READY);

    await pool.close();
  });

  it("opens one driver pool for concurrent first queries", async () => {
    const { pool, state } = makePool();
    await Promise.all([
      pool.query("SELECT :a", { a: 1 }),
      pool.query("SELECT :a", { a: 2 }),
      pool.query("SELECT :a", { a: 3 }),
    ]);
    expect(state.created).toBe(1);
    await pool.close();
  });

  it("closes the driver pool exactly once", async () => {
    const { pool, state } = makePool();
    await pool.query("SELECT :a", { a: 1 });

    await Promise.all([pool.close(), pool.close()]);
    await pool.close();

    expect(state.closed).toBe(1);
    expect(pool.state).toBe(STATES.CLOSED);
  });

  it("refuses queries once closing", async () => {
    const { pool } = makePool();
    await pool.query("SELECT :a", { a: 1 });
    await pool.close();

    await expect(pool.query("SELECT :a", { a: 1 })).rejects.toBeInstanceOf(PoolClosedError);
  });

  it("never leaves a status listener behind after close", async () => {
    const { pool } = makePool();
    pool.onStatus(() => {});
    await pool.query("SELECT :a", { a: 1 });
    await pool.close();

    expect(pool._listeners.size).toBe(0);
  });
});

describe("ManagedPool — reference counting", () => {
  it("keeps the pool while any node holds it", async () => {
    const { pool, state } = makePool();
    pool.retain();
    pool.retain();
    await pool.query("SELECT :a", { a: 1 });

    await pool.release();
    expect(state.closed).toBe(0);
    expect(pool.state).toBe(STATES.READY);

    await pool.release();
    expect(state.closed).toBe(1);
    expect(pool.state).toBe(STATES.CLOSED);
  });

  it("does not go negative when released too often", async () => {
    const { pool } = makePool();
    pool.retain();
    await pool.release();
    await pool.release();
    expect(pool.refs).toBe(0);
  });
});

describe("ManagedPool — draining", () => {
  it("waits for in-flight queries before closing", async () => {
    let finish;
    const { pool, state } = makePool({
      async execute() {
        await new Promise((resolve) => {
          finish = resolve;
        });
        return { rows: [], rowCount: 0 };
      },
    });

    const inflight = pool.query("SELECT :a", { a: 1 });
    // inflightCount also counts queries still queueing for a slot, so wait for
    // the driver itself to have started.
    await vi.waitFor(() => expect(typeof finish).toBe("function"));

    const closing = pool.close();
    expect(state.closed).toBe(0);

    finish();
    await inflight;
    await closing;
    expect(state.closed).toBe(1);
  });

  it("gives up on a hung query after drainMs and still closes", async () => {
    const { pool, state } = makePool(
      {
        async execute() {
          return new Promise(() => {}); // never settles
        },
      },
      { queryTimeoutMs: 0 },
    );

    pool.query("SELECT :a", { a: 1 }).catch(() => {});
    await vi.waitFor(() => expect(pool.inflightCount).toBe(1));

    await pool.close({ drainMs: 20 });
    expect(state.closed).toBe(1);
    expect(pool.inflightCount).toBe(0);
  });
});

describe("ManagedPool — failures", () => {
  it("surfaces a connect failure and backs off before retrying", async () => {
    let attempts = 0;
    const { pool } = makePool({
      async createPool() {
        attempts++;
        throw new ConnectionError("refused");
      },
    });

    await expect(pool.query("SELECT :a", { a: 1 })).rejects.toBeInstanceOf(ConnectionError);
    // The retry gate is still closed, so this fails without touching the driver.
    await expect(pool.query("SELECT :a", { a: 1 })).rejects.toBeInstanceOf(ConnectionError);
    expect(attempts).toBe(1);
    expect(pool.state).toBe(STATES.FAILED);

    await pool.close();
  });

  it("drops the pool when the driver reports it is broken", async () => {
    const { pool, state } = makePool();
    await pool.query("SELECT :a", { a: 1 });

    state.pools[0].onPoolError(new ConnectionError("server closed the connection"));
    expect(pool.state).toBe(STATES.FAILED);
    await vi.waitFor(() => expect(state.closed).toBe(1));

    await pool.close();
  });

  it("times out a slow query without leaking the timer", async () => {
    const { pool } = makePool(
      {
        async execute() {
          return new Promise(() => {});
        },
      },
      { queryTimeoutMs: 25 },
    );

    await expect(pool.query("SELECT :a", { a: 1 })).rejects.toBeInstanceOf(TimeoutError);
    expect(pool.inflightCount).toBe(0);

    await pool.close({ drainMs: 10 });
  });
});

describe("ManagedPool — query path", () => {
  it("binds values as parameters and never into the SQL text", async () => {
    const { pool, state } = makePool();
    await pool.query("SELECT * FROM t WHERE a = :a", { a: "'; DROP TABLE t; --" });

    expect(state.executed[0].text).toBe("SELECT * FROM t WHERE a = $1");
    expect(state.executed[0].values).toEqual(["'; DROP TABLE t; --"]);

    await pool.close();
  });

  it("parses each statement once", async () => {
    const { pool } = makePool();
    await pool.query("SELECT :a", { a: 1 });
    await pool.query("SELECT :a", { a: 2 });
    expect(pool._parsed.size).toBe(1);
    await pool.close();
  });

  it("reports the compiled SQL for debugging", async () => {
    const { pool } = makePool();
    const result = await pool.query("SELECT :a", { a: 1 });
    expect(result.sql).toBe("SELECT $1");
    await pool.close();
  });
});

describe("ManagedPool — admission control", () => {
  /** Every execute blocks on a gate, so the queue behind it can be observed. */
  function gatedPool(config = {}) {
    const calls = [];
    const gates = [];
    const { pool } = makePool(
      {
        async execute(_pool, compiled) {
          calls.push(compiled);
          await new Promise((resolve) => gates.push(resolve));
          return { rows: [], rowCount: 0 };
        },
      },
      { queryTimeoutMs: 0, ...config },
    );
    const releaseAll = () => {
      while (gates.length) gates.shift()();
    };
    const drain = async (rounds = 6) => {
      for (let i = 0; i < rounds; i++) {
        releaseAll();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    return { pool, calls, releaseAll, drain };
  }

  it("runs at most poolMax queries at once", async () => {
    const { pool, calls, drain } = gatedPool({ poolMax: 2, queueMax: 10 });

    const running = Array.from({ length: 6 }, (_, i) => pool.query("SELECT :a", { a: i }));
    await vi.waitFor(() => expect(pool.stats.active).toBe(2));

    // Four are queued here, not handed to the driver.
    expect(calls).toHaveLength(2);
    expect(pool.stats.waiting).toBe(4);

    await drain();
    await Promise.all(running);

    expect(calls).toHaveLength(6);
    expect(pool.stats.active).toBe(0);
    await pool.close();
  });

  it("rejects past the queue limit instead of growing without bound", async () => {
    const { pool, drain } = gatedPool({ poolMax: 1, queueMax: 2 });

    const accepted = [
      pool.query("SELECT :a", { a: 1 }),
      pool.query("SELECT :a", { a: 2 }),
      pool.query("SELECT :a", { a: 3 }),
    ];
    await vi.waitFor(() => expect(pool.stats.waiting).toBe(2));

    await expect(pool.query("SELECT :a", { a: 4 })).rejects.toBeInstanceOf(QueueOverflowError);
    expect(pool.stats.waiting).toBe(2);

    await drain();
    await Promise.all(accepted);
    await pool.close();
  });

  it("gives the slot back after a failure, not only after success", async () => {
    let calls = 0;
    const { pool } = makePool(
      {
        async execute() {
          calls++;
          throw new QueryError("nope");
        },
      },
      { poolMax: 1, queueMax: 5 },
    );

    for (let i = 0; i < 4; i++) {
      await expect(pool.query("SELECT :a", { a: i })).rejects.toBeInstanceOf(QueryError);
    }

    expect(calls).toBe(4);
    expect(pool.stats.active).toBe(0);
    await pool.close();
  });

  it("counts time spent queueing against the query timeout", async () => {
    const { pool, calls, drain } = gatedPool({ poolMax: 1, queueMax: 5, queryTimeoutMs: 40 });

    const first = pool.query("SELECT :a", { a: 1 }, { timeoutMs: 0 });
    const queued = pool.query("SELECT :a", { a: 2 });

    // The queued one never reaches the driver, so only the wait can expire it.
    await expect(queued).rejects.toBeInstanceOf(TimeoutError);
    expect(calls).toHaveLength(1);

    await drain();
    await first;
    await pool.close();
  });

  it("releases queued queries when the pool closes", async () => {
    const { pool, releaseAll } = gatedPool({ poolMax: 1, queueMax: 5 });

    const running = pool.query("SELECT :a", { a: 1 });
    const waiting = pool.query("SELECT :a", { a: 2 });
    await vi.waitFor(() => expect(pool.stats.waiting).toBe(1));

    const closing = pool.close({ drainMs: 50 });
    await expect(waiting).rejects.toBeInstanceOf(PoolClosedError);

    releaseAll();
    await running;
    await closing;
    expect(pool.stats.waiting).toBe(0);
  });
});

describe("ManagedPool — error typing", () => {
  /** Behaves like the real adapters: anything it does not recognise is a QueryError. */
  const strictTranslate = {
    translateError(err) {
      if (err && err.code === "ECONNREFUSED") return new ConnectionError(err.message);
      return new QueryError(err && err.message ? err.message : String(err));
    },
  };

  it("keeps a timeout a TimeoutError instead of downgrading it", async () => {
    const { pool } = makePool(
      {
        ...strictTranslate,
        async execute() {
          return new Promise(() => {});
        },
      },
      { queryTimeoutMs: 20 },
    );

    await expect(pool.query("SELECT :a", { a: 1 })).rejects.toBeInstanceOf(TimeoutError);
    await pool.close({ drainMs: 10 });
  });

  it("keeps a queue overflow a QueueOverflowError", async () => {
    const gates = [];
    const { pool } = makePool(
      {
        ...strictTranslate,
        async execute() {
          await new Promise((resolve) => gates.push(resolve));
          return { rows: [], rowCount: 0 };
        },
      },
      { poolMax: 1, queueMax: 0, queryTimeoutMs: 0 },
    );

    const running = pool.query("SELECT :a", { a: 1 });
    await vi.waitFor(() => expect(pool.stats.active).toBe(1));

    await expect(pool.query("SELECT :a", { a: 2 })).rejects.toBeInstanceOf(QueueOverflowError);

    gates.forEach((g) => g());
    await running;
    await pool.close();
  });

  it("keeps a connect failure a ConnectionError", async () => {
    const { pool } = makePool({
      ...strictTranslate,
      async createPool() {
        const err = new Error("connect ECONNREFUSED");
        err.code = "ECONNREFUSED";
        throw err;
      },
    });

    await expect(pool.query("SELECT :a", { a: 1 })).rejects.toBeInstanceOf(ConnectionError);
    await pool.close();
  });

  it("still translates a raw driver error", async () => {
    const { pool } = makePool({
      ...strictTranslate,
      async execute() {
        throw new Error('syntax error at or near "SELEC"');
      },
    });

    await expect(pool.query("SELECT :a", { a: 1 })).rejects.toBeInstanceOf(QueryError);
    await pool.close();
  });
});
