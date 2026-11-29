import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { coerceParam } = require("../../../lib/params.js");
const { ParameterError } = require("../../../lib/errors.js");
const { typesFor } = require("../../../lib/sql/types.js");

/**
 * "Column x is VARCHAR(25)" — checked here, before the value reaches the wire,
 * for every type the cockroachdb product offers.
 *
 * Limits come from docs/column-types.md and the pages it names; where this file
 * needed one that document lacks, the CockroachDB page is cited on the test.
 * Nothing here is a guess: an undocumented limit is left unchecked on purpose,
 * which is itself asserted (DECIMAL and STRING take a declaration no PostgreSQL
 * would).
 *
 * Most of this is test-first. Failures are the implementation list.
 */

const check = (value, type) => coerceParam("col", value, type, "cockroachdb");

describe("every type in the catalogue is specified here", () => {
  // A type added to the product without a case below is a type nobody checked.
  const covered = new Set([
    "int",
    "int2",
    "int4",
    "int8",
    "smallserial",
    "serial",
    "serial4",
    "bigserial",
    "decimal",
    "real",
    "double precision",
    "string",
    "varchar",
    "char",
    "text",
    "bytes",
    "boolean",
    "date",
    "timestamp",
    "timestamp with time zone",
    "time",
    "time with time zone",
    "interval",
    "json",
    "jsonb",
    "uuid",
    "inet",
    "bit",
    "bit varying",
    "geometry",
    "geography",
    "box2d",
    "citext",
    "ltree",
    "vector",
    "tsvector",
    "tsquery",
    "pg_lsn",
  ]);

  it("leaves no type of the product untested", () => {
    expect([...covered].sort()).toEqual(Object.keys(typesFor("cockroachdb")).sort());
  });

  it("refuses a type CockroachDB does not have", () => {
    expect(() => check(1, "money")).toThrow(/cockroachdb has no type "money"/);
    expect(() => check(1, "varchar2(10)")).toThrow(/cockroachdb has no type/);
  });
});

describe("INT / INT8 — 64 bits, which is where a JS number stops being the value", () => {
  const NAMES = ["int", "int8", "bigint", "integer", "int64"];

  it("keeps the largest INT8 exactly when it arrives as a BigInt", () => {
    for (const type of NAMES) {
      const got = check(9223372036854775807n, type);
      expect(String(got), type).toBe("9223372036854775807");
      // Number(9223372036854775807n) is 9223372036854775808 — the maximum
      // rounded up into the first value that is out of range. Handing that to a
      // driver stores a number the flow never had.
      expect(got, type).not.toBe(9223372036854775808);
    }
  });

  it("keeps a numeric string exactly", () => {
    expect(String(check("9223372036854775807", "int8"))).toBe("9223372036854775807");
    expect(String(check("-9223372036854775807", "int8"))).toBe("-9223372036854775807");
    expect(String(check("4611686018427387904", "int"))).toBe("4611686018427387904");
  });

  it("leaves a safe integer as a plain number", () => {
    expect(check(42, "int8")).toBe(42);
    expect(check(Number.MAX_SAFE_INTEGER, "int8")).toBe(9007199254740991);
    expect(check("7", "int8")).toBe(7);
  });

  it("rejects 2^63, one past the maximum", () => {
    expect(() => check(9223372036854775808n, "int8")).toThrow(ParameterError);
    expect(() => check("9223372036854775808", "int8")).toThrow(ParameterError);
    expect(() => check(9223372036854775808n, "bigint")).toThrow(ParameterError);
  });

  it("takes -2^63, which the reference says it does not", () => {
    // https://www.cockroachlabs.com/docs/stable/int gives a symmetric range
    // stopping at -9223372036854775807. The server disagrees: the contract
    // suite inserts -9223372036854775808 into an INT8 column and it lands. So
    // the catalogue follows the measurement, and rejecting this value here
    // would refuse a row CockroachDB stores.
    expect(String(check(-9223372036854775807n, "int8"))).toBe("-9223372036854775807");
    expect(String(check(-9223372036854775808n, "int8"))).toBe("-9223372036854775808");
    expect(() => check(-9223372036854775809n, "int8")).toThrow(ParameterError);
  });

  it("rejects a value that is not a whole number", () => {
    expect(() => check(4.5, "int8")).toThrow(/expected an integer/);
    expect(() => check("abc", "int8")).toThrow(ParameterError);
    expect(() => check(true, "int8")).toThrow(ParameterError);
    expect(() => check({ id: 1 }, "int8")).toThrow(ParameterError);
  });
});

describe("INT2 and INT4 — the narrower ranges a 64-bit check would miss", () => {
  it("holds INT2 to 16 bits", () => {
    expect(check(32767, "int2")).toBe(32767);
    expect(check(-32768, "int2")).toBe(-32768);
    expect(check(32767, "smallint")).toBe(32767);
    expect(() => check(32768, "int2")).toThrow(/outside int2/);
    expect(() => check(-32769, "int2")).toThrow(ParameterError);
    expect(() => check(32768, "smallint")).toThrow(ParameterError);
  });

  it("holds INT4 to 32 bits", () => {
    expect(check(2147483647, "int4")).toBe(2147483647);
    expect(check(-2147483648, "int4")).toBe(-2147483648);
    expect(() => check(2147483648, "int4")).toThrow(/outside int4/);
    expect(() => check(-2147483649, "int4")).toThrow(ParameterError);
    // A BigInt inside INT4 must not be lost on the way to the range check.
    expect(String(check(2147483647n, "int4"))).toBe("2147483647");
  });

  it("rejects the wrong kind of value", () => {
    expect(() => check("lots", "int2")).toThrow(ParameterError);
    expect(() => check(1.5, "int4")).toThrow(ParameterError);
  });
});

describe("SERIAL — CockroachDB maps the names to different widths than PostgreSQL", () => {
  // https://www.cockroachlabs.com/docs/stable/serial: SERIAL2/SMALLSERIAL is
  // INT2, SERIAL4 is INT4, and plain SERIAL is INT8 — not INT4 as on
  // PostgreSQL. A flow storing unique_rowid()-sized ids needs the wide one.
  it("gives plain SERIAL the 64-bit range", () => {
    expect(String(check(3000000000n, "serial"))).toBe("3000000000");
    expect(String(check(9223372036854775807n, "serial8"))).toBe("9223372036854775807");
    expect(String(check(9223372036854775807n, "bigserial"))).toBe("9223372036854775807");
    expect(() => check(9223372036854775808n, "bigserial")).toThrow(ParameterError);
  });

  // With the default serial_normalization (rowid) SERIAL4 and SMALLSERIAL are
  // INT8 columns too: the contract suite stored 32768 in a SMALLSERIAL and read
  // it back unchanged. Their names promise a width the column does not have.
  it("gives SERIAL4 and SMALLSERIAL the 64-bit range the column really has", () => {
    expect(check(3000000000, "serial4")).toBe(3000000000);
    expect(check(32768, "smallserial")).toBe(32768);
    expect(check(32768, "serial2")).toBe(32768);
    expect(() => check(9223372036854775808n, "smallserial")).toThrow(ParameterError);
  });

  it("accepts the negative half of the range the reference gives", () => {
    // The sequence only ever hands out positive ids, but the column is an
    // integer column: -1 is a value it stores, so rejecting it here would be
    // our invention rather than the database's rule.
    expect(check(-1, "smallserial")).toBe(-1);
    expect(check(-1, "serial")).toBe(-1);
    expect(() => check(-9223372036854775809n, "smallserial")).toThrow(ParameterError);
  });
});

describe("DECIMAL — an unbounded declaration, a bounded value", () => {
  it("accepts a precision no other product would", () => {
    // Measured, not guessed: tests/integration/contract.js finds no ceiling on
    // a live server, and DECIMAL(2147483647) is accepted there.
    expect(check(1, "decimal(2147483647)")).toBe(1);
    expect(check(1, "numeric(2147483647,1000)")).toBe(1);
    expect(() => coerceParam("col", 1, "numeric(2147483647)", "postgres")).toThrow(/precision of at most 1000/);
  });

  it("takes the value that just fits and rejects the next digit", () => {
    expect(check(12345678.99, "decimal(10,2)")).toBe(12345678.99);
    expect(check(-12345678.99, "decimal(10,2)")).toBe(-12345678.99);
    expect(() => check(123456789.99, "decimal(10,2)")).toThrow(/needs 9 digits before the point/);
  });

  it("counts the digits of a value no double can hold", () => {
    // 60 ones is 1.1111111111111112e+59 as a double, and every digit check that
    // goes through Number gives up at the exponent and waves it through.
    const sixty = "1".repeat(60);
    expect(() => check(sixty, "decimal(10,2)")).toThrow(ParameterError);
    expect(() => check(`${sixty}.25`, "decimal(10,2)")).toThrow(ParameterError);
    expect(() => check(1e59, "decimal(10,2)")).toThrow(ParameterError);
  });

  it("carries a value with more digits than a double, unchanged", () => {
    // The whole reason to declare DECIMAL is that the value is exact. Round
    // trip it through Number and the flow stores something else.
    const exact = "12345678901234567890.1234567890";
    expect(String(check(exact, "decimal(50,10)"))).toBe(exact);
    expect(String(check("0.1", "decimal(10,2)"))).toBe("0.1");
  });

  it("counts only the digits left of the point", () => {
    // Too many decimals is a rounding on every one of these databases; too many
    // whole digits is an overflow. Only the second is an error here.
    expect(check(1.23456, "decimal(10,2)")).toBe(1.23456);
  });

  it("rejects what is not a number at all", () => {
    expect(() => check("abc", "decimal(10,2)")).toThrow(ParameterError);
    expect(() => check({ v: 1 }, "decimal")).toThrow(ParameterError);
    expect(() => check("12.34.56", "decimal(10,2)")).toThrow(ParameterError);
  });
});

describe("STRING(n) / VARCHAR(n) / CHAR(n) — n code points, no maximum on n", () => {
  const TWENTY_FIVE = "a".repeat(25);

  it("takes the value that just fits and rejects one code point more", () => {
    for (const type of ["string", "varchar", "char", "character varying", "bpchar", "character"]) {
      expect(check(TWENTY_FIVE, `${type}(25)`), type).toBe(TWENTY_FIVE);
      expect(() => check(`${TWENTY_FIVE}a`, `${type}(25)`), type).toThrow(/at most 25 .*got 26/);
    }
  });

  it("does not cap n the way PostgreSQL does", () => {
    // docs/column-types.md: no documented maximum, and STRING(2147483647) is
    // accepted by a real server. PostgreSQL stops at 10485760.
    expect(check("a", "string(2147483647)")).toBe("a");
    expect(check("a", "varchar(2147483647)")).toBe("a");
    expect(() => coerceParam("col", "a", "varchar(2147483647)", "postgres")).toThrow(/exceeds the maximum of 10485760/);
  });

  it("leaves TEXT and an undeclared STRING unbounded", () => {
    const long = "x".repeat(100000);
    expect(check(long, "text")).toBe(long);
    expect(check(long, "string")).toBe(long);
    expect(check(long, "varchar")).toBe(long);
  });

  it("renders the scalars a flow arrives with", () => {
    expect(check(42, "string(25)")).toBe("42");
    expect(check(true, "string(25)")).toBe("true");
    expect(check(10n, "string(25)")).toBe("10");
  });

  it("rejects an object rather than storing [object Object]", () => {
    expect(() => check({ a: 1 }, "string(25)")).toThrow(ParameterError);
    expect(() => check({ a: 1 }, "text")).toThrow(ParameterError);
  });
});

describe("length is counted in code points — not bytes, not UTF-16 units", () => {
  // 'ółć' is 3 code points and 6 UTF-8 bytes. A byte count calls it 6 and
  // rejects a value STRING(3) holds.
  it("counts ółć as three", () => {
    expect(check("ółć", "string(3)")).toBe("ółć");
    expect(check("ółć", "varchar(3)")).toBe("ółć");
    expect(() => check("ółć", "string(2)")).toThrow(/at most 2 .*got 3/);
  });

  // '🙈' is 1 code point, 2 UTF-16 units and 4 UTF-8 bytes — the value that
  // separates a code point count from String.prototype.length.
  it("counts an emoji as one", () => {
    expect(check("🙈", "string(1)")).toBe("🙈");
    expect(check("a🙈", "string(2)")).toBe("a🙈");
    expect(() => check("a🙈", "string(1)")).toThrow(/at most 1 .*got 2/);
    expect(() => check("🙈🙈🙈", "char(2)")).toThrow(/at most 2 .*got 3/);
  });
});

describe("BYTES — the name PostgreSQL does not have", () => {
  it("accepts a Buffer, a Uint8Array and a base64 string", () => {
    const buf = Buffer.from("hi");
    expect(check(buf, "bytes")).toBe(buf);
    expect(check(new Uint8Array([1, 2]), "bytes")).toEqual(Buffer.from([1, 2]));
    expect(check(buf.toString("base64"), "bytes").toString()).toBe("hi");
  });

  it("answers to bytea and blob", () => {
    expect(check(Buffer.from("hi"), "bytea").toString()).toBe("hi");
    expect(check(Buffer.from("hi"), "blob").toString()).toBe("hi");
  });

  it("rejects a value that is not binary", () => {
    expect(() => check(5, "bytes")).toThrow(ParameterError);
    expect(() => check({ b: 1 }, "bytes")).toThrow(ParameterError);
  });
});

describe("BOOL", () => {
  it("accepts booleans, the usual words and 0/1", () => {
    expect(check(true, "boolean")).toBe(true);
    expect(check("TRUE", "bool")).toBe(true);
    expect(check("no", "boolean")).toBe(false);
    expect(check(1, "bool")).toBe(true);
    expect(check(0, "bool")).toBe(false);
  });

  it("rejects anything it would have to guess at", () => {
    expect(() => check("maybe", "boolean")).toThrow(ParameterError);
    expect(() => check(2, "bool")).toThrow(ParameterError);
  });
});

describe("REAL and DOUBLE PRECISION", () => {
  it("gives REAL the same range as DOUBLE PRECISION", () => {
    // https://www.cockroachlabs.com/docs/stable/float — every float type is
    // stored as 64-bit IEEE754, so FLOAT4/REAL is not a narrower range to
    // check against, only a narrower name.
    expect(check(1e300, "real")).toBe(1e300);
    expect(check(1e300, "float4")).toBe(1e300);
    expect(check(1.5, "double precision")).toBe(1.5);
    expect(check("1.5", "float8")).toBe(1.5);
  });

  it("rejects what is not a finite number", () => {
    expect(() => check("abc", "real")).toThrow(ParameterError);
    expect(() => check(NaN, "real")).toThrow(ParameterError);
    expect(() => check(Infinity, "double precision")).toThrow(ParameterError);
  });
});

describe("DATE, TIMESTAMP and TIMESTAMPTZ", () => {
  it("accepts a Date, an ISO string and an epoch number", () => {
    const date = new Date("2026-08-07T10:00:00.000Z");
    expect(check(date, "date")).toBe(date);
    expect(check("2026-08-07T10:00:00.000Z", "timestamp")).toEqual(date);
    expect(check(date.getTime(), "timestamptz")).toEqual(date);
    expect(check("2026-08-07", "date")).toEqual(new Date("2026-08-07T00:00:00.000Z"));
  });

  it("rejects an Invalid Date rather than passing NaN to the driver", () => {
    expect(() => check(new Date("nope"), "date")).toThrow(/valid date/);
    expect(() => check("not a date", "date")).toThrow(ParameterError);
    // 8.64e15 ms is the last instant a JS Date can hold; one more is Invalid,
    // and an Invalid Date is an object that passes every typeof check.
    expect(() => check(new Date(8.64e15 + 1), "timestamp")).toThrow(ParameterError);
    expect(() => check(8.64e15 + 1, "timestamptz")).toThrow(ParameterError);
  });

  it("takes the largest date JS can express, which CockroachDB still can", () => {
    // +275760-09-13 sits inside DATE's 5874897-12-31 and inside TIMESTAMP's
    // 294276-12-31, so nothing here needs an upper bound of its own.
    expect(check(new Date(8.64e15), "date")).toEqual(new Date(8.64e15));
    expect(check(new Date(8.64e15), "timestamp")).toEqual(new Date(8.64e15));
  });

  it("rejects a date before the minimum the reference gives", () => {
    // DATE and TIMESTAMP start at 4714-11-24 BC; JS reaches -271821-04-20, so
    // this is the end where the JS type is the wider one. With no year zero,
    // 4714 BC is the ISO extended (astronomical) year -004713.
    expect(check(new Date("-004713-11-24T00:00:00.000Z"), "timestamp")).toBeInstanceOf(Date);
    expect(() => check(new Date("-004713-11-23T23:59:59.999Z"), "timestamp")).toThrow(ParameterError);
    expect(() => check(new Date(-8.64e15), "date")).toThrow(ParameterError);
    expect(() => check(new Date(-8.64e15), "timestamptz")).toThrow(ParameterError);
  });

  it("allows precision 0 to 6 and no more", () => {
    expect(check(new Date("2026-08-07T10:00:00.000Z"), "timestamp(6)")).toBeInstanceOf(Date);
    expect(check(new Date("2026-08-07T10:00:00.000Z"), "timestamptz(0)")).toBeInstanceOf(Date);
    expect(() => check(new Date("2026-08-07T10:00:00.000Z"), "timestamp(7)")).toThrow(/precision of at most 6/);
  });

  it("rejects the wrong kind of value", () => {
    expect(() => check({ when: "now" }, "date")).toThrow(ParameterError);
    expect(() => check(true, "timestamp")).toThrow(ParameterError);
  });
});

describe("TIME and TIMETZ", () => {
  it("accepts a time of day, which is what a TIME column is bound with", () => {
    // new Date('10:30:00') is Invalid, so a TIME parameter cannot be checked by
    // routing it through the Date constructor the way TIMESTAMP is.
    expect(check("10:30:00", "time")).toBeDefined();
    expect(check("10:30:00.123456", "time")).toBeDefined();
    expect(check("10:30:00+02:00", "time with time zone")).toBeDefined();
    expect(check("10:30:00+02:00", "timetz")).toBeDefined();
  });

  it("takes 24:00:00, the largest value the reference names", () => {
    // https://www.cockroachlabs.com/docs/stable/time — TIME '24:00:00' is a
    // value CockroachDB stores, displayed back as 00:00:00.
    expect(check("24:00:00", "time")).toBeDefined();
    expect(() => check("24:00:00.000001", "time")).toThrow(ParameterError);
    expect(() => check("25:00:00", "time")).toThrow(ParameterError);
  });

  it("rejects what is not a time", () => {
    expect(() => check("noon", "time")).toThrow(ParameterError);
    expect(() => check("10:70:00", "time")).toThrow(ParameterError);
    expect(() => check({ h: 10 }, "time")).toThrow(ParameterError);
  });

  it("allows precision 0 to 6 and no more", () => {
    expect(check("10:30:00", "time(6)")).toBeDefined();
    expect(() => check("10:30:00", "time(7)")).toThrow(/precision of at most 6/);
  });
});

describe("INTERVAL — a duration, not a point in time", () => {
  // https://www.cockroachlabs.com/docs/stable/interval lists four literal
  // forms. None of them is a Date, and treating the type as one rejects every
  // value a user would actually write.
  it("accepts the four documented literal forms", () => {
    expect(check("1-2 3 4:5:6", "interval")).toBeDefined();
    expect(check("P1Y2M3DT4H5M6S", "interval")).toBeDefined();
    expect(check("1 year 2 months 3 days 4 hours 5 minutes 6 seconds", "interval")).toBeDefined();
    expect(check("1 yr 2 mons 3 d 4 hrs 5 mins 6 secs", "interval")).toBeDefined();
  });

  it("rejects a value that names no duration", () => {
    expect(() => check("sometime", "interval")).toThrow(ParameterError);
    expect(() => check({ days: 1 }, "interval")).toThrow(ParameterError);
  });

  it("allows precision 0 to 6 and no more", () => {
    expect(check("1 day", "interval(6)")).toBeDefined();
    expect(() => check("1 day", "interval(7)")).toThrow(/precision of at most 6/);
  });
});

describe("JSON and JSONB", () => {
  it("passes an object or an array through and parses a string", () => {
    expect(check({ a: 1 }, "jsonb")).toEqual({ a: 1 });
    expect(check([1, 2], "jsonb")).toEqual([1, 2]);
    expect(check('{"a":1}', "json")).toEqual({ a: 1 });
  });

  it("treats JSON and JSONB alike, because on CockroachDB they are one type", () => {
    expect(check('{"a":1}', "json")).toEqual(check('{"a":1}', "jsonb"));
  });

  it("rejects text that is not JSON", () => {
    expect(() => check("{nope", "jsonb")).toThrow(/valid JSON/);
    expect(() => check("plain text", "json")).toThrow(ParameterError);
    expect(() => check(42, "jsonb")).toThrow(ParameterError);
  });
});

describe("UUID — the shape, not just the length", () => {
  const UUID = "acde070d-8c4c-4f0d-9d8a-162843c10333";

  it("accepts every spelling the reference lists", () => {
    // https://www.cockroachlabs.com/docs/stable/uuid
    expect(check(UUID, "uuid")).toBeDefined();
    expect(check("ACDE070D-8C4C-4F0D-9D8A-162843C10333", "uuid")).toBeDefined();
    expect(check("acde070d8c4c4f0d9d8a162843c10333", "uuid")).toBeDefined();
    expect(check(`{${UUID}}`, "uuid")).toBeDefined();
    expect(check(`urn:uuid:${UUID}`, "uuid")).toBeDefined();
  });

  it("rejects 36 characters that are not a UUID", () => {
    // A length check alone calls this one valid, which is the whole gap: it is
    // exactly 36 characters and nothing else about it is right.
    expect("not-a-uuid-not-a-uuid-not-a-uuid-abc").toHaveLength(36);
    expect(() => check("not-a-uuid-not-a-uuid-not-a-uuid-abc", "uuid")).toThrow(ParameterError);
    expect(() => check("acde070d-8c4c-4f0d-9d8a-162843c1033g", "uuid")).toThrow(ParameterError);
  });

  it("rejects a UUID with the wrong number of digits", () => {
    expect(() => check("acde070d-8c4c-4f0d-9d8a-162843c1033", "uuid")).toThrow(ParameterError);
    expect(() => check(`${UUID}3`, "uuid")).toThrow(ParameterError);
    expect(() => check(42, "uuid")).toThrow(ParameterError);
  });
});

describe("INET — node:net can decide this one", () => {
  it("accepts IPv4 and IPv6, with and without a subnet mask", () => {
    // https://www.cockroachlabs.com/docs/stable/inet
    expect(check("190.0.0.0", "inet")).toBeDefined();
    expect(check("190.0.0.0/24", "inet")).toBeDefined();
    expect(check("2001:4f8:3:ba:2e0:81ff:fe22:d1f1", "inet")).toBeDefined();
    expect(check("2001:4f8:3:ba:2e0:81ff:fe22:d1f1/120", "inet")).toBeDefined();
    expect(check("::ffff:192.168.0.1/24", "inet")).toBeDefined();
  });

  it("rejects an address that is not one", () => {
    expect(() => check("nope", "inet")).toThrow(ParameterError);
    expect(() => check("999.0.0.1", "inet")).toThrow(ParameterError);
    expect(() => check("190.0.0", "inet")).toThrow(ParameterError);
    expect(() => check(42, "inet")).toThrow(ParameterError);
  });

  it("rejects a prefix length no address has", () => {
    expect(check("190.0.0.0/32", "inet")).toBeDefined();
    expect(() => check("190.0.0.0/33", "inet")).toThrow(ParameterError);
    expect(check("2001:4f8:3:ba:2e0:81ff:fe22:d1f1/128", "inet")).toBeDefined();
    expect(() => check("2001:4f8:3:ba:2e0:81ff:fe22:d1f1/129", "inet")).toThrow(ParameterError);
  });
});

describe("BIT and VARBIT — zeroes and ones, and a length that means two things", () => {
  it("requires BIT(n) to be exactly n bits", () => {
    // https://www.cockroachlabs.com/docs/stable/bit — BIT(n) is a fixed size:
    // "bit string length does not match type BIT(n)" for anything else, which
    // makes it the one length check here that is also a minimum.
    expect(check("10110011", "bit(8)")).toBe("10110011");
    expect(() => check("101100111", "bit(8)")).toThrow(ParameterError);
    expect(() => check("1011001", "bit(8)")).toThrow(ParameterError);
    expect(check("1", "bit")).toBe("1");
    expect(() => check("10", "bit")).toThrow(ParameterError);
  });

  it("lets VARBIT(n) be shorter but not longer", () => {
    expect(check("10110011", "bit varying(8)")).toBe("10110011");
    expect(check("101", "varbit(8)")).toBe("101");
    expect(check("", "varbit(8)")).toBe("");
    expect(() => check("101100111", "bit varying(8)")).toThrow(ParameterError);
  });

  it("accepts nothing but 0 and 1", () => {
    expect(() => check("10110012", "bit(8)")).toThrow(ParameterError);
    expect(() => check("1011 0011", "bit(9)")).toThrow(ParameterError);
    expect(() => check("B'10110011'", "bit(8)")).toThrow(ParameterError);
    expect(() => check(10110011, "bit(8)")).toThrow(ParameterError);
  });

  it("puts no maximum on n, unlike PostgreSQL", () => {
    // The reference gives VARBIT "variable with no maximum" and names no limit
    // for n; 83886080 is PostgreSQL's number and does not belong here.
    expect(check("101", "bit varying(2147483647)")).toBe("101");
  });
});

describe("GEOMETRY and GEOGRAPHY — pass-through, on purpose", () => {
  it("carries whatever the flow sends", () => {
    // WKT, EWKT, WKB hex and GeoJSON are all valid input, and a parser for
    // them is a spatial library, not a type check. Nothing is invented here:
    // the value goes to the server and the server decides.
    expect(check("POINT(-118.4079 33.9434)", "geometry")).toBe("POINT(-118.4079 33.9434)");
    expect(check("SRID=4326;POINT(0 0)", "geography")).toBe("SRID=4326;POINT(0 0)");
    expect(check({ type: "Point", coordinates: [0, 0] }, "geometry")).toEqual({
      type: "Point",
      coordinates: [0, 0],
    });
    expect(check("not wkt at all", "geography")).toBe("not wkt at all");
  });
});

describe("the shared rules still hold for a CockroachDB type", () => {
  it("passes null and undefined through", () => {
    expect(check(null, "string(25)")).toBeNull();
    expect(check(undefined, "int8")).toBeUndefined();
    expect(check(null, "uuid")).toBeNull();
  });

  it("checks every element of a spread parameter", () => {
    expect(check(["1", 2], "int8")).toEqual([1, 2]);
    expect(() => check([1, 99999, 3], "int2")).toThrow(/Parameter :col\[1\] — 99999 is outside/);
    expect(() => check(["ok", "far too long for this"], "string(5)")).toThrow(/Parameter :col\[1\]/);
  });

  it("treats an array as the value itself for a JSONB column", () => {
    expect(check(["a", "b"], "jsonb")).toEqual(["a", "b"]);
  });
});

describe("types CockroachDB added to PostgreSQL's", () => {
  it("BOX2D, TSVECTOR, TSQUERY and PG_LSN are text the server parses", () => {
    expect(check("BOX(1 2,3 4)", "box2d")).toBe("BOX(1 2,3 4)");
    expect(check("a fat cat", "tsvector")).toBe("a fat cat");
    expect(check("fat & cat", "tsquery")).toBe("fat & cat");
    expect(check("0/16B3748", "pg_lsn")).toBe("0/16B3748");
  });

  it("CITEXT is text", () => {
    expect(check("Żółw", "citext")).toBe("Żółw");
  });

  it("LTREE is a dotted label path", () => {
    expect(check("top.science.astronomy", "ltree")).toBe("top.science.astronomy");
    expect(() => check("a..b", "ltree")).toThrow(/label path/);
  });
});

describe("VECTOR(n) — pgvector's type, built in", () => {
  it("takes n numbers", () => {
    expect(check([1, 2, 3], "vector(3)")).toEqual([1, 2, 3]);
    expect(() => check([1, 2], "vector(3)")).toThrow(/exactly 3 numbers/);
    expect(() => check(new Array(16001).fill(0), "vector")).toThrow(/at most 16000/);
  });
});
