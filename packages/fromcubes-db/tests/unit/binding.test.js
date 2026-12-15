import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { bindParam, parseUtc } = require("../../lib/params.js");
const { Bound } = require("../../lib/bound.js");
const { toPg } = require("../../lib/adapters/postgres.js");
const { toMysql } = require("../../lib/adapters/mysql.js");
const { mssqlInput } = require("../../lib/adapters/mssql.js");
const { toOracle, SESSION_SETUP } = require("../../lib/adapters/oracle.js");
const { fromUtcText, utcWallClock } = require("../../lib/adapters/time.js");
const sql = require("mssql");
const oracledb = require("oracledb");

/**
 * The seam between a declared type and the driver: what each adapter hands its
 * driver for a value the type check let through. Every case here was a wrong
 * row on a real server before (tests/integration/contract.js finds them); this
 * file pins the mapping without Docker.
 */

describe("bindParam", () => {
  it("wraps a checked value with the type it was declared as", () => {
    const bound = bindParam("v", "2026-11-28T10:20:30Z", "timestamp(3)", "postgres");
    expect(bound).toBeInstanceOf(Bound);
    expect(bound.type).toBe("timestamp");
    expect(bound.spec.category).toBe("date");
    expect(bound.declared.precision).toBe(3);
    expect(bound.value).toBeInstanceOf(Date);
  });

  it("leaves a value with no declared type as it was", () => {
    expect(bindParam("v", 42, undefined, "postgres")).toBe(42);
  });

  it("wraps a list element by element, but a json array as one value", () => {
    const list = bindParam("v", [1, 2], "int", "postgres");
    expect(Array.isArray(list)).toBe(true);
    expect(list.every((b) => b instanceof Bound)).toBe(true);
    expect(bindParam("v", [1, 2], "jsonb", "postgres")).toBeInstanceOf(Bound);
    expect(bindParam("v", [1, 2], "vector(2)", "cockroachdb")).toBeInstanceOf(Bound);
  });

  it("still refuses what the type check refuses", () => {
    expect(() => bindParam("v", "x", "int", "postgres")).toThrow(/:v/);
  });
});

describe("a time without a zone is UTC", () => {
  it("reads naive text as UTC, and text with a zone as written", () => {
    expect(new Date(parseUtc("2026-11-28 10:20")).toISOString()).toBe("2026-11-28T10:20:00.000Z");
    expect(new Date(parseUtc("2026-11-28T10:20:00+02:00")).toISOString()).toBe("2026-11-28T08:20:00.000Z");
    expect(new Date(parseUtc("2026-11-28")).toISOString()).toBe("2026-11-28T00:00:00.000Z");
  });

  it("writes the UTC wall clock with the digits a Date could not carry", () => {
    expect(utcWallClock("2026-11-28T12:20:30.1234567+02:00")).toBe("2026-11-28 10:20:30.1234567");
    expect(utcWallClock(new Date("2026-11-28T10:20:30.5Z"), { separator: "T" })).toBe("2026-11-28T10:20:30.500");
  });

  it("reads a server's text back, BC years included", () => {
    expect(fromUtcText("2026-11-28 10:20:30.123456").toISOString()).toBe("2026-11-28T10:20:30.123Z");
    expect(fromUtcText("4714-11-24 00:00:00 BC", { bcSuffix: true }).toISOString()).toBe("-004713-11-24T00:00:00.000Z");
    expect(fromUtcText("infinity")).toBe(Infinity);
  });
});

describe("PostgreSQL and CockroachDB", () => {
  it("send a Date as its UTC instant, not pg's local-time text", () => {
    expect(toPg(new Date("2026-08-04T10:00:00.000Z"))).toBe("2026-08-04 10:00:00.000+00");
  });

  it("keep microseconds kept as text", () => {
    const bound = bindParam("v", "2026-11-28T10:20:30.123456Z", "timestamptz", "postgres");
    expect(toPg(bound)).toBe("2026-11-28 10:20:30.123456+00");
  });

  it("write a BC year the way the server reads it", () => {
    expect(toPg(new Date("-004713-11-24T00:00:00.000Z"))).toBe("4714-11-24 00:00:00.000+00 BC");
  });

  it("send a json array as JSON, never as a PostgreSQL array literal", () => {
    expect(toPg(bindParam("v", [1, "two"], "json", "postgres"))).toBe('[1,"two"]');
    expect(toPg(bindParam("v", { a: 1 }, "jsonb", "postgres"))).toBe('{"a":1}');
  });

  it("send a vector in pgvector's text form", () => {
    expect(toPg(bindParam("v", [1, 2.5], "vector(2)", "cockroachdb"))).toBe("[1,2.5]");
  });
});

describe("MySQL and MariaDB", () => {
  it("send json as text, so the server does not see a binary string", () => {
    expect(toMysql(bindParam("v", { a: 1 }, "json", "mysql"))).toBe('{"a":1}');
  });

  it("send a vector as its float32 little-endian bytes", () => {
    const bytes = toMysql(bindParam("v", [1, -2], "vector(2)", "mysql"));
    expect(Buffer.isBuffer(bytes)).toBe(true);
    expect([bytes.readFloatLE(0), bytes.readFloatLE(4)]).toEqual([1, -2]);
  });

  it("write a date as the UTC wall clock, and a DATE without a time to round", () => {
    expect(toMysql(bindParam("v", "2026-11-28T10:20:30.123456Z", "datetime(6)", "mysql"))).toBe(
      "2026-11-28 10:20:30.123456",
    );
    expect(toMysql(bindParam("v", new Date("9999-12-31T23:59:59.999Z"), "date", "mysql"))).toBe("9999-12-31");
  });

  it("send a bit string as its bytes", () => {
    expect(toMysql(bindParam("v", "101", "bit(3)", "mysql"))).toEqual(Buffer.from([5]));
  });
});

describe("SQL Server", () => {
  const input = (value, type) => mssqlInput(sql, bindParam("v", value, type, "mssql"));

  it("sends dates as ISO text the server converts, never tedious's legacy DATETIME", () => {
    expect(input(new Date("0001-01-01T00:00:00.000Z"), "datetime2")[1]).toBe("0001-01-01T00:00:00.000");
    expect(input(new Date("2026-11-28T10:20:30.123Z"), "date")[1]).toBe("2026-11-28");
    expect(input("2026-11-28T10:20:30.1234567+02:00", "datetimeoffset")[1]).toBe("2026-11-28T10:20:30.1234567+02:00");
    expect(input(new Date("2026-11-28T10:20:30.123Z"), "datetimeoffset")[1]).toBe("2026-11-28T10:20:30.123Z");
  });

  it("binds float and real as a double, whole numbers too", () => {
    for (const t of ["float", "float(53)", "real"]) {
      for (const v of [7, 7.5, 5e12, 1e30, -2e25, null]) {
        const [type, value] = input(v, t);
        expect(type).toBe(sql.Float);
        expect(value).toBe(v);
      }
    }
  });

  it("binds a plain whole number past bigint's range as a double, not as a bigint", () => {
    expect(mssqlInput(sql, 1e30)).toEqual([sql.Float, 1e30]);
    expect(mssqlInput(sql, -(2 ** 63) - 4096)).toEqual([sql.Float, -(2 ** 63) - 4096]);
    expect(mssqlInput(sql, 2 ** 63)).toEqual([sql.Float, 2 ** 63]);
    // In range: left to mssql's inference, as before.
    for (const v of [7, 7.5, 5e12, -(2 ** 63)]) expect(mssqlInput(sql, v)).toEqual([v]);
  });

  it("sends an untyped Date as datetime2", () => {
    const [type] = mssqlInput(sql, new Date());
    expect(type.type).toBe(sql.DateTime2);
  });

  it("sends json and vectors as JSON text", () => {
    expect(input({ a: 1 }, "json")[1]).toBe('{"a":1}');
    expect(input([1, 2], "vector(2)")[1]).toBe("[1,2]");
  });

  it("gives a NULL the column's type, so varbinary takes it", () => {
    const [type, value] = input(null, "varbinary(max)");
    expect(type.type).toBe(sql.VarBinary);
    expect(value).toBeNull();
  });

  it("keeps a short string out of nvarchar(max), which sql_variant refuses", () => {
    expect(input("abc", "sql_variant")[0].length).toBe(4000);
  });
});

describe("Oracle", () => {
  it("never lets an object from a flow read as a bind definition", () => {
    // { val, dir, type } is how oracledb spells a bind; a payload with those
    // keys must arrive as JSON, not be obeyed.
    const payload = { val: 1, dir: oracledb.BIND_OUT, type: oracledb.NUMBER };
    expect(toOracle(oracledb, payload)).toEqual({ val: payload, type: oracledb.DB_TYPE_JSON });
    expect(toOracle(oracledb, bindParam("v", payload, "json", "oracle"))).toEqual({
      val: payload,
      type: oracledb.DB_TYPE_JSON,
    });
  });

  it("binds a Date as an instant, which the UTC session stores as the UTC wall clock", () => {
    const when = new Date("2026-08-04T10:00:00.000Z");
    expect(toOracle(oracledb, when)).toEqual({ val: when, type: oracledb.DB_TYPE_TIMESTAMP_TZ });
    expect(SESSION_SETUP).toMatch(/TIME_ZONE = '\+00:00'/);
  });

  it("writes a BC date as SYYYY text — Oracle has no year zero", () => {
    expect(toOracle(oracledb, bindParam("v", new Date("-004711-01-01T00:00:00.000Z"), "date", "oracle"))).toBe(
      "-4712-01-01T00:00:00",
    );
  });

  it("keeps the nine digits and the offset of a timestamp kept as text", () => {
    const tz = bindParam("v", "2026-11-28T10:20:30.123456789+02:00", "timestamp with time zone", "oracle");
    expect(toOracle(oracledb, tz)).toBe("2026-11-28T10:20:30.123456789+02:00");
  });

  it("binds vectors as typed arrays of the declared format", () => {
    const f32 = toOracle(oracledb, bindParam("v", [1, 2], "vector(2, float32)", "oracle"));
    expect(f32.val).toBeInstanceOf(Float32Array);
    expect(f32.type).toBe(oracledb.DB_TYPE_VECTOR);
    expect(toOracle(oracledb, bindParam("v", [1, 2], "vector(2, int8)", "oracle")).val).toBeInstanceOf(Int8Array);
    expect(toOracle(oracledb, bindParam("v", [1, 2], "vector", "oracle")).val).toBeInstanceOf(Float64Array);
  });

  it("binds a boolean as BOOLEAN", () => {
    expect(toOracle(oracledb, bindParam("v", true, "boolean", "oracle"))).toEqual({
      val: true,
      type: oracledb.DB_TYPE_BOOLEAN,
    });
  });
});
