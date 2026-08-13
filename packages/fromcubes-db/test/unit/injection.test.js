import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { compile } = require('../../lib/sql/compile.js');
const { coerceParam } = require('../../lib/params.js');
const { PRODUCT_IDS } = require('../../lib/sql/dialect.js');

/**
 * The core guarantee of this package: the SQL text handed to the driver depends
 * only on the SQL the user typed, never on the values flowing through msg.
 */
const HOSTILE = [
  "'; DROP TABLE users; --",
  '1 OR 1=1',
  "' OR '1'='1",
  "admin'--",
  "'; EXEC xp_cmdshell('dir'); --",
  '1; DELETE FROM users',
  "\\'; DROP TABLE users; --",
  "x' UNION SELECT password FROM users --",
  ':injected',
  ':...injected',
  '$1',
  '@p1',
  '?',
  '*/ DROP TABLE users; /*',
  '$tag$',
  'żółć 🙈',
  "'".repeat(1000),
];

const SQL = 'SELECT * FROM users WHERE name = :name AND role = :role';

describe.each(PRODUCT_IDS)('injection resistance (%s)', (dialect) => {
  const baseline = compile(SQL, { name: 'ok', role: 'ok' }, dialect).text;

  it.each(HOSTILE)('produces identical SQL text for %j', (payload) => {
    const compiled = compile(SQL, { name: payload, role: payload }, dialect);
    expect(compiled.text).toBe(baseline);
  });

  it('passes hostile values through untouched as parameters', () => {
    const payload = "'; DROP TABLE users; --";
    const compiled = compile(SQL, { name: payload, role: 'user' }, dialect);
    const values = Array.isArray(compiled.values)
      ? compiled.values
      : Object.values(compiled.values);
    expect(values).toContain(payload);
    expect(compiled.text).not.toContain('DROP');
  });

  it('never lets a value add a placeholder', () => {
    const compiled = compile(SQL, { name: ':role', role: 'x' }, dialect);
    const count = Array.isArray(compiled.values)
      ? compiled.values.length
      : Object.keys(compiled.values).length;
    expect(count).toBe(2);
  });

  it('keeps spread lists parameterised', () => {
    const ids = ['1); DROP TABLE users; --', 2, 3];
    const compiled = compile('SELECT * FROM t WHERE id IN (:...ids)', { ids }, dialect);
    expect(compiled.text).not.toContain('DROP');
    const values = Array.isArray(compiled.values)
      ? compiled.values
      : Object.values(compiled.values);
    expect(values).toEqual(ids);
  });

  it('emits the same SQL whatever column type a parameter was declared as', () => {
    // A declared column type is read in lib/params.js, before binding, and has
    // no way into the statement. The day someone reaches for a CAST to make it
    // "help the driver", this is the test that says no.
    const declared = ['auto', 'string', 'varchar(50)', 'numeric(10,2)', 'int', 'varchar(max)'];
    for (const as of declared) {
      let value;
      try {
        value = coerceParam('name', 'ok', as, dialect);
      } catch {
        continue; // not a type this product has; the check itself is elsewhere
      }
      expect(compile(SQL, { name: value, role: 'ok' }, dialect).text).toBe(baseline);
    }
  });

  it('does not treat a hostile key in the value bag as a placeholder', () => {
    const compiled = compile(
      SQL,
      {
        name: 'a',
        role: 'b',
        'x; DROP TABLE users; --': 'c',
      },
      dialect,
    );
    expect(compiled.text).toBe(baseline);
  });
});
