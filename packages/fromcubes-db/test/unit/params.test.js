import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { coerceParam, PARAM_TYPES } = require('../../lib/params.js');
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
