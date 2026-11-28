import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { coerceParam, parseTypeSpec, PARAM_TYPES } = require('../../lib/params.js');
const { ParameterError } = require('../../lib/errors.js');

describe('coerceParam — pass-through', () => {
  it('leaves everything alone without a declared type', () => {
    expect(coerceParam('x', 'abc')).toBe('abc');
    expect(coerceParam('x', 'abc', 'auto')).toBe('abc');
    expect(coerceParam('x', { a: 1 }, 'auto')).toEqual({ a: 1 });
  });

  it('passes null and undefined through whatever the type', () => {
    for (const type of PARAM_TYPES) {
      expect(coerceParam('x', null, type)).toBeNull();
      expect(coerceParam('x', undefined, type)).toBeUndefined();
    }
  });

  it('rejects an unknown type', () => {
    expect(() => coerceParam('x', 1, 'timestamptz')).toThrow(/unknown type "timestamptz"/);
  });
});

describe('coerceParam — string', () => {
  it('accepts a string and converts scalars', () => {
    expect(coerceParam('x', 'abc', 'string')).toBe('abc');
    expect(coerceParam('x', 42, 'string')).toBe('42');
    expect(coerceParam('x', true, 'string')).toBe('true');
    expect(coerceParam('x', 10n, 'string')).toBe('10');
  });

  it('converts a Date to ISO', () => {
    const date = new Date('2026-08-04T10:00:00.000Z');
    expect(coerceParam('x', date, 'string')).toBe('2026-08-04T10:00:00.000Z');
  });

  it('rejects an object rather than storing [object Object]', () => {
    expect(() => coerceParam('x', { a: 1 }, 'string')).toThrow(ParameterError);
  });
});

describe('coerceParam — number and integer', () => {
  it('accepts numbers and numeric strings', () => {
    expect(coerceParam('x', 4.5, 'number')).toBe(4.5);
    expect(coerceParam('x', ' 4.5 ', 'number')).toBe(4.5);
    expect(coerceParam('x', '7', 'integer')).toBe(7);
  });

  it('rejects junk', () => {
    expect(() => coerceParam('age', 'abc', 'number')).toThrow(
      /Parameter :age — expected a number, got string "abc"/,
    );
    expect(() => coerceParam('x', '', 'number')).toThrow(ParameterError);
    expect(() => coerceParam('x', NaN, 'number')).toThrow(ParameterError);
    expect(() => coerceParam('x', Infinity, 'number')).toThrow(ParameterError);
    expect(() => coerceParam('x', true, 'number')).toThrow(ParameterError);
  });

  it('rejects a fraction for integer', () => {
    expect(() => coerceParam('x', 4.5, 'integer')).toThrow(/expected an integer/);
  });
});

describe('coerceParam — boolean', () => {
  it('accepts booleans and the usual words', () => {
    expect(coerceParam('x', true, 'boolean')).toBe(true);
    expect(coerceParam('x', 'TRUE', 'boolean')).toBe(true);
    expect(coerceParam('x', 'no', 'boolean')).toBe(false);
    expect(coerceParam('x', 1, 'boolean')).toBe(true);
    expect(coerceParam('x', 0, 'boolean')).toBe(false);
  });

  it('rejects anything else', () => {
    expect(() => coerceParam('x', 'maybe', 'boolean')).toThrow(ParameterError);
    expect(() => coerceParam('x', 2, 'boolean')).toThrow(ParameterError);
  });
});

describe('coerceParam — date', () => {
  it('accepts a Date, an ISO string and an epoch number', () => {
    const date = new Date('2026-08-04T10:00:00.000Z');
    expect(coerceParam('x', date, 'date')).toBe(date);
    expect(coerceParam('x', '2026-08-04T10:00:00.000Z', 'date')).toEqual(date);
    expect(coerceParam('x', date.getTime(), 'date')).toEqual(date);
  });

  it('rejects an unparseable date', () => {
    expect(() => coerceParam('x', 'not a date', 'date')).toThrow(ParameterError);
    expect(() => coerceParam('x', new Date('nope'), 'date')).toThrow(/expected a valid date/);
  });
});

describe('coerceParam — json', () => {
  it('passes objects and arrays through', () => {
    expect(coerceParam('x', { a: 1 }, 'json')).toEqual({ a: 1 });
    expect(coerceParam('x', [1, 2], 'json')).toEqual([1, 2]);
  });

  it('parses a JSON string', () => {
    expect(coerceParam('x', '{"a":1}', 'json')).toEqual({ a: 1 });
  });

  it('rejects invalid JSON', () => {
    expect(() => coerceParam('x', '{nope', 'json')).toThrow(/expected valid JSON/);
  });
});

describe('coerceParam — buffer', () => {
  it('accepts a Buffer and a Uint8Array', () => {
    const buf = Buffer.from('hi');
    expect(coerceParam('x', buf, 'buffer')).toBe(buf);
    expect(coerceParam('x', new Uint8Array([1, 2]), 'buffer')).toEqual(Buffer.from([1, 2]));
  });

  it('decodes a base64 string', () => {
    expect(coerceParam('x', Buffer.from('hi').toString('base64'), 'buffer').toString()).toBe('hi');
  });

  it('rejects a number', () => {
    expect(() => coerceParam('x', 5, 'buffer')).toThrow(ParameterError);
  });
});

describe('coerceParam — arrays for spread parameters', () => {
  it('checks every element', () => {
    expect(coerceParam('ids', ['1', '2', 3], 'integer')).toEqual([1, 2, 3]);
  });

  it('names the offending element', () => {
    expect(() => coerceParam('ids', [1, 'x', 3], 'integer')).toThrow(
      /Parameter :ids\[1\] — expected an integer/,
    );
  });

  it('leaves nulls inside the list alone', () => {
    expect(coerceParam('ids', [1, null, 3], 'integer')).toEqual([1, null, 3]);
  });

  it('treats an array as the value itself for json', () => {
    expect(coerceParam('tags', ['a', 'b'], 'json')).toEqual(['a', 'b']);
  });
});

describe('parseTypeSpec', () => {
  it('splits a plain type', () => {
    expect(parseTypeSpec('varchar')).toMatchObject({ name: 'varchar', unsigned: false, isMax: false });
    expect(parseTypeSpec('  TIMESTAMP  WITH   TIME ZONE ').name).toBe('timestamp with time zone');
  });

  it('reads a length, a precision and a scale', () => {
    expect(parseTypeSpec('varchar(50)')).toMatchObject({ name: 'varchar', length: 50 });
    expect(parseTypeSpec('numeric(10,2)')).toMatchObject({ precision: 10, scale: 2 });
  });

  it("reads Oracle's length semantics from inside the brackets", () => {
    expect(parseTypeSpec('varchar2(50 CHAR)')).toMatchObject({ length: 50, charSemantics: 'char' });
    expect(parseTypeSpec('varchar2(50 byte)')).toMatchObject({ length: 50, charSemantics: 'byte' });
  });

  it('reads (max) and the unsigned modifier', () => {
    expect(parseTypeSpec('varchar(max)')).toMatchObject({ name: 'varchar', isMax: true });
    expect(parseTypeSpec('int unsigned')).toMatchObject({ name: 'int', unsigned: true });
    expect(parseTypeSpec('tinyint(3) UNSIGNED')).toMatchObject({ name: 'tinyint', unsigned: true });
  });

  it('rejects what it cannot read', () => {
    expect(() => parseTypeSpec('varchar(50')).toThrow(/closing bracket/);
    expect(() => parseTypeSpec('varchar(fifty)')).toThrow(/not a number/);
    expect(() => parseTypeSpec('numeric(1,2,3)')).toThrow(/at most two arguments/);
  });
});

describe('column types — length', () => {
  // "ółć" is three characters and six UTF-8 bytes. Which of those numbers the
  // check uses is the difference between a correct varchar(4) and a wrong one.
  it('counts characters on PostgreSQL and bytes on SQL Server', () => {
    expect(coerceParam('x', 'ółć', 'varchar(4)', 'postgres')).toBe('ółć');
    expect(() => coerceParam('x', 'ółć', 'varchar(4)', 'mssql')).toThrow(
      /expected at most 4 bytes for varchar\(4\), got 6/,
    );
  });

  it('counts byte-pairs for nvarchar', () => {
    expect(coerceParam('x', 'ółć', 'nvarchar(3)', 'mssql')).toBe('ółć');
    expect(() => coerceParam('x', 'abcd', 'nvarchar(3)', 'mssql')).toThrow(/at most 3 byte-pairs/);
  });

  it('honours Oracle CHAR semantics over the default byte ones', () => {
    expect(() => coerceParam('x', 'ółć', 'varchar2(4)', 'oracle')).toThrow(/at most 4 bytes/);
    expect(coerceParam('x', 'ółć', 'varchar2(4 char)', 'oracle')).toBe('ółć');
  });

  it('enforces a length SQLite itself would ignore', () => {
    expect(() => coerceParam('x', 'abcdef', 'varchar(5)', 'sqlite')).toThrow(/at most 5 characters/);
  });

  it('rejects a declared length the database could not have', () => {
    expect(() => coerceParam('x', 'a', 'varchar(9000)', 'mssql')).toThrow(
      /varchar\(9000\) exceeds the maximum of 8000/,
    );
  });

  it('allows (max) only where the product has one', () => {
    expect(coerceParam('x', 'abc', 'varchar(max)', 'mssql')).toBe('abc');
    expect(() => coerceParam('x', 'abc', 'varchar(max)', 'postgres')).toThrow(/no \(max\) form/);
  });

  it('measures a buffer in bytes', () => {
    expect(() => coerceParam('x', Buffer.from('abcdef'), 'varbinary(5)', 'mysql')).toThrow(
      /at most 5 bytes/,
    );
  });
});

describe('column types — ranges and precision', () => {
  it('applies the range the product actually has', () => {
    expect(() => coerceParam('x', 200, 'tinyint', 'mysql')).toThrow(/outside tinyint \(-128 to 127\)/);
    expect(coerceParam('x', 200, 'tinyint', 'mssql')).toBe(200);
    expect(coerceParam('x', 200, 'tinyint unsigned', 'mysql')).toBe(200);
  });

  it('catches an integer beyond what a double can tell apart', () => {
    expect(() => coerceParam('x', 3e9, 'integer', 'postgres')).toThrow(/outside integer/);
    expect(coerceParam('x', 2147483647, 'integer', 'postgres')).toBe(2147483647);
  });

  it('rejects more digits than the precision leaves room for', () => {
    expect(coerceParam('x', 123.456, 'numeric(5,2)', 'postgres')).toBe(123.456);
    expect(() => coerceParam('x', 12345.6, 'numeric(5,2)', 'postgres')).toThrow(
      /needs 5 digits before the point, numeric\(5,2\) allows 3/,
    );
  });

  it('holds each product to its own scale limit', () => {
    expect(coerceParam('x', 1, 'decimal(40,35)', 'mariadb')).toBe(1);
    expect(() => coerceParam('x', 1, 'decimal(40,35)', 'mysql')).toThrow(/scale of at most 30/);
  });
});

describe('column types — the seam with the plain JS types', () => {
  it('leaves the eight generic names working exactly as before', () => {
    for (const type of PARAM_TYPES) {
      expect(coerceParam('x', null, type, 'postgres')).toBeNull();
    }
    expect(coerceParam('x', 42, 'string', 'postgres')).toBe('42');
    expect(coerceParam('x', 'abc', 'auto', 'mssql')).toBe('abc');
    expect(coerceParam('x', new Uint8Array([1, 2]), 'buffer', 'oracle')).toEqual(Buffer.from([1, 2]));
  });

  it('names the database when the type is not one of its own', () => {
    expect(() => coerceParam('x', 1, 'varchar2(10)', 'postgres')).toThrow(
      /postgres has no type "varchar2\(10\)"/,
    );
  });

  it('checks every element of a spread parameter', () => {
    expect(() => coerceParam('ids', [1, 99999, 3], 'smallint', 'postgres')).toThrow(
      /Parameter :ids\[1\] — 99999 is outside smallint/,
    );
  });

  it('still treats an array as the value itself for a json column', () => {
    expect(coerceParam('tags', ['a', 'b'], 'jsonb', 'postgres')).toEqual(['a', 'b']);
  });
});
