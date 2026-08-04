import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ManagedPool, STATES } = require('../../lib/pool.js');
const {
  PoolClosedError,
  TimeoutError,
  ConnectionError,
  QueryError,
} = require('../../lib/errors.js');

/** A driver stand-in that records every pool it hands out and every close. */
function fakeAdapter(overrides = {}) {
  const state = { created: 0, closed: 0, executed: [], pools: [] };

  const adapter = {
    dialect: 'postgres',
    async createPool(config) {
      state.created++;
      const pool = { id: state.created, onPoolError: config.onPoolError };
      state.pools.push(pool);
      return pool;
    },
    async execute(pool, compiled) {
      state.executed.push(compiled);
      return { rows: [{ ID: 1, FIRST_NAME: 'a' }], rowCount: 1 };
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
  const pool = new ManagedPool({ dialect: 'postgres', adapter, ...config });
  return { pool, state };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('ManagedPool — lifecycle', () => {
  it('does not connect until the first query', async () => {
    const { pool, state } = makePool();
    expect(state.created).toBe(0);
    expect(pool.state).toBe(STATES.IDLE);

    await pool.query('SELECT :a', { a: 1 });
    expect(state.created).toBe(1);
    expect(pool.state).toBe(STATES.READY);

    await pool.close();
  });

  it('opens one driver pool for concurrent first queries', async () => {
    const { pool, state } = makePool();
    await Promise.all([
      pool.query('SELECT :a', { a: 1 }),
      pool.query('SELECT :a', { a: 2 }),
      pool.query('SELECT :a', { a: 3 }),
    ]);
    expect(state.created).toBe(1);
    await pool.close();
  });

  it('closes the driver pool exactly once', async () => {
    const { pool, state } = makePool();
    await pool.query('SELECT :a', { a: 1 });

    await Promise.all([pool.close(), pool.close()]);
    await pool.close();

    expect(state.closed).toBe(1);
    expect(pool.state).toBe(STATES.CLOSED);
  });

  it('refuses queries once closing', async () => {
    const { pool } = makePool();
    await pool.query('SELECT :a', { a: 1 });
    await pool.close();

    await expect(pool.query('SELECT :a', { a: 1 })).rejects.toBeInstanceOf(PoolClosedError);
  });

  it('never leaves a status listener behind after close', async () => {
    const { pool } = makePool();
    pool.onStatus(() => {});
    await pool.query('SELECT :a', { a: 1 });
    await pool.close();

    expect(pool._listeners.size).toBe(0);
  });
});

describe('ManagedPool — reference counting', () => {
  it('keeps the pool while any node holds it', async () => {
    const { pool, state } = makePool();
    pool.retain();
    pool.retain();
    await pool.query('SELECT :a', { a: 1 });

    await pool.release();
    expect(state.closed).toBe(0);
    expect(pool.state).toBe(STATES.READY);

    await pool.release();
    expect(state.closed).toBe(1);
    expect(pool.state).toBe(STATES.CLOSED);
  });

  it('does not go negative when released too often', async () => {
    const { pool } = makePool();
    pool.retain();
    await pool.release();
    await pool.release();
    expect(pool.refs).toBe(0);
  });
});

describe('ManagedPool — draining', () => {
  it('waits for in-flight queries before closing', async () => {
    let finish;
    const { pool, state } = makePool({
      async execute() {
        await new Promise((resolve) => {
          finish = resolve;
        });
        return { rows: [], rowCount: 0 };
      },
    });

    const inflight = pool.query('SELECT :a', { a: 1 });
    await vi.waitFor(() => expect(pool.inflightCount).toBe(1));

    const closing = pool.close();
    expect(state.closed).toBe(0);

    finish();
    await inflight;
    await closing;
    expect(state.closed).toBe(1);
  });

  it('gives up on a hung query after drainMs and still closes', async () => {
    const { pool, state } = makePool(
      {
        async execute() {
          return new Promise(() => {}); // never settles
        },
      },
      { queryTimeoutMs: 0 },
    );

    pool.query('SELECT :a', { a: 1 }).catch(() => {});
    await vi.waitFor(() => expect(pool.inflightCount).toBe(1));

    await pool.close({ drainMs: 20 });
    expect(state.closed).toBe(1);
    expect(pool.inflightCount).toBe(0);
  });
});

describe('ManagedPool — failures', () => {
  it('surfaces a connect failure and backs off before retrying', async () => {
    let attempts = 0;
    const { pool } = makePool({
      async createPool() {
        attempts++;
        throw new ConnectionError('refused');
      },
    });

    await expect(pool.query('SELECT :a', { a: 1 })).rejects.toBeInstanceOf(ConnectionError);
    // The retry gate is still closed, so this fails without touching the driver.
    await expect(pool.query('SELECT :a', { a: 1 })).rejects.toBeInstanceOf(ConnectionError);
    expect(attempts).toBe(1);
    expect(pool.state).toBe(STATES.FAILED);

    await pool.close();
  });

  it('drops the pool when the driver reports it is broken', async () => {
    const { pool, state } = makePool();
    await pool.query('SELECT :a', { a: 1 });

    state.pools[0].onPoolError(new ConnectionError('server closed the connection'));
    expect(pool.state).toBe(STATES.FAILED);
    await vi.waitFor(() => expect(state.closed).toBe(1));

    await pool.close();
  });

  it('times out a slow query without leaking the timer', async () => {
    const { pool } = makePool(
      {
        async execute() {
          return new Promise(() => {});
        },
      },
      { queryTimeoutMs: 25 },
    );

    await expect(pool.query('SELECT :a', { a: 1 })).rejects.toBeInstanceOf(TimeoutError);
    expect(pool.inflightCount).toBe(0);

    await pool.close({ drainMs: 10 });
  });
});

describe('ManagedPool — query path', () => {
  it('binds values as parameters and never into the SQL text', async () => {
    const { pool, state } = makePool();
    await pool.query('SELECT * FROM t WHERE a = :a', { a: "'; DROP TABLE t; --" });

    expect(state.executed[0].text).toBe('SELECT * FROM t WHERE a = $1');
    expect(state.executed[0].values).toEqual(["'; DROP TABLE t; --"]);

    await pool.close();
  });

  it('parses each statement once', async () => {
    const { pool } = makePool();
    await pool.query('SELECT :a', { a: 1 });
    await pool.query('SELECT :a', { a: 2 });
    expect(pool._parsed.size).toBe(1);
    await pool.close();
  });

  it('normalises column case on request', async () => {
    const { pool } = makePool();
    const result = await pool.query('SELECT :a', { a: 1 }, { caseStyle: 'camel' });
    expect(result.rows).toEqual([{ id: 1, firstName: 'a' }]);
    await pool.close();
  });

  it('reports the compiled SQL for debugging', async () => {
    const { pool } = makePool();
    const result = await pool.query('SELECT :a', { a: 1 });
    expect(result.sql).toBe('SELECT $1');
    await pool.close();
  });
});
