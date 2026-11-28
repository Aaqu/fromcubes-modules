import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { compile, unusedValueKeys } = require('../../lib/sql/compile.js');
const { parseSql } = require('../../lib/sql/parse.js');
const { ParameterError } = require('../../lib/errors.js');

const SQL = 'SELECT * FROM t WHERE a = :a AND b = :b';

describe('compile — placeholder syntax per dialect', () => {
  it('postgres uses $n positionally', () => {
    const c = compile(SQL, { a: 1, b: 2 }, 'postgres');
    expect(c.text).toBe('SELECT * FROM t WHERE a = $1 AND b = $2');
    expect(c.binding).toBe('positional');
    expect(c.values).toEqual([1, 2]);
  });

  it('mysql uses ?', () => {
    const c = compile(SQL, { a: 1, b: 2 }, 'mysql');
    expect(c.text).toBe('SELECT * FROM t WHERE a = ? AND b = ?');
    expect(c.values).toEqual([1, 2]);
  });

  it('mssql uses @pN', () => {
    const c = compile(SQL, { a: 1, b: 2 }, 'mssql');
    expect(c.text).toBe('SELECT * FROM t WHERE a = @p1 AND b = @p2');
    expect(c.binding).toBe('named');
    expect(c.values).toEqual({ p1: 1, p2: 2 });
  });

  it('oracle uses :pN', () => {
    const c = compile(SQL, { a: 1, b: 2 }, 'oracle');
    expect(c.text).toBe('SELECT * FROM t WHERE a = :p1 AND b = :p2');
    expect(c.values).toEqual({ p1: 1, p2: 2 });
  });
});

describe('compile — repeated placeholders', () => {
  const sql = 'SELECT :x, :x';

  it('reuses one binding where the dialect allows it', () => {
    expect(compile(sql, { x: 7 }, 'postgres').text).toBe('SELECT $1, $1');
    expect(compile(sql, { x: 7 }, 'mssql').values).toEqual({ p1: 7 });
    expect(compile(sql, { x: 7 }, 'oracle').values).toEqual({ p1: 7 });
  });

  it('repeats the value for mysql, which cannot reuse ?', () => {
    const c = compile(sql, { x: 7 }, 'mysql');
    expect(c.text).toBe('SELECT ?, ?');
    expect(c.values).toEqual([7, 7]);
  });
});

describe('compile — spread parameters', () => {
  it('expands an array into a list', () => {
    const c = compile('SELECT * FROM t WHERE id IN (:...ids)', { ids: [1, 2, 3] }, 'postgres');
    expect(c.text).toBe('SELECT * FROM t WHERE id IN ($1, $2, $3)');
    expect(c.values).toEqual([1, 2, 3]);
  });

  it('renders an empty list as NULL so the statement stays valid', () => {
    const c = compile('SELECT * FROM t WHERE id IN (:...ids)', { ids: [] }, 'postgres');
    expect(c.text).toBe('SELECT * FROM t WHERE id IN (NULL)');
    expect(c.values).toEqual([]);
  });

  it('keeps a plain :name bound as a single value, arrays included', () => {
    const c = compile('SELECT * FROM t WHERE tags = :tags', { tags: ['a', 'b'] }, 'postgres');
    expect(c.text).toBe('SELECT * FROM t WHERE tags = $1');
    expect(c.values).toEqual([['a', 'b']]);
  });

  it('rejects a spread parameter that is not an array', () => {
    expect(() => compile('SELECT :...ids', { ids: 5 }, 'postgres')).toThrow(ParameterError);
  });
});

describe('compile — missing values', () => {
  it('names every missing parameter', () => {
    expect(() => compile(SQL, { a: 1 }, 'postgres')).toThrow(/Missing value for parameter: :b/);
  });

  it('treats undefined as missing by default', () => {
    expect(() => compile(SQL, { a: 1, b: undefined }, 'postgres')).toThrow(ParameterError);
  });

  it('binds undefined as NULL when asked', () => {
    const c = compile(SQL, { a: 1, b: undefined }, 'postgres', { undefinedAsNull: true });
    expect(c.values).toEqual([1, null]);
  });

  it('binds an explicit null without complaint', () => {
    expect(compile(SQL, { a: 1, b: null }, 'postgres').values).toEqual([1, null]);
  });
});

describe('compile — misc', () => {
  it('accepts a pre-parsed statement', () => {
    const parsed = parseSql(SQL, 'postgres');
    expect(compile(parsed, { a: 1, b: 2 }, 'postgres').text).toBe(
      'SELECT * FROM t WHERE a = $1 AND b = $2',
    );
  });

  it('refuses a statement parsed for another dialect', () => {
    const parsed = parseSql(SQL, 'mssql');
    expect(() => compile(parsed, { a: 1, b: 2 }, 'postgres')).toThrow(ParameterError);
  });

  it('reports values no placeholder uses', () => {
    const parsed = parseSql(SQL, 'postgres');
    expect(unusedValueKeys(parsed, { a: 1, b: 2, c: 3 })).toEqual(['c']);
  });

  it('preserves comments and literals verbatim', () => {
    const c = compile("SELECT 'x:y' /* :z */ , :a", { a: 1 }, 'postgres');
    expect(c.text).toBe("SELECT 'x:y' /* :z */ , $1");
  });
});

describe('compile — SQLite', () => {
  it('uses ? like MySQL', () => {
    const c = compile(SQL, { a: 1, b: 2 }, 'sqlite');
    expect(c.text).toBe('SELECT * FROM t WHERE a = ? AND b = ?');
    expect(c.values).toEqual([1, 2]);
  });

  it('repeats the value for a reused placeholder', () => {
    const c = compile('SELECT :x, :x', { x: 7 }, 'sqlite');
    expect(c.text).toBe('SELECT ?, ?');
    expect(c.values).toEqual([7, 7]);
  });

  it('treats both [brackets] and `backticks` as identifiers', () => {
    // SQLite accepts them for SQL Server and MySQL compatibility.
    expect(compile('SELECT [a:b], `c:d`, :real', { real: 1 }, 'sqlite').values).toEqual([1]);
  });
});
