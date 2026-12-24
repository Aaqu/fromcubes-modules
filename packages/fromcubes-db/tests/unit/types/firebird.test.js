import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { coerceParam, bindParam } = require("../../../lib/params.js");
const { typesFor, resolveType } = require("../../../lib/sql/types.js");
const { compile } = require("../../../lib/sql/compile.js");
const { toFirebird, wireValueFor, WIRE, patchDriver } = require("../../../lib/adapters/firebird.js");

/**
 * Firebird 4.0+ (docs/column-types.md). The contract suite
 * (tests/integration/firebird.test.js) creates a column of each type, checks
 * each alias against RDB$FIELDS and binds a sample of each; this file pins the
 * catalogue and the adapter's own date encoding.
 */
describe("firebird catalogue", () => {
  const types = typesFor("firebird");

  it("lists the types of the Firebird 5.0 reference", () => {
    expect(Object.keys(types).sort()).toEqual(
      [
        "bigint",
        "binary",
        "blob",
        "blob sub_type text",
        "boolean",
        "char",
        "date",
        "decfloat",
        "decimal",
        "double precision",
        "float",
        "int128",
        "integer",
        "nchar",
        "nchar varying",
        "numeric",
        "smallint",
        "time",
        "time with time zone",
        "timestamp",
        "timestamp with time zone",
        "varbinary",
        "varchar",
      ].sort(),
    );
  });

  it("keeps NUMERIC and DECIMAL apart — Firebird stores them as different sub-types", () => {
    expect(resolveType("firebird", "dec").name).toBe("decimal");
    expect(resolveType("firebird", "numeric").name).toBe("numeric");
  });

  it("reads both BLOB spellings", () => {
    expect(resolveType("firebird", "BLOB SUB_TYPE 1").name).toBe("blob sub_type text");
    expect(resolveType("firebird", "blob sub_type binary").name).toBe("blob");
  });

  it("checks INT128 to its last digit", () => {
    expect(coerceParam("v", "170141183460469231731687303715884105727", "int128", "firebird")).toBe(2n ** 127n - 1n);
    expect(() => coerceParam("v", "170141183460469231731687303715884105728", "int128", "firebird")).toThrow();
  });

  it("takes DECFLOAT(16) and DECFLOAT(34) only", () => {
    expect(() => coerceParam("v", "1.5", "decfloat(16)", "firebird")).not.toThrow();
    expect(() => coerceParam("v", "1.5", "decfloat(20)", "firebird")).toThrow(/16 or 34/);
  });

  it("keeps a fourth fractional digit of a TIMESTAMP as text", () => {
    expect(coerceParam("v", "2026-11-28T10:20:30.1234", "timestamp", "firebird")).toBe("2026-11-28T10:20:30.1234");
  });

  it("accepts a time zone as an offset, Z or UTC — not a region name", () => {
    expect(() => coerceParam("v", "10:20:30+02:00", "time with time zone", "firebird")).not.toThrow();
    expect(() => coerceParam("v", "10:20:30 UTC", "time with time zone", "firebird")).not.toThrow();
    expect(() => coerceParam("v", "10:20:30 Europe/Warsaw", "time with time zone", "firebird")).toThrow();
  });
});

describe("firebird placeholders", () => {
  it("are positional question marks, one per use", () => {
    const { text, values } = compile(
      "SELECT * FROM t WHERE a = :a OR b = :a AND c IN (:...cs)",
      { a: 1, cs: [2, 3] },
      "firebird",
    );
    expect(text).toBe("SELECT * FROM t WHERE a = ? OR b = ? AND c IN (?, ?)");
    expect(values).toEqual([1, 1, 2, 3]);
  });
});

describe("toFirebird", () => {
  it("sends a whole number past INT64 as text, the driver would throw outside the request", () => {
    expect(toFirebird(1e30)).toBe("1e+30");
    expect(toFirebird(bindParam("v", -2e25, "double precision", "firebird"))).toBe("-2e+25");
    expect(toFirebird(2 ** 63)).toBe("9223372036854776000");
    for (const v of [7, 7.5, 5e12, -(2 ** 63)]) expect(toFirebird(v)).toBe(v);
  });

  it("unwraps a declared value and sends a BigInt as its digits", () => {
    expect(toFirebird(bindParam("v", "żółw", "varchar(10)", "firebird"))).toBe("żółw");
    expect(toFirebird(12345678901234567890n)).toBe("12345678901234567890");
  });

  it("leaves text and Dates alone — they are encoded once the parameter type is known", () => {
    const d = new Date("2026-11-28T10:20:30.123Z");
    expect(toFirebird(d)).toBe(d);
    expect(toFirebird("2026-11-28")).toBe("2026-11-28");
  });
});

describe("firebird wire encoding of dates and times", () => {
  const TIMESTAMP = 510;
  const TIME = 560;
  const DATE = 570;
  const TIMESTAMP_TZ = 32754;
  const TIME_TZ = 32756;
  const VARCHAR = 448;
  const wire = (type, value) => {
    const carrier = wireValueFor(type, value);
    return carrier && carrier[WIRE];
  };
  // 2026-11-28 is day 61385 since 1858-11-17.
  const DAY = 40587 + Date.UTC(2026, 10, 28) / 86400000;

  it("encodes naive text as UTC, with four fractional digits", () => {
    expect(wire(TIMESTAMP, "2026-11-28 10:20:30.1234")).toEqual({
      blr: "timestamp",
      days: DAY,
      ticks: ((10 * 60 + 20) * 60 + 30) * 10000 + 1234,
    });
  });

  it("encodes a Date by its UTC wall clock, whatever the process zone", () => {
    expect(wire(TIMESTAMP, new Date("2026-11-28T00:00:00.500Z"))).toEqual({ blr: "timestamp", days: DAY, ticks: 5000 });
  });

  it("moves text with an offset to UTC and keeps the offset as the zone", () => {
    expect(wire(TIMESTAMP_TZ, "2026-11-28T01:00:00+02:00")).toEqual({
      blr: "timestamp_tz",
      days: DAY - 1,
      ticks: 23 * 3600 * 10000,
      zone: 1439 + 120,
    });
    expect(wire(TIMESTAMP_TZ, "2026-11-28T01:00:00Z").zone).toBe(65535);
  });

  it("encodes a time of day, and a date as the day alone", () => {
    expect(wire(TIME, "10:20")).toEqual({ blr: "time", ticks: (10 * 60 + 20) * 60 * 10000 });
    expect(wire(TIME_TZ, "00:30-01:00")).toEqual({ blr: "time_tz", ticks: 90 * 60 * 10000, zone: 1439 - 60 });
    expect(wire(DATE, "2026-11-28")).toEqual({ blr: "date", days: DAY });
  });

  it("leaves everything else to the driver", () => {
    expect(wireValueFor(VARCHAR, "2026-11-28")).toBeNull();
    expect(wireValueFor(TIMESTAMP, "not a date")).toBeNull();
    expect(wireValueFor(TIMESTAMP, "2026-02-30")).toBeNull();
    expect(wireValueFor(DATE, "10:20")).toBeNull();
    expect(wireValueFor(TIMESTAMP, 42)).toBeNull();
  });
});

// The driver has a parameter class per wire shape. One the patch misses encodes
// the carrier itself, a Date at 0, and the server stores 1970 without an error.
describe("firebird driver patch", () => {
  const TIME_TZ = 32756;
  const TIMESTAMP_TZ = 32754;

  it.each([
    ["SQLParamDate", 570, "2026-11-28", ["days"], 12],
    ["SQLParamDate", 510, "2026-11-28 10:20:30.1234", ["days", "ticks"], 35],
    ["SQLParamTimeTz", TIME_TZ, "10:20:30+02:00", ["ticks", "zone"], 28],
    ["SQLParamTimeStampTz", TIMESTAMP_TZ, "2026-11-28 10:20:30.1234+02:00", ["days", "ticks", "zone"], 29],
  ])("%s of type %i sends the exact value", (name, type, value, parts, blrCode) => {
    patchDriver();
    const Param = require("node-firebird/lib/wire/xsqlvar")[name];
    const carrier = wireValueFor(type, value);
    const sent = [];
    const write = (n) => sent.push(n);
    const param = new Param(carrier);
    param.encode({ addInt: write, addUInt: write });
    expect(sent).toEqual(parts.map((part) => carrier[WIRE][part]));
    const blr = [];
    param.calcBlr({ addByte: (n) => blr.push(n), addShort: () => {}, addWord: () => {} });
    expect(blr).toEqual([blrCode]);
  });
});
