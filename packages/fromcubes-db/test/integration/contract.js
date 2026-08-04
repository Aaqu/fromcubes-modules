import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ManagedPool } = require('../../lib/pool.js');
const { UniqueViolationError, PoolClosedError } = require('../../lib/errors.js');

/**
 * Reads a column whatever case the server reported it in. A key lookup rather
 * than `row.a ?? row.A`, which would skip over a genuine null.
 */
function col(row, name) {
  if (Object.prototype.hasOwnProperty.call(row, name)) return row[name];
  const upper = name.toUpperCase();
  if (Object.prototype.hasOwnProperty.call(row, upper)) return row[upper];
  throw new Error(`No column ${name} in row: ${JSON.stringify(row)}`);
}

/**
 * One suite, run against every database. Whatever differs here is a real
 * portability bug in an adapter, not a quirk to work around in a flow.
 *
 * @param {object} spec
 * @param {string} spec.dialect
 * @param {() => Promise<object>} spec.start  boots the container, returns pool config
 * @param {() => Promise<void>} spec.stop
 * @param {string} spec.createTable
 * @param {string} spec.dropTable
 */
export function runContract(spec) {
  describe(`contract: ${spec.dialect}`, () => {
    /** @type {InstanceType<typeof ManagedPool>} */
    let pool;

    beforeAll(async () => {
      const config = await spec.start();
      pool = new ManagedPool({ dialect: spec.dialect, ...config });
      await pool.query(spec.dropTable, {}).catch(() => {});
      await pool.query(spec.createTable, {});
    });

    afterAll(async () => {
      if (pool) await pool.close();
      await spec.stop();
    });

    const insert = 'INSERT INTO users (name, full_name, age) VALUES (:name, :full, :age)';
    const clear = 'DELETE FROM users';

    it('round-trips a row', async () => {
      await pool.query(clear, {});
      const written = await pool.query(insert, { name: 'ann', full: 'Ann Lee', age: 30 });
      expect(written.rowCount).toBe(1);

      const read = await pool.query('SELECT name, age FROM users WHERE name = :name', {
        name: 'ann',
      });
      expect(read.rows).toHaveLength(1);
      expect(col(read.rows[0], 'name')).toBe('ann');
      expect(Number(col(read.rows[0], 'age'))).toBe(30);
    });

    it('stores a SQL injection payload as plain text and keeps the table', async () => {
      await pool.query(clear, {});
      const payload = "'; DROP TABLE users; --";

      await pool.query(insert, { name: payload, full: payload, age: 1 });

      const read = await pool.query('SELECT name FROM users WHERE name = :name', {
        name: payload,
      });
      expect(read.rows).toHaveLength(1);
      expect(col(read.rows[0], 'name')).toBe(payload);

      // The table is still there — the payload never reached the parser.
      const all = await pool.query('SELECT name FROM users', {});
      expect(all.rows).toHaveLength(1);
    });

    it('binds a UNION injection attempt as a value', async () => {
      await pool.query(clear, {});
      await pool.query(insert, { name: 'ann', full: 'Ann', age: 30 });

      const read = await pool.query('SELECT name FROM users WHERE name = :name', {
        name: "x' OR '1'='1",
      });
      expect(read.rows).toHaveLength(0);
    });

    it('expands a spread list', async () => {
      await pool.query(clear, {});
      for (const name of ['a', 'b', 'c']) {
        await pool.query(insert, { name, full: name, age: 1 });
      }

      const read = await pool.query('SELECT name FROM users WHERE name IN (:...names)', {
        names: ['a', 'c'],
      });
      expect(read.rows).toHaveLength(2);
    });

    it('matches nothing for an empty spread list', async () => {
      const read = await pool.query('SELECT name FROM users WHERE name IN (:...names)', {
        names: [],
      });
      expect(read.rows).toHaveLength(0);
    });

    it('reuses a repeated placeholder', async () => {
      await pool.query(clear, {});
      await pool.query(insert, { name: 'dup', full: 'dup', age: 5 });

      const read = await pool.query(
        'SELECT name FROM users WHERE name = :name OR full_name = :name',
        { name: 'dup' },
      );
      expect(read.rows).toHaveLength(1);
    });

    it('binds null', async () => {
      await pool.query(clear, {});
      await pool.query(insert, { name: 'nullish', full: null, age: null });

      const read = await pool.query('SELECT full_name, age FROM users WHERE name = :name', {
        name: 'nullish',
      });
      const row = read.rows[0];
      expect(col(row, 'full_name')).toBeNull();
      expect(col(row, 'age')).toBeNull();
    });

    it('round-trips unicode', async () => {
      await pool.query(clear, {});
      const text = 'żółć — 漢字 — 🙈';
      await pool.query(insert, { name: text, full: text, age: 1 });

      const read = await pool.query('SELECT name FROM users WHERE name = :name', { name: text });
      expect(col(read.rows[0], 'name')).toBe(text);
    });

    it('reports rows affected by UPDATE and DELETE', async () => {
      await pool.query(clear, {});
      for (const name of ['x', 'y']) {
        await pool.query(insert, { name, full: name, age: 1 });
      }

      const updated = await pool.query('UPDATE users SET age = :age WHERE age = :old', {
        age: 2,
        old: 1,
      });
      expect(updated.rowCount).toBe(2);

      const deleted = await pool.query('DELETE FROM users WHERE age = :age', { age: 2 });
      expect(deleted.rowCount).toBe(2);
    });

    it('maps a unique violation to one error type', async () => {
      await pool.query(clear, {});
      await pool.query(insert, { name: 'once', full: 'once', age: 1 });

      await expect(
        pool.query(insert, { name: 'once', full: 'once', age: 2 }),
      ).rejects.toBeInstanceOf(UniqueViolationError);
    });

    it('normalises column case', async () => {
      await pool.query(clear, {});
      await pool.query(insert, { name: 'case', full: 'Case Test', age: 1 });

      const read = await pool.query(
        'SELECT full_name FROM users WHERE name = :name',
        { name: 'case' },
        { caseStyle: 'camel' },
      );
      expect(read.rows[0].fullName).toBe('Case Test');
    });

    it('serves concurrent queries from a bounded pool', async () => {
      await pool.query(clear, {});
      const names = Array.from({ length: 40 }, (_, i) => `bulk${i}`);

      await Promise.all(names.map((name) => pool.query(insert, { name, full: name, age: 1 })));

      const read = await pool.query('SELECT name FROM users', {});
      expect(read.rows).toHaveLength(40);
    });

    it('closes without leaking sessions and refuses further work', async () => {
      const throwaway = new ManagedPool({
        dialect: spec.dialect,
        ...(await spec.start()),
        poolMax: 3,
      });
      await throwaway.query('SELECT name FROM users', {});
      await throwaway.close();

      expect(throwaway.state).toBe('closed');
      await expect(throwaway.query('SELECT name FROM users', {})).rejects.toBeInstanceOf(
        PoolClosedError,
      );
    });
  });
}
