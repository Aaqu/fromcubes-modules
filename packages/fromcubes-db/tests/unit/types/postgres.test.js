import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { coerceParam } = require("../../../lib/params.js");
const { ParameterError } = require("../../../lib/errors.js");
const { typesFor } = require("../../../lib/sql/types.js");

/**
 * What "column x is varchar(25)" has to mean, for every type the `postgres`
 * product offers.
 *
 * This is the specification, not a description: most of it does not pass yet.
 * Every limit below is traceable to docs/column-types.md or to the page named
 * in the comment above the case. Where PostgreSQL has no cheap honest check the
 * test says so and asserts pass-through, rather than inventing a parser.
 *
 * Nothing here allocates near a real PostgreSQL ceiling. The huge ones are
 * pinned by rejecting the *declaration* — varchar(20000000) — because that
 * costs nothing and catches the same mistake.
 */

const pg = (value, type) => coerceParam("x", value, type, "postgres");
const rejects = (value, type) => expect(() => pg(value, type)).toThrow(ParameterError);

// "ółć" is 3 characters, 6 UTF-8 bytes, 3 UTF-16 units; "🙈" is 1 character,
// 4 UTF-8 bytes, 2 UTF-16 units. Between them they pin the unit: PostgreSQL
// counts characters, so neither the byte count nor the UTF-16 count may leak in.
const ACCENTED = "ółć";
const EMOJI = "🙈";

describe("postgres varchar and char — length in characters", () => {
  it("accepts up to the declared length and rejects one past it", () => {
    expect(pg("a".repeat(25), "varchar(25)")).toBe("a".repeat(25));
    expect(pg("short", "varchar(25)")).toBe("short");
    rejects("a".repeat(26), "varchar(25)");
  });

  it("counts characters, not UTF-8 bytes", () => {
    expect(pg(ACCENTED, "varchar(3)")).toBe(ACCENTED);
    rejects(ACCENTED, "varchar(2)");
  });

  it("counts an astral character once, not twice", () => {
    expect(pg(EMOJI, "varchar(1)")).toBe(EMOJI);
    rejects(EMOJI + EMOJI, "varchar(1)");
  });

  // A few hundred KB is enough to prove the check is not quadratic or capped
  // somewhere short; the real 1 GB value limit is nobody's unit test.
  it("handles a value of a few hundred kilobytes", () => {
    const big = "x".repeat(200_000);
    expect(pg(big, "varchar(200000)")).toBe(big);
    rejects(big, "varchar(199999)");
  });

  // The declaration is the cheap place to catch the ceiling: n ≤ 10 485 760.
  it("rejects a declared length PostgreSQL could not compile", () => {
    expect(pg("a", "varchar(10485760)")).toBe("a");
    rejects("a", "varchar(10485761)");
    rejects("a", "varchar(20000000)");
  });

  it("has no (max) form — that is SQL Server", () => {
    expect(() => pg("a", "varchar(max)")).toThrow(/no \(max\) form/);
  });

  it("accepts char shorter than n, because the database blank-pads it", () => {
    expect(pg("abc", "char(5)")).toBe("abc");
    expect(pg(ACCENTED, "char(3)")).toBe(ACCENTED);
    rejects("abcdef", "char(5)");
  });

  // "char is equivalent to character(1)" — datatype-character.html. A bare
  // char that accepts 10 MB is the catalogue's type-level maximum leaking out
  // as if it were a default length.
  it("treats a bare char as char(1)", () => {
    expect(pg("a", "char")).toBe("a");
    rejects("ab", "char");
  });

  it("takes the alias spellings", () => {
    expect(pg("abc", "character varying(3)")).toBe("abc");
    expect(pg("abc", "CHARACTER(3)")).toBe("abc");
    expect(pg("abc", "bpchar(3)")).toBe("abc");
  });

  it("rejects a value that is not a string at all", () => {
    rejects({ a: 1 }, "varchar(25)");
    rejects(() => "abc", "varchar(25)");
  });

  // An array is a spread parameter (`IN (:...names)`), not a bad value, so the
  // declared length applies to each element rather than to the list.
  it("applies the length to every element of a spread parameter", () => {
    expect(pg(["ab", "cd"], "varchar(2)")).toEqual(["ab", "cd"]);
    expect(() => pg(["ab", "cde"], "varchar(2)")).toThrow(/:x\[1\]/);
  });
});

describe("postgres text and xml — no declared length", () => {
  it("accepts anything string-shaped", () => {
    expect(pg("x".repeat(100_000), "text")).toBe("x".repeat(100_000));
    expect(pg(ACCENTED, "text")).toBe(ACCENTED);
    expect(pg(42, "text")).toBe("42");
  });

  it("rejects an object rather than storing [object Object]", () => {
    rejects({ a: 1 }, "text");
    rejects({ a: 1 }, "xml");
  });

  // Well-formedness needs an XML parser, which is not a dependency worth taking
  // for a check the server does anyway. Only the JS kind is checked.
  it("does not parse xml, only insists it is text", () => {
    expect(pg("<a>1</a>", "xml")).toBe("<a>1</a>");
    expect(pg("<a>", "xml")).toBe("<a>");
  });

  it("rejects a length on a type that takes none", () => {
    rejects("a", "text(10)");
  });
});

describe("postgres bigint — 64 bits do not survive Number", () => {
  const MAX = 9223372036854775807n;
  const MIN = -9223372036854775808n;

  // Number(9223372036854775807n) is 9223372036854775808 — the one value the
  // range check exists to catch, arriving as the value it was meant to reject.
  it("returns a BigInt unrounded", () => {
    expect(pg(MAX, "bigint")).toBe(MAX);
    expect(pg(MIN, "bigint")).toBe(MIN);
  });

  it("keeps a numeric string lossless instead of routing it through a double", () => {
    const out = pg("9223372036854775807", "bigint");
    const rounded = Number("9223372036854775807"); // 9223372036854775808
    expect(String(out)).toBe("9223372036854775807");
    expect(out).not.toBe(rounded);
    expect(Number.isSafeInteger(out)).toBe(false);
  });

  it("rejects one past the top and one past the bottom", () => {
    rejects(9223372036854775808n, "bigint");
    rejects("9223372036854775808", "bigint");
    rejects(-9223372036854775809n, "bigint");
    rejects("-9223372036854775809", "bigint");
  });

  // A value a double still represents exactly comes back as a plain number, so
  // nothing downstream has to learn about BigInt for ordinary ids.
  it("leaves an ordinary id a number", () => {
    expect(pg(42, "bigint")).toBe(42);
    expect(pg("42", "bigint")).toBe(42);
  });

  it("rejects a fraction and a non-number", () => {
    rejects(1.5, "bigint");
    rejects("abc", "bigint");
    rejects(true, "bigint");
  });

  it("applies the same to int8 and to the 64-bit serial", () => {
    expect(pg(MAX, "int8")).toBe(MAX);
    expect(pg(MAX, "bigserial")).toBe(MAX);
    expect(pg("9223372036854775807", "serial8")).toEqual(MAX);
    rejects(9223372036854775808n, "int8");
    rejects("9223372036854775808", "bigserial");
  });
});

describe("postgres smallint, integer and the serials", () => {
  it("holds smallint to ±2^15", () => {
    expect(pg(32767, "smallint")).toBe(32767);
    expect(pg(-32768, "smallint")).toBe(-32768);
    rejects(32768, "smallint");
    rejects(-32769, "smallint");
    rejects("abc", "smallint");
  });

  it("holds integer to ±2^31", () => {
    expect(pg(2147483647, "integer")).toBe(2147483647);
    expect(pg(-2147483648, "int4")).toBe(-2147483648);
    rejects(2147483648, "integer");
    rejects(-2147483649, "int");
    rejects(1.5, "integer");
  });

  // Table 8.2 gives the serial range as 1 … n, but that is the range of the
  // *sequence* behind the column's default. The column is an ordinary int2 or
  // int4, and `INSERT INTO t (id) VALUES (-5)` is accepted by the server — so
  // rejecting it here would refuse a row PostgreSQL takes.
  it("holds the whole signed range of the integer behind it", () => {
    expect(pg(1, "smallserial")).toBe(1);
    expect(pg(32767, "serial2")).toBe(32767);
    expect(pg(0, "smallserial")).toBe(0);
    expect(pg(-5, "smallserial")).toBe(-5);
    rejects(32768, "smallserial");
    expect(pg(2147483647, "serial")).toBe(2147483647);
    rejects(2147483648, "serial4");
  });

  it("checks every element of a spread parameter", () => {
    expect(pg([1, "2", 3], "integer")).toEqual([1, 2, 3]);
    expect(() => pg([1, 99999, 3], "smallint")).toThrow(/:x\[1\]/);
  });
});

describe("postgres numeric — exact, and far past what a double holds", () => {
  // The point of numeric is that it is not a float. Counting digits by way of
  // Number() throws away the value before the check even runs.
  it("keeps a 40-digit string exactly as written", () => {
    const forty = "1234567890123456789012345678901234567890";
    expect(pg(forty, "numeric(40,0)")).toBe(forty);
    expect(pg(forty, "numeric")).toBe(forty);
  });

  it("counts the digits on the string, not on a rounded double", () => {
    expect(pg("99999999999999999999.99", "numeric(22,2)")).toBe("99999999999999999999.99");
    rejects("999999999999999999999.99", "numeric(22,2)");
  });

  it("accepts a sign, a leading point and an exponent", () => {
    expect(pg("-12.5", "numeric(10,2)")).toBe("-12.5");
    expect(pg("+.5", "numeric(10,2)")).toBe("+.5");
    expect(pg("1.5e10", "numeric")).toBe("1.5e10");
  });

  it("still takes ordinary JS numbers", () => {
    expect(pg(123.456, "numeric(5,2)")).toBe(123.456);
    expect(() => pg(12345.6, "numeric(5,2)")).toThrow(/needs 5 digits before the point/);
  });

  // p ≤ 1000, s −1000 … 1000 — datatype-numeric.html. A precision of 1000 is a
  // legal declaration even though no double could ever carry one.
  it("allows a precision of 1000 and refuses 1001", () => {
    expect(pg("1", "numeric(1000,2)")).toBe("1");
    expect(pg("1".repeat(998), "numeric(1000,2)")).toBe("1".repeat(998));
    rejects("1", "numeric(1001,2)");
  });

  it("allows a negative scale and refuses one past ±1000", () => {
    expect(pg("99000", "numeric(2,-3)")).toBe("99000");
    rejects("1", "numeric(5,1001)");
    rejects("1", "numeric(5,-1001)");
  });

  it("rejects text that is not a number", () => {
    rejects("12.3.4", "numeric(10,2)");
    rejects("abc", "numeric");
    rejects({ a: 1 }, "numeric");
  });

  it("takes decimal as the alias it is", () => {
    expect(pg("1.25", "decimal(10,2)")).toBe("1.25");
  });
});

describe("postgres real and double precision", () => {
  it("accepts ordinary floats and numeric strings", () => {
    expect(pg(4.5, "real")).toBe(4.5);
    expect(pg("4.5", "float4")).toBe(4.5);
    expect(pg(1e37, "real")).toBe(1e37);
    expect(pg(1e308, "double precision")).toBe(1e308);
    expect(pg(-1e-307, "float8")).toBe(-1e-307);
  });

  // real is 4 bytes: past the binary32 ceiling PostgreSQL answers "value out of
  // range: overflow", so a double that fits float8 is not automatically a real.
  it("rejects a magnitude real cannot hold", () => {
    rejects(1e39, "real");
    rejects(-1e39, "real");
  });

  // 1e309 is already Infinity by the time it is a JS literal, so this is the
  // double-precision overflow test as well as the non-finite one.
  it("rejects junk", () => {
    rejects("abc", "double precision");
    rejects(true, "real");
    rejects(Number("1e309"), "double precision");
  });

  // "In addition to ordinary numeric values, the floating-point types and
  // numeric have several special values" — datatype-numeric.html.
  it("accepts the special values the float types document", () => {
    expect(pg("NaN", "numeric")).toBe("NaN");
    expect(pg("Infinity", "double precision")).toBe("Infinity");
    expect(pg("-Infinity", "real")).toBe("-Infinity");
  });
});

describe("postgres boolean", () => {
  it("accepts booleans and the words a flow actually sends", () => {
    expect(pg(true, "boolean")).toBe(true);
    expect(pg("TRUE", "bool")).toBe(true);
    expect(pg("no", "boolean")).toBe(false);
    expect(pg(1, "boolean")).toBe(true);
    expect(pg(0, "boolean")).toBe(false);
  });

  it("rejects anything else", () => {
    rejects("maybe", "boolean");
    rejects(2, "boolean");
    rejects({ a: 1 }, "boolean");
  });
});

describe("postgres date and timestamp — three different ceilings", () => {
  const iso = (value) => (value instanceof Date ? value.toISOString() : value);

  it("accepts a Date, an ISO string and an epoch number", () => {
    const when = new Date("2026-08-07T10:00:00.000Z");
    expect(pg(when, "timestamp")).toBe(when);
    expect(iso(pg("2026-08-07T10:00:00.000Z", "timestamp with time zone"))).toBe(when.toISOString());
    expect(iso(pg(when.getTime(), "date"))).toBe(when.toISOString());
  });

  // JS gives up at ±8.64e15 ms and hands back an Invalid Date. An Invalid Date
  // must never be passed on: the driver would bind it as NULL or as NaN.
  it("rejects an Invalid Date at and past the JS limit", () => {
    expect(pg(new Date(8.64e15), "timestamp")).toBeInstanceOf(Date);
    rejects(new Date(8.64e15 + 1), "timestamp");
    rejects(8640000000000001, "timestamp");
    rejects(new Date("nope"), "date");
    rejects("not a date", "date");
  });

  // 4713 BC is astronomical year −4712. JS Date reaches back to 271821 BC, so
  // it is our check or nothing that stops a date the server cannot store.
  // The manual's table says 4713 BC; the server's real floor is Julian day
  // zero, 24 November 4714 BC — astronomical -4713 — measured by the contract
  // suite, which also checks that the day before is refused.
  it("holds date to Julian day zero at the bottom", () => {
    const floor = new Date("-004713-11-24T00:00:00.000Z");
    expect(pg(floor, "date")).toBeInstanceOf(Date);
    expect(pg(new Date(Date.UTC(-4712, 0, 1)), "date")).toBeInstanceOf(Date);
    rejects(new Date(floor.getTime() - 1), "date");
    rejects(new Date(-8.64e15), "date");
  });

  // At the top it is the other way round: timestamp reaches 294276 AD and date
  // 5874897 AD, both past the 275760 AD a JS Date can express. So there is no
  // upper bound left for us to check — the Invalid Date test above is it, and a
  // maxDate in the catalogue would be a limit nothing can ever reach.
  it("leaves the top to the JS Date limit, which is the lower of the two", () => {
    expect(pg(new Date(Date.UTC(275760, 8, 13)), "date")).toBeInstanceOf(Date);
    expect(pg(new Date(Date.UTC(275760, 8, 13)), "timestamp")).toBeInstanceOf(Date);
    expect(Number.isNaN(new Date(Date.UTC(294276, 0, 1)).getTime())).toBe(true);
    rejects(new Date(Date.UTC(294276, 0, 1)), "timestamp");
    rejects(new Date(Date.UTC(294276, 0, 1)), "timestamptz");
  });

  // p is 0 … 6 for time, timestamp and interval — Table 8.9. Nothing enforces
  // it today because the precision check only runs for the number category.
  it("rejects a fractional-seconds precision past 6", () => {
    const when = new Date("2026-08-07T10:00:00.000Z");
    expect(pg(when, "timestamp(6)")).toBe(when);
    rejects(when, "timestamp(7)");
    rejects(when, "time(7)");
    rejects(when, "timestamp with time zone(7)");
  });
});

describe("postgres time and interval — literals a Date cannot hold", () => {
  // "10:30:00" is a whole legal time value and new Date() cannot parse it.
  // Forcing these through a Date turns a valid parameter into an error, so the
  // literal is passed to the driver as the text PostgreSQL will parse.
  it("accepts a bare time literal", () => {
    expect(pg("10:30:00", "time")).toBe("10:30:00");
    expect(pg("10:30:00.123456", "time")).toBe("10:30:00.123456");
    expect(pg("24:00:00", "time")).toBe("24:00:00");
    expect(pg("10:30:00+02:00", "time with time zone")).toBe("10:30:00+02:00");
    expect(pg("10:30:00+02:00", "timetz")).toBe("10:30:00+02:00");
  });

  it("rejects a time that is not one", () => {
    rejects("25:00:00", "time");
    rejects("half past ten", "time");
    rejects({ h: 10 }, "time");
  });

  // interval is not a point in time at all; "1 day" through new Date() is an
  // Invalid Date, and the ISO 8601 duration form is just as legal.
  it("accepts an interval literal", () => {
    expect(pg("1 day", "interval")).toBe("1 day");
    expect(pg("1 year 2 months 03:04:05", "interval")).toBe("1 year 2 months 03:04:05");
    expect(pg("P1Y2M3DT4H5M6S", "interval")).toBe("P1Y2M3DT4H5M6S");
    expect(pg("-2 days", "interval")).toBe("-2 days");
  });

  it("rejects an interval that is not one", () => {
    rejects("one day", "interval");
    rejects({ days: 1 }, "interval");
  });
});

describe("postgres bytea", () => {
  it("accepts a Buffer, a Uint8Array and a base64 string", () => {
    const buf = Buffer.from("hi");
    expect(pg(buf, "bytea")).toBe(buf);
    expect(pg(new Uint8Array([1, 2]), "bytea")).toEqual(Buffer.from([1, 2]));
    expect(pg(Buffer.from("hi").toString("base64"), "bytea").toString()).toBe("hi");
  });

  it("rejects a value with no binary reading", () => {
    rejects(5, "bytea");
    rejects({ a: 1 }, "bytea");
  });
});

describe("postgres json and jsonb", () => {
  it("passes objects and arrays through and parses a JSON string", () => {
    expect(pg({ a: 1 }, "json")).toEqual({ a: 1 });
    expect(pg([1, 2], "jsonb")).toEqual([1, 2]);
    expect(pg('{"a":1}', "jsonb")).toEqual({ a: 1 });
  });

  it("rejects text that is not JSON", () => {
    expect(() => pg("{nope", "json")).toThrow(/valid JSON/);
  });
});

describe("postgres uuid — a shape, not a length", () => {
  // 36 characters of anything is what the catalogue accepts today. The type is
  // 32 hex digits; a length check waves through every id a flow could mangle.
  it("accepts the canonical form in either case", () => {
    const id = "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11";
    expect(pg(id, "uuid")).toBe(id);
    expect(pg(id.toUpperCase(), "uuid")).toBe(id.toUpperCase());
  });

  // datatype-uuid.html names these alternative input forms explicitly.
  it("accepts the braced and unhyphenated forms the reference lists", () => {
    expect(pg("{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11}", "uuid")).toBe("{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11}");
    expect(pg("a0eebc999c0b4ef8bb6d6bb9bd380a11", "uuid")).toBe("a0eebc999c0b4ef8bb6d6bb9bd380a11");
  });

  it("rejects 36 characters that are not a uuid", () => {
    rejects("x".repeat(36), "uuid");
    rejects("a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a1z", "uuid");
    rejects("a0eebc99_9c0b_4ef8_bb6d_6bb9bd380a11", "uuid");
  });

  it("rejects the wrong number of digits and the wrong kind of value", () => {
    rejects("a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a1", "uuid");
    rejects("a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a111", "uuid");
    rejects(42, "uuid");
    rejects({ id: 1 }, "uuid");
  });
});

describe("postgres money", () => {
  // "Input is accepted in a variety of formats, including integer and
  // floating-point literals, as well as typical currency formatting, such as
  // '$1,000.00'" — datatype-money.html.
  it("accepts numbers and currency formatting", () => {
    expect(pg(1234.56, "money")).toBe(1234.56);
    expect(pg("1234.56", "money")).toBe("1234.56");
    expect(pg("$1,000.00", "money")).toBe("$1,000.00");
    expect(pg("-$1,000.00", "money")).toBe("-$1,000.00");
  });

  it("holds the documented range", () => {
    expect(pg("92233720368547758.07", "money")).toBe("92233720368547758.07");
    expect(pg("-92233720368547758.08", "money")).toBe("-92233720368547758.08");
    rejects("92233720368547758.08", "money");
    rejects("-92233720368547758.09", "money");
  });

  it("rejects what is not an amount", () => {
    rejects("abc", "money");
    rejects({ a: 1 }, "money");
    rejects("$", "money");
  });
});

describe("postgres inet and cidr", () => {
  it("accepts a bare host address in either family", () => {
    expect(pg("192.168.0.1", "inet")).toBe("192.168.0.1");
    expect(pg("::1", "inet")).toBe("::1");
    expect(pg("2001:db8::1", "inet")).toBe("2001:db8::1");
  });

  // "inet accepts values with nonzero bits to the right of the netmask, whereas
  // cidr does not" — datatype-net-types.html. That difference is the whole
  // reason they are two types.
  it("lets inet carry host bits and stops cidr carrying them", () => {
    expect(pg("192.168.0.1/24", "inet")).toBe("192.168.0.1/24");
    expect(pg("192.168.0.0/24", "cidr")).toBe("192.168.0.0/24");
    expect(pg("2001:db8::/32", "cidr")).toBe("2001:db8::/32");
    rejects("192.168.0.1/24", "cidr");
    rejects("2001:db8::1/32", "cidr");
  });

  it("rejects an address that is not one", () => {
    rejects("999.1.1.1", "inet");
    rejects("192.168.0", "inet");
    rejects("abc", "inet");
    rejects("192.168.0.1/33", "inet");
    rejects("2001:db8::1/129", "inet");
    rejects(42, "inet");
    rejects({ ip: "::1" }, "cidr");
  });
});

describe("postgres macaddr and macaddr8", () => {
  // The reference lists seven spellings for macaddr and eight for macaddr8;
  // "any input which is comprised of pairs of hex digits (on byte boundaries),
  // optionally separated consistently by one of ':', '-' or '.'" is accepted.
  it("accepts the six-byte forms", () => {
    expect(pg("08:00:2b:01:02:03", "macaddr")).toBe("08:00:2b:01:02:03");
    expect(pg("08-00-2B-01-02-03", "macaddr")).toBe("08-00-2B-01-02-03");
    expect(pg("0800.2b01.0203", "macaddr")).toBe("0800.2b01.0203");
    expect(pg("08002b010203", "macaddr")).toBe("08002b010203");
  });

  it("accepts the eight-byte forms, and the six-byte one macaddr8 widens", () => {
    expect(pg("08:00:2b:01:02:03:04:05", "macaddr8")).toBe("08:00:2b:01:02:03:04:05");
    expect(pg("0800.2b01.0203.0405", "macaddr8")).toBe("0800.2b01.0203.0405");
    expect(pg("08002b0102030405", "macaddr8")).toBe("08002b0102030405");
    expect(pg("08:00:2b:01:02:03", "macaddr8")).toBe("08:00:2b:01:02:03");
  });

  it("rejects the wrong number of bytes and the wrong digits", () => {
    rejects("08:00:2b:01:02", "macaddr");
    rejects("08:00:2b:01:02:03:04:05", "macaddr");
    rejects("zz:00:2b:01:02:03", "macaddr");
    rejects("08:00:2b:01:02:03:04", "macaddr8");
    rejects("nope", "macaddr");
    rejects(42, "macaddr8");
  });
});

describe("postgres bit and bit varying", () => {
  // "bit type data must match the length n exactly" while "bit varying data is
  // of variable length up to the maximum length n" — datatype-bit.html.
  it("wants exactly n bits for bit(n)", () => {
    expect(pg("101", "bit(3)")).toBe("101");
    expect(pg("000", "bit(3)")).toBe("000");
    rejects("10", "bit(3)");
    rejects("1010", "bit(3)");
  });

  it("wants at most n bits for bit varying(n)", () => {
    expect(pg("101", "bit varying(3)")).toBe("101");
    expect(pg("1", "varbit(3)")).toBe("1");
    expect(pg("", "bit varying(3)")).toBe("");
    rejects("1010", "bit varying(3)");
  });

  it("allows nothing but 0 and 1", () => {
    rejects("abc", "bit(3)");
    rejects("102", "bit(3)");
    rejects("1 1", "bit(3)");
    rejects(101, "bit(3)");
    rejects({ bits: "101" }, "bit varying(3)");
  });

  // "Writing bit without a length is equivalent to bit(1)."
  it("treats a bare bit as bit(1)", () => {
    expect(pg("1", "bit")).toBe("1");
    rejects("11", "bit");
  });

  it("rejects a declared length past what the type allows", () => {
    rejects("1", "bit varying(83886081)");
  });
});

describe("postgres — the types with no cheap honest check", () => {
  // tsvector and tsquery need the text-search parser and the geometric types
  // need a geometry parser; pg_lsn is a shape, but a wrong one still means
  // nothing without the WAL it points into. Guessing at any of them would
  // reject values the server accepts, which is worse than not checking. These
  // pass through untouched, deliberately — the server gives the error.
  const PASS_THROUGH = ["tsvector", "tsquery", "point", "line", "lseg", "box", "path", "polygon", "circle", "pg_lsn"];

  it("passes a plausible literal through unchanged", () => {
    const literals = {
      tsvector: "'fat':2 'rat':3",
      tsquery: "'fat' & 'rat'",
      point: "(1,2)",
      line: "{1,-1,0}",
      lseg: "[(1,2),(3,4)]",
      box: "(1,2),(3,4)",
      path: "[(1,2),(3,4),(5,6)]",
      polygon: "((1,2),(3,4),(5,6))",
      circle: "<(1,2),3>",
      pg_lsn: "16/B374D848",
    };
    for (const type of PASS_THROUGH) {
      expect(pg(literals[type], type)).toBe(literals[type]);
    }
  });

  it("passes even nonsense through, because we have no opinion on it", () => {
    for (const type of PASS_THROUGH) {
      expect(pg("nonsense", type)).toBe("nonsense");
    }
  });
});

describe("postgres — the catalogue and this file agree", () => {
  // A type added to lib/sql/types.js with no rule here is a type the user can
  // pick and nobody has decided what "valid" means for. Fail loudly instead.
  const SPECIFIED = [
    "varchar",
    "char",
    "text",
    "smallint",
    "integer",
    "bigint",
    "smallserial",
    "serial",
    "bigserial",
    "numeric",
    "real",
    "double precision",
    "boolean",
    "date",
    "time",
    "time with time zone",
    "timestamp",
    "timestamp with time zone",
    "interval",
    "bytea",
    "json",
    "jsonb",
    "uuid",
    "xml",
    "money",
    "inet",
    "cidr",
    "macaddr",
    "macaddr8",
    "bit",
    "bit varying",
    "tsvector",
    "tsquery",
    "point",
    "line",
    "lseg",
    "box",
    "path",
    "polygon",
    "circle",
    "pg_lsn",
    "jsonpath",
    "int4range",
    "int8range",
    "numrange",
    "tsrange",
    "tstzrange",
    "daterange",
    "int4multirange",
    "int8multirange",
    "nummultirange",
    "tsmultirange",
    "tstzmultirange",
    "datemultirange",
  ];

  it("covers every type the product offers, and no type it does not", () => {
    expect([...SPECIFIED].sort()).toEqual(Object.keys(typesFor("postgres")).sort());
  });

  it("still rejects a type PostgreSQL does not have", () => {
    expect(() => pg(1, "varchar2(10)")).toThrow(/postgres has no type/);
    expect(() => pg(1, "nvarchar(10)")).toThrow(/postgres has no type/);
  });
});

describe("range and multirange types — text the server parses", () => {
  // postgresql.org/docs/current/rangetypes.html
  const RANGES = ["int4range", "int8range", "numrange", "tsrange", "tstzrange", "daterange"];

  it("takes a range literal or empty, and nothing that is not one", () => {
    for (const type of RANGES) {
      expect(pg("[1,5)", type), type).toBe("[1,5)");
      expect(pg("(,)", type), type).toBe("(,)");
      expect(pg("empty", type), type).toBe("empty");
      rejects("1,5", type);
    }
  });

  it("takes a multirange as braces around ranges", () => {
    for (const type of RANGES.map((r) => r.replace("range", "multirange"))) {
      expect(pg("{[1,3),[5,7)}", type), type).toBe("{[1,3),[5,7)}");
      expect(pg("{}", type), type).toBe("{}");
      rejects("[1,3)", type);
    }
  });
});

describe("jsonpath", () => {
  it("is a path expression in text, left for the server to parse", () => {
    expect(pg("$.a[*] ? (@ > 1)", "jsonpath")).toBe("$.a[*] ? (@ > 1)");
  });
});

describe("a timestamp without a zone is a UTC wall clock", () => {
  it("reads 2026-11-28 10:20 as 10:20 UTC, whatever zone Node-RED runs in", () => {
    expect(pg("2026-11-28 10:20", "timestamp").toISOString()).toBe("2026-11-28T10:20:00.000Z");
    expect(pg("2026-11-28T10:20:30.5", "timestamp").toISOString()).toBe("2026-11-28T10:20:30.500Z");
  });

  it("keeps a sub-millisecond fraction as text", () => {
    expect(pg("2026-11-28T10:20:30.123456", "timestamp")).toBe("2026-11-28T10:20:30.123456");
  });
});
