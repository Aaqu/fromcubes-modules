import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { coerceParam } = require('../../../lib/params.js');
const { ParameterError } = require('../../../lib/errors.js');
const { typesFor } = require('../../../lib/sql/types.js');
const { toSqliteValue } = require('../../../lib/adapters/sqlite.js');
const { DatabaseSync } = require('node:sqlite');

/**
 * Value validation for every column type the `sqlite` product offers.
 *
 * SQLite is the one product where none of this is the database talking. The
 * reference says it outright — the numbers in `VARCHAR(5)` "are ignored by
 * SQLite" — and a column with `VARCHAR(5)` affinity will happily store a
 * megabyte of text, or an integer, or a blob. So every rejection below is ours
 * and only ours.
 *
 * That is the point of the feature here rather than an argument against it: a
 * flow that says "column x is varchar(25)" gets the same answer on SQLite that
 * it would get on PostgreSQL, which is what makes a flow portable between the
 * two. Where a check exists purely because we chose it, the comment says so.
 *
 * Source for everything SQLite *does* impose: https://www.sqlite.org/datatype3.html
 * and https://www.sqlite.org/limits.html.
 */

const sqlite = (value, type, name = 'x') => coerceParam(name, value, type, 'sqlite');

/**
 * What SQLite really stores for a value. node:sqlite takes null, numbers,
 * bigints, strings and Uint8Arrays and refuses everything else — a JS boolean
 * throws and a Date binds as NULL — so the adapter converts on the way in.
 * That conversion is where it belongs: which shape a driver wants is the
 * driver's business, not the user's declared column type, and it has to work
 * for an `auto` parameter that declared no type at all. The tests below take
 * the same route a deployed flow does: coerceParam, then the adapter.
 */
function store(value) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE t (v)');
    db.prepare('INSERT INTO t (v) VALUES (?)').run(value);
    const read = db.prepare('SELECT v, typeof(v) AS affinity FROM t');
    read.setReadBigInts(true);
    const [row] = read.all();
    return { value: row.v, affinity: row.affinity };
  } finally {
    db.close();
  }
}

describe('sqlite — the list this file has to cover', () => {
  it('has a case for every type the product offers', () => {
    expect(Object.keys(typesFor('sqlite')).sort()).toEqual(
      [
        'blob',
        'boolean',
        'char',
        'date',
        'datetime',
        'integer',
        'json',
        'numeric',
        'real',
        'text',
        'varchar',
      ].sort(),
    );
  });
});

describe('sqlite — integer', () => {
  it('accepts the ordinary middle of the range', () => {
    expect(sqlite(0, 'integer')).toBe(0);
    expect(sqlite(42, 'integer')).toBe(42);
    expect(sqlite('42', 'integer')).toBe(42);
  });

  // A BigInt inside the safe range is the same number either way, and turning it
  // into one would change what every other product returns for the same input.
  it('leaves a small BigInt as a plain number', () => {
    expect(sqlite(7n, 'integer')).toBe(7);
  });

  // SQLite's INTEGER is a 64-bit signed value. 9223372036854775807 has 19
  // significant digits and a double carries 15, so `Number` rounds it *up* to
  // 9223372036854775808 — past the maximum, and silently. Nothing about that is
  // visible in the result: it is still a finite integer-looking number.
  it('keeps the 64-bit maximum exact instead of rounding it to a double', () => {
    expect(sqlite(9223372036854775807n, 'integer')).toBe(9223372036854775807n);
    expect(sqlite(9223372036854775807n, 'integer')).not.toBe(9223372036854775808);
    expect(Number.isInteger(sqlite(9223372036854775807n, 'integer'))).toBe(false);
  });

  it('keeps the 64-bit minimum exact as well', () => {
    expect(sqlite(-9223372036854775808n, 'integer')).toBe(-9223372036854775808n);
  });

  // An id arriving from an HTTP node or an MQTT payload is a string, and it is
  // exactly as lossy through `Number` as the BigInt is. Above the safe range the
  // only lossless JS carrier node:sqlite will bind is a BigInt, so that is what
  // the check hands back.
  it('keeps a numeric string beyond 2^53 exact', () => {
    expect(sqlite('9223372036854775807', 'integer')).toBe(9223372036854775807n);
    expect(sqlite('-9223372036854775808', 'integer')).toBe(-9223372036854775808n);
  });

  it('rejects one past the maximum', () => {
    expect(() => sqlite(9223372036854775808n, 'integer')).toThrow(ParameterError);
    expect(() => sqlite('9223372036854775808', 'integer')).toThrow(/outside integer/);
  });

  it('rejects one below the minimum', () => {
    expect(() => sqlite(-9223372036854775809n, 'integer')).toThrow(/outside integer/);
  });

  // The round trip is what makes the claim real rather than theoretical:
  // node:sqlite binds a BigInt and gives the same BigInt back.
  it('binds the exact maximum and reads it back unchanged', () => {
    const stored = store(sqlite(9223372036854775807n, 'integer'));
    expect(stored.affinity).toBe('integer');
    expect(stored.value).toBe(9223372036854775807n);
  });

  it('rejects a fraction and a non-number', () => {
    expect(() => sqlite(4.5, 'integer')).toThrow(/expected an integer/);
    expect(() => sqlite('abc', 'integer')).toThrow(ParameterError);
    expect(() => sqlite({ id: 1 }, 'integer')).toThrow(ParameterError);
  });

  it('names the parameter it is complaining about', () => {
    expect(() => sqlite(9223372036854775808n, 'integer', 'user_id')).toThrow(/Parameter :user_id/);
  });
});

describe('sqlite — real', () => {
  it('accepts doubles, including the extremes a double can hold', () => {
    expect(sqlite(1.5, 'real')).toBe(1.5);
    expect(sqlite('-2.25', 'real')).toBe(-2.25);
    expect(sqlite(Number.MAX_VALUE, 'real')).toBe(1.7976931348623157e308);
    expect(sqlite(5e-324, 'real')).toBe(5e-324);
  });

  // REAL is an IEEE 754 double and SQLite has no spelling for NaN: it stores
  // NULL instead. Silently turning a value into a NULL is the kind of thing that
  // shows up three days later as a missing row, so it is rejected here.
  it('rejects NaN and both infinities', () => {
    expect(() => sqlite(NaN, 'real')).toThrow(ParameterError);
    expect(() => sqlite(Infinity, 'real')).toThrow(ParameterError);
    expect(() => sqlite(-Infinity, 'real')).toThrow(ParameterError);
  });

  // A string overflows to Infinity on the way through `Number`, which is the
  // only form this can arrive in — the literal 1.8e309 is already Infinity to
  // the parser.
  it('rejects a magnitude past what a double can represent', () => {
    expect(() => sqlite('1.8e309', 'real')).toThrow(ParameterError);
    expect(() => sqlite('-1.8e309', 'real')).toThrow(ParameterError);
  });

  it('rejects a wrong kind of value', () => {
    expect(() => sqlite('abc', 'real')).toThrow(/expected a number/);
    expect(() => sqlite(true, 'real')).toThrow(ParameterError);
  });
});

describe('sqlite — numeric', () => {
  // NUMERIC affinity has no precision and no scale in SQLite at all: the engine
  // will not round, will not overflow and will not complain. The user may still
  // write numeric(10,2) because that is what the column says on the PostgreSQL
  // deployment of the same flow, and the check they get here is the same one.
  it('accepts a value that fits the declared precision', () => {
    expect(sqlite(12345678.91, 'numeric(10,2)')).toBe(12345678.91);
    expect(sqlite('12.34', 'numeric(10,2)')).toBe(12.34);
    expect(sqlite(-1, 'numeric(10,2)')).toBe(-1);
  });

  // Precision counts the digits left of the point: 10 total minus a scale of 2
  // leaves room for 8. The ninth is the boundary+1.
  it('rejects one digit too many before the point', () => {
    expect(() => sqlite(123456789.1, 'numeric(10,2)')).toThrow(
      /needs 9 digits before the point, numeric\(10,2\) allows 8/,
    );
  });

  // Digits to the right are a rounding on every product, not an overflow, so
  // they are accepted here too — and on SQLite not even the rounding happens.
  it('accepts more decimals than the scale, because that is a rounding', () => {
    expect(sqlite(1.239, 'numeric(10,2)')).toBe(1.239);
  });

  // SQLite documents no ceiling on either argument, so an absurd declaration is
  // not ours to reject; only the value is checked against it.
  it('accepts a precision no other product would allow', () => {
    expect(sqlite(1, 'numeric(1000,500)')).toBe(1);
  });

  it('checks nothing but the kind when no precision is declared', () => {
    expect(sqlite(1e30, 'numeric')).toBe(1e30);
    expect(() => sqlite('abc', 'numeric')).toThrow(/expected a number/);
  });
});

describe('sqlite — text', () => {
  it('accepts strings of any length, having no declared one', () => {
    expect(sqlite('hello', 'text')).toBe('hello');
    expect(sqlite('', 'text')).toBe('');
    expect(sqlite('a'.repeat(262144), 'text')).toHaveLength(262144);
  });

  // The one ceiling SQLite really has is SQLITE_MAX_LENGTH, 1000000000 bytes by
  // default (https://www.sqlite.org/limits.html). Nothing here allocates near
  // it — the check that matters is on the *declaration*, which costs nothing.
  it('rejects a declared length past SQLITE_MAX_LENGTH', () => {
    expect(() => sqlite('a', 'varchar(2000000000)')).toThrow(/exceeds the maximum of 1000000000/);
    expect(() => sqlite(Buffer.from('a'), 'blob(1000000001)')).toThrow(
      /exceeds the maximum of 1000000000/,
    );
  });

  it('accepts a declaration right at the ceiling', () => {
    expect(sqlite('a', 'varchar(1000000000)')).toBe('a');
  });

  it('rejects an object rather than storing [object Object]', () => {
    expect(() => sqlite({ a: 1 }, 'text')).toThrow(/expected a string/);
  });
});

describe('sqlite — varchar and char', () => {
  it('accepts a value that just fits the declared length', () => {
    expect(sqlite('a'.repeat(25), 'varchar(25)')).toHaveLength(25);
    expect(sqlite('short', 'varchar(25)')).toBe('short');
    expect(sqlite('', 'varchar(25)')).toBe('');
  });

  // The engine would store all 26 without a word. This is our line, drawn so the
  // same flow fails the same way it would on PostgreSQL.
  it('rejects one character past the declared length', () => {
    expect(() => sqlite('a'.repeat(26), 'varchar(25)')).toThrow(
      /expected at most 25 characters for varchar\(25\), got 26/,
    );
  });

  it('applies the same boundary to char', () => {
    expect(sqlite('abc', 'char(3)')).toBe('abc');
    expect(() => sqlite('abcd', 'char(3)')).toThrow(/at most 3 characters for char\(3\)/);
  });

  it('rejects a wrong kind of value', () => {
    expect(() => sqlite({ a: 1 }, 'varchar(25)')).toThrow(/expected a string/);
    expect(() => sqlite(Symbol('s'), 'varchar(25)')).toThrow(ParameterError);
  });

  // An array is a spread parameter — `IN (:...codes)` — so the length is checked
  // element by element rather than against the array itself.
  it('checks each element of a spread against the declared length', () => {
    expect(sqlite(['ab', 'cd'], 'varchar(2)')).toEqual(['ab', 'cd']);
    expect(() => sqlite(['ab', 'cde'], 'varchar(2)', 'codes')).toThrow(
      /Parameter :codes\[1\] — expected at most 2 characters/,
    );
  });
});

describe('sqlite — multi-byte lengths', () => {
  // 'ółć' is 3 characters, 3 UTF-16 units and 6 UTF-8 bytes. Which number the
  // check uses is a decision, not a rule the engine imposes: SQLite counts
  // nothing. Characters is chosen because it is what PostgreSQL, CockroachDB,
  // MySQL and MariaDB count, and matching the majority is what makes a flow move
  // between them without its varchar(n) changing meaning.
  it('counts characters, not the 6 bytes SQLite would store', () => {
    expect(sqlite('ółć', 'varchar(3)')).toBe('ółć');
    expect(() => sqlite('ółć', 'varchar(2)')).toThrow(/at most 2 characters/);
  });

  // '🙈' is one code point, two UTF-16 units and four UTF-8 bytes. Counting code
  // points is the reading a user means by "one character"; SQL Server's nvarchar
  // would charge two for the same emoji, and that difference is deliberate.
  it('counts an astral character once, not twice', () => {
    expect(sqlite('🙈', 'varchar(1)')).toBe('🙈');
    expect(sqlite('🙈🙈', 'varchar(2)')).toBe('🙈🙈');
    expect(() => sqlite('🙈🙈', 'varchar(1)')).toThrow(/at most 1 characters/);
  });
});

describe('sqlite — blob', () => {
  it('accepts a Buffer, a Uint8Array and a base64 string', () => {
    expect(sqlite(Buffer.from('hi'), 'blob')).toEqual(Buffer.from('hi'));
    expect(sqlite(new Uint8Array([1, 2]), 'blob')).toEqual(Buffer.from([1, 2]));
    expect(sqlite('aGk=', 'blob').toString()).toBe('hi');
  });

  it('accepts a few hundred KB, well short of SQLITE_MAX_LENGTH', () => {
    expect(sqlite(Buffer.alloc(262144), 'blob')).toHaveLength(262144);
  });

  // A declared blob length is counted in bytes, which for binary is the only
  // unit that means anything.
  it('measures a declared length in bytes', () => {
    expect(sqlite(Buffer.alloc(5), 'blob(5)')).toHaveLength(5);
    expect(() => sqlite(Buffer.alloc(6), 'blob(5)')).toThrow(
      /expected at most 5 bytes for blob\(5\), got 6/,
    );
  });

  it('rejects a wrong kind of value', () => {
    expect(() => sqlite(5, 'blob')).toThrow(/expected a buffer or a base64 string/);
    expect(() => sqlite({ a: 1 }, 'blob')).toThrow(ParameterError);
  });

  it('hands the driver something it will bind', () => {
    expect(store(sqlite(Buffer.from('hi'), 'blob')).affinity).toBe('blob');
  });
});

describe('sqlite — boolean', () => {
  // SQLite has no boolean type. TRUE and FALSE are keywords for the integers 1
  // and 0 (https://www.sqlite.org/datatype3.html#boolean_datatype), and node:sqlite
  // will not bind a JS boolean at all — it throws "Provided value cannot be bound".
  // So the check has to hand back the 1 or the 0, not the boolean it was given.
  it('accepts true and false, and the adapter turns them into what SQLite stores', () => {
    expect(sqlite(true, 'boolean')).toBe(true);
    expect(toSqliteValue(sqlite(true, 'boolean'))).toBe(1);
    expect(toSqliteValue(sqlite(false, 'boolean'))).toBe(0);
  });

  it('accepts the spellings a flow actually sends', () => {
    expect(toSqliteValue(sqlite('true', 'boolean'))).toBe(1);
    expect(toSqliteValue(sqlite('off', 'boolean'))).toBe(0);
    expect(toSqliteValue(sqlite(1, 'boolean'))).toBe(1);
    expect(toSqliteValue(sqlite(0, 'boolean'))).toBe(0);
  });

  it('rejects anything that is not one or the other', () => {
    expect(() => sqlite('maybe', 'boolean')).toThrow(ParameterError);
    expect(() => sqlite(2, 'boolean')).toThrow(ParameterError);
  });

  it('hands the driver something it will bind', () => {
    // node:sqlite binds a JS number as a double, so the 1 lands in a REAL
    // column rather than an INTEGER one. SQLite compares the two as equal, and
    // this is the driver's choice rather than ours — pinned so that a future
    // version changing it is noticed here rather than in somebody's flow.
    const stored = store(toSqliteValue(sqlite(true, 'boolean')));
    expect(stored.affinity).toBe('real');
    expect(stored.value).toBe(1);
  });
});

describe('sqlite — date and datetime', () => {
  // No date type either. A Date has to become ISO-8601 text or a number before
  // it can be stored, and the reference's own advice is text
  // (https://www.sqlite.org/lang_datefunc.html). ISO-8601 is chosen over epoch
  // milliseconds because it is the form SQLite's own date functions read, and
  // because it survives a human looking at the file.
  it('accepts a Date and yields the text SQLite stores', () => {
    expect(toSqliteValue(sqlite(new Date('2026-08-07T10:00:00.000Z'), 'date'))).toBe(
      '2026-08-07T10:00:00.000Z',
    );
    expect(toSqliteValue(sqlite(new Date('2026-08-07T10:00:00.000Z'), 'datetime'))).toBe(
      '2026-08-07T10:00:00.000Z',
    );
  });

  it('accepts an ISO string and an epoch number', () => {
    expect(toSqliteValue(sqlite('2026-08-07T10:00:00.000Z', 'datetime'))).toBe(
      '2026-08-07T10:00:00.000Z',
    );
    expect(toSqliteValue(sqlite(Date.UTC(2026, 7, 7), 'datetime'))).toBe(
      '2026-08-07T00:00:00.000Z',
    );
  });

  // A JS Date runs to ±8.64e15 ms either side of the epoch; one millisecond
  // further is an Invalid Date, whose getTime() is NaN. Passing that on would
  // write the string "Invalid Date" into the column, because SQLite takes any
  // text at all.
  it('accepts the last representable instant and rejects the next one', () => {
    expect(toSqliteValue(sqlite(8640000000000000, 'date'))).toBe('+275760-09-13T00:00:00.000Z');
    expect(() => sqlite(8640000000000001, 'date')).toThrow(ParameterError);
    expect(() => sqlite(-8640000000000001, 'date')).toThrow(ParameterError);
  });

  it('rejects an Invalid Date rather than passing it on', () => {
    expect(() => sqlite(new Date('nope'), 'date')).toThrow(/expected a valid date/);
    expect(() => sqlite('not a date', 'datetime')).toThrow(/expected a date/);
    expect(() => sqlite({ year: 2026 }, 'date')).toThrow(ParameterError);
  });

  it('hands the driver something it will bind', () => {
    const stored = store(toSqliteValue(sqlite(new Date('2026-08-07T10:00:00.000Z'), 'datetime')));
    expect(stored.affinity).toBe('text');
    expect(stored.value).toBe('2026-08-07T10:00:00.000Z');
  });
});

describe('sqlite — json', () => {
  // node:sqlite has no JSON type and will not bind an object — it reads one as a
  // bag of named parameters and fails with "Unknown named parameter". SQLite's
  // own JSON1 functions operate on text, so text is what the value has to become.
  it('accepts an object and an array and yields the text SQLite stores', () => {
    expect(toSqliteValue(sqlite({ a: 1 }, 'json'))).toBe('{"a":1}');
    expect(toSqliteValue(sqlite([1, 2], 'json'))).toBe('[1,2]');
  });

  it('accepts a JSON string, having parsed it to prove it is one', () => {
    expect(toSqliteValue(sqlite('{"a":1}', 'json'))).toBe('{"a":1}');
  });

  it('rejects a string that is not JSON', () => {
    expect(() => sqlite('{nope', 'json')).toThrow(/expected valid JSON/);
  });

  it('rejects a value that is neither', () => {
    expect(() => sqlite(5, 'json')).toThrow(ParameterError);
  });

  it('hands the driver something it will bind, readable by json_extract', () => {
    const stored = store(toSqliteValue(sqlite({ a: 1 }, 'json')));
    expect(stored.affinity).toBe('text');
    expect(stored.value).toBe('{"a":1}');
  });
});

describe('sqlite — aliases reach the canonical check', () => {
  // The alias list is unusually long here because SQLite's affinity rules accept
  // almost any type name: INT8, TINYINT and BIGINT all land on INTEGER affinity
  // with the same 64-bit range, which is why none of them narrows the check.
  it('resolves the integer spellings to one 64-bit range', () => {
    for (const alias of ['int', 'bigint', 'smallint', 'tinyint', 'int2', 'int8']) {
      expect(sqlite(40000, alias)).toBe(40000);
      expect(() => sqlite(9223372036854775808n, alias)).toThrow(/outside integer/);
    }
  });

  it('resolves the floating spellings to real', () => {
    for (const alias of ['double', 'double precision', 'float']) {
      expect(sqlite(1.5, alias)).toBe(1.5);
      expect(() => sqlite(Infinity, alias)).toThrow(ParameterError);
    }
  });

  it('resolves the string spellings to varchar, reporting the canonical name', () => {
    for (const alias of ['nvarchar', 'nchar', 'character', 'varying character']) {
      expect(sqlite('abcde', `${alias}(5)`)).toBe('abcde');
      expect(() => sqlite('abcdef', `${alias}(5)`)).toThrow(
        /at most 5 characters for varchar\(5\)/,
      );
    }
  });

  it('resolves clob to text and decimal to numeric', () => {
    expect(sqlite('hi', 'clob')).toBe('hi');
    expect(() => sqlite({ a: 1 }, 'clob')).toThrow(/expected a string/);
    expect(() => sqlite(123456789.1, 'decimal(10,2)')).toThrow(/numeric\(10,2\) allows 8/);
  });
});

describe('sqlite — the seam with everything else', () => {
  it('passes null and undefined through whatever the type', () => {
    for (const type of ['integer', 'real', 'text', 'blob', 'numeric', 'varchar(25)', 'boolean']) {
      expect(sqlite(null, type)).toBeNull();
      expect(sqlite(undefined, type)).toBeUndefined();
    }
  });

  it('checks every element of a spread parameter', () => {
    expect(sqlite(['1', 2], 'integer', 'ids')).toEqual([1, 2]);
    expect(() => coerceParam('ids', [1, 'x', 3], 'integer', 'sqlite')).toThrow(
      /Parameter :ids\[1\] — expected an integer/,
    );
  });

  it('treats an array as the value itself for a json column', () => {
    expect(toSqliteValue(sqlite(['a', 'b'], 'json'))).toBe('["a","b"]');
  });

  it('names sqlite when the type belongs to another product', () => {
    expect(() => sqlite(1, 'varchar2(10)')).toThrow(/sqlite has no type "varchar2\(10\)"/);
    expect(() => sqlite(1, 'jsonb')).toThrow(/sqlite has no type "jsonb"/);
  });

  it('has no (max) form to offer', () => {
    expect(() => sqlite('abc', 'varchar(max)')).toThrow(/no \(max\) form/);
  });
});
