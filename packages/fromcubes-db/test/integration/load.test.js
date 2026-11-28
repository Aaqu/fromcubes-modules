import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { GenericContainer, Wait } = require('testcontainers');
const { ManagedPool } = require('../../lib/pool.js');
const { QueueOverflowError, TimeoutError, PoolClosedError } = require('../../lib/errors.js');

/**
 * What happens to a live server when a flow suddenly sends it a lot at once,
 * and what happens to it when that flow is redeployed mid-storm.
 *
 * Runs against PostgreSQL because it is the one driver whose own pool queues
 * without any limit — if admission control works here, the dialects that also
 * limit it themselves are covered.
 */
describe('load and stability', () => {
  let container;
  let config;
  /** A second, independent connection used only to watch the server. */
  let observer;

  const APP = 'fromcubes-load-test';

  beforeAll(async () => {
    container = await new GenericContainer('postgres:17-alpine')
      .withEnvironment({ POSTGRES_USER: 'test', POSTGRES_PASSWORD: 'test', POSTGRES_DB: 'test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start();

    config = {
      dialect: 'postgres',
      host: container.getHost(),
      port: container.getMappedPort(5432),
      database: 'test',
      user: 'test',
      password: 'test',
      options: { application_name: APP },
    };

    observer = new ManagedPool({
      ...config,
      poolMax: 2,
      options: { application_name: 'fromcubes-load-observer' },
    });

    const setup = new ManagedPool({ ...config, poolMax: 2 });
    await setup.query('CREATE TABLE load_test (id SERIAL PRIMARY KEY, n INT)', {});
    await setup.close();
  }, 300_000);

  afterAll(async () => {
    if (observer) await observer.close();
    if (container) await container.stop();
  });

  /** How many connections this package currently holds open, server-side. */
  async function serverConnections() {
    const { rows } = await observer.query(
      'SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = :app',
      { app: APP },
    );
    return rows[0].n;
  }

  it('never opens more connections than poolMax, however many queries arrive', async () => {
    const poolMax = 4;
    const pool = new ManagedPool({ ...config, poolMax, queueMax: 500 });

    try {
      let peak = 0;
      const watcher = setInterval(async () => {
        try {
          peak = Math.max(peak, await serverConnections());
        } catch {
          // The observer losing a sample does not matter; the assertion after
          // the storm is the one that counts.
        }
      }, 25);

      const queries = Array.from({ length: 200 }, (_, i) =>
        pool.query('INSERT INTO load_test (n) VALUES (:n)', { n: i }),
      );
      const settled = await Promise.allSettled(queries);
      clearInterval(watcher);

      expect(settled.filter((r) => r.status === 'rejected')).toHaveLength(0);
      expect(peak).toBeLessThanOrEqual(poolMax);

      const { rows } = await pool.query('SELECT count(*)::int AS n FROM load_test', {});
      expect(rows[0].n).toBe(200);
    } finally {
      await pool.close();
    }
  }, 120_000);

  it('returns to idle after a storm — no slots or waiters left behind', async () => {
    const pool = new ManagedPool({ ...config, poolMax: 4, queueMax: 500 });

    try {
      await Promise.all(
        Array.from({ length: 300 }, (_, i) => pool.query('SELECT :n::int AS n', { n: i })),
      );
      expect(pool.stats).toMatchObject({ active: 0, waiting: 0, inflight: 0 });
    } finally {
      await pool.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await serverConnections()).toBe(0);
  }, 120_000);

  it('sheds load past the queue limit instead of holding every message', async () => {
    const pool = new ManagedPool({ ...config, poolMax: 2, queueMax: 5 });

    let settled;
    try {
      settled = await Promise.allSettled(
        Array.from({ length: 100 }, () => pool.query('SELECT pg_sleep(0.05)', {})),
      );
    } finally {
      await pool.close();
    }

    const rejected = settled.filter((r) => r.status === 'rejected');
    const fulfilled = settled.filter((r) => r.status === 'fulfilled');

    // Some get through, the rest are refused — and refused with an error that
    // says why, rather than by piling up until the process runs out of memory.
    expect(fulfilled.length).toBeGreaterThan(0);
    expect(rejected.length).toBeGreaterThan(0);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(QueueOverflowError);
    }
  }, 120_000);

  it('times out a query stuck behind a long one, without wedging the pool', async () => {
    // The connection's timeout is the ceiling — on PostgreSQL it becomes the
    // pool's statement_timeout, which a per-query value cannot raise. So the
    // connection is set generously and the queued query lowers it.
    const pool = new ManagedPool({ ...config, poolMax: 1, queueMax: 10, queryTimeoutMs: 5000 });

    try {
      const slow = pool.query('SELECT pg_sleep(1)', {});
      const queued = pool.query('SELECT 1', {}, { timeoutMs: 200 });

      // Nothing is wrong with the queued statement; it simply never got a slot.
      await expect(queued).rejects.toBeInstanceOf(TimeoutError);
      await slow;

      // The pool is still usable afterwards.
      const { rows } = await pool.query('SELECT 1 AS ok', {});
      expect(rows[0].ok).toBe(1);
      expect(pool.stats).toMatchObject({ active: 0, waiting: 0 });
    } finally {
      await pool.close();
    }
  }, 120_000);

  it('closes cleanly while queries are still arriving', async () => {
    const pool = new ManagedPool({ ...config, poolMax: 4, queueMax: 200 });

    const queries = Array.from({ length: 120 }, (_, i) =>
      pool.query('INSERT INTO load_test (n) VALUES (:n)', { n: 1000 + i }).catch((err) => err),
    );

    // Redeploy in the middle of the storm.
    await new Promise((resolve) => setTimeout(resolve, 30));
    await pool.close();

    const results = await Promise.all(queries);
    // Every single one settled: either it ran, or it was told the pool closed.
    expect(results).toHaveLength(120);
    for (const result of results) {
      if (result instanceof Error) {
        expect(result).toBeInstanceOf(PoolClosedError);
      }
    }

    expect(pool.state).toBe('closed');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await serverConnections()).toBe(0);
  }, 120_000);

  it('survives repeated open/close cycles under load', async () => {
    for (let cycle = 0; cycle < 10; cycle++) {
      const pool = new ManagedPool({ ...config, poolMax: 3, queueMax: 100 });
      await Promise.all(
        Array.from({ length: 30 }, (_, i) => pool.query('SELECT :n::int AS n', { n: i })),
      );
      await pool.close();
    }

    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await serverConnections()).toBe(0);
  }, 180_000);
});
