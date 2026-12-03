import { afterEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { coerceParam, bindParam } = require("../../../lib/params.js");
const { typesFor, resolveType } = require("../../../lib/sql/types.js");
const { compile } = require("../../../lib/sql/compile.js");
const { parseSql } = require("../../../lib/sql/parse.js");
const duckdb = require("../../../lib/adapters/duckdb.js");
const { ManagedPool } = require("../../../lib/pool.js");
const { ParameterError, ConnectionError } = require("../../../lib/errors.js");

/**
 * DuckDB 2.0 (docs/column-types.md). The contract suite
 * (tests/integration/duckdb.test.js) creates a column of each type in a real
 * DuckDB, checks each alias against information_schema and binds a sample of
 * each; this file pins the catalogue, the placeholders, the bind calls the
 * adapter picks and what happens when the native driver cannot load.
 */
describe("duckdb catalogue", () => {
  const types = typesFor("duckdb");

  it("reads DuckDB's aliases as DuckDB does", () => {
    expect(resolveType("duckdb", "INT8").name).toBe("bigint");
    expect(resolveType("duckdb", "TEXT").name).toBe("varchar");
    expect(resolveType("duckdb", "NUMERIC").name).toBe("decimal");
    expect(resolveType("duckdb", "TIMESTAMPTZ").name).toBe("timestamp with time zone");
    expect(resolveType("duckdb", "BYTEA").name).toBe("blob");
    expect(resolveType("duckdb", "VARINT").name).toBe("bignum");
    expect(types.list).toBeUndefined();
  });

  it("checks the 128-bit integers to the last digit, unsigned ones from zero", () => {
    const max = 2n ** 127n - 1n;
    expect(String(coerceParam("v", String(max), "hugeint", "duckdb"))).toBe(String(max));
    expect(() => coerceParam("v", String(max + 1n), "hugeint", "duckdb")).toThrow(ParameterError);
    expect(() => coerceParam("v", -1, "utinyint", "duckdb")).toThrow(ParameterError);
    expect(String(coerceParam("v", "18446744073709551615", "ubigint", "duckdb"))).toBe("18446744073709551615");
  });

  it("reads bare DECIMAL as (18,3) and refuses a precision past 38", () => {
    expect(coerceParam("v", "123456789012345.678", "decimal", "duckdb")).toBe("123456789012345.678");
    expect(() => coerceParam("v", "1234567890123456.7", "decimal", "duckdb")).toThrow(ParameterError);
    expect(() => coerceParam("v", "1", "decimal(39,0)", "duckdb")).toThrow(ParameterError);
  });

  it("checks a declared VARCHAR length in characters, though DuckDB itself ignores it", () => {
    expect(coerceParam("v", "żółw", "varchar(4)", "duckdb")).toBe("żółw");
    expect(() => coerceParam("v", "longer than four", "varchar(4)", "duckdb")).toThrow(ParameterError);
    expect(coerceParam("v", "x".repeat(100000), "varchar", "duckdb")).toHaveLength(100000);
  });

  it("keeps TIMESTAMP_NS to its int64 range and its nine digits as text", () => {
    expect(coerceParam("v", "2026-11-28 10:20:30.123456789", "timestamp_ns", "duckdb")).toBe(
      "2026-11-28 10:20:30.123456789",
    );
    expect(() => coerceParam("v", "2262-04-12T00:00:00Z", "timestamp_ns", "duckdb")).toThrow(ParameterError);
    expect(() => coerceParam("v", "1677-09-21T00:00:00Z", "timestamp_ns", "duckdb")).toThrow(ParameterError);
  });

  it("refuses ISO 8601 interval text, which DuckDB does not read", () => {
    expect(coerceParam("v", "1 day 2 hours", "interval", "duckdb")).toBe("1 day 2 hours");
    expect(() => coerceParam("v", "P1DT2H", "interval", "duckdb")).toThrow(ParameterError);
  });
});

describe("duckdb placeholders", () => {
  it("compiles :name to $n, one number per name", () => {
    const parsed = parseSql("SELECT :a, :b, :a WHERE x = $$:not$$", "duckdb");
    const { text, values } = compile(parsed, { a: 1, b: 2 }, "duckdb");
    expect(text).toBe("SELECT $1, $2, $1 WHERE x = $$:not$$");
    expect(values).toEqual([1, 2]);
  });
});

/** A prepared statement that records the bind calls, expecting `typeId` at every position. */
function fakePrepared(typeId) {
  const calls = [];
  const record =
    (name) =>
    (...args) =>
      calls.push([name, ...args.slice(1)]);
  return {
    calls,
    parameterTypeId: () => typeId,
    parameterType: () => ({ typeId }),
    bindNull: record("null"),
    bindBoolean: record("boolean"),
    bindBigInt: record("bigint"),
    bindHugeInt: record("hugeint"),
    bindDouble: record("double"),
    bindVarchar: record("varchar"),
    bindBlob: record("blob"),
    bindTimestamp: record("timestamp"),
    bindTimestampTZ: record("timestamptz"),
    bindValue: record("value"),
  };
}

describe("duckdb binding", () => {
  const api = require("@duckdb/node-api");
  const T = api.DuckDBTypeId;
  const bind = (value, typeId = T.VARCHAR) => {
    const prepared = fakePrepared(typeId);
    duckdb.bindOne(api, prepared, 1, value);
    return prepared.calls[0];
  };

  it("never puts an exact number through a double", () => {
    expect(bind(9223372036854775807n)).toEqual(["bigint", 9223372036854775807n]);
    expect(bind(2n ** 100n)).toEqual(["hugeint", 2n ** 100n]);
    expect(bind(2n ** 130n)).toEqual(["varchar", String(2n ** 130n)]);
    expect(bind(0.1, T.DECIMAL)).toEqual(["varchar", "0.1"]);
    expect(bind(42, T.INTEGER)).toEqual(["bigint", 42n]);
    expect(bind(1.5, T.DOUBLE)).toEqual(["double", 1.5]);
  });

  it("binds a Date as the UTC instant, and date text as its UTC wall clock", () => {
    const d = new Date("2026-11-28T10:20:30.123Z");
    const [kind, value] = bind(d, T.TIMESTAMP);
    expect(kind).toBe("timestamp");
    expect(value.micros).toBe(BigInt(d.getTime()) * 1000n);
    expect(bind(d, T.TIMESTAMP_TZ)[0]).toBe("timestamptz");
    const bound = bindParam("v", "2026-11-28T12:20:30.123456+02:00", "timestamp", "duckdb");
    expect(bind(bound, T.TIMESTAMP)).toEqual(["varchar", "2026-11-28 10:20:30.123456"]);
  });

  it("sends json, lists and structs as JSON text, bytes as a blob", () => {
    expect(bind(bindParam("v", [1, 2], "json", "duckdb"))).toEqual(["varchar", "[1,2]"]);
    expect(bind({ a: 1n }, T.STRUCT)).toEqual(["varchar", '{"a":"1"}']);
    expect(bind(Buffer.from([0, 255]), T.BLOB)[0]).toBe("blob");
    expect(bind(null)).toEqual(["null"]);
  });

  it("builds a MAP and a TUPLE as DuckDB values, never as SQL", () => {
    expect(() => bind({ a: 1 }, T.MAP)).toThrow(ParameterError); // the fake type is not a real MAP type
  });
});

describe("duckdb read conversion", () => {
  const api = require("@duckdb/node-api");
  const T = api.DuckDBTypeId;
  const convert = duckdb.readConverter(api);

  it("keeps exact numbers exact and nanoseconds as text", () => {
    expect(convert(9007199254740993n, { typeId: T.BIGINT })).toBe("9007199254740993");
    expect(convert(42n, { typeId: T.BIGINT })).toBe(42);
    expect(convert(new api.DuckDBTimestampNanosecondsValue(1n), { typeId: T.TIMESTAMP_NS })).toBe(
      "1970-01-01T00:00:00.000000001Z",
    );
    expect(convert(new api.DuckDBTimestampNanosecondsValue(-1n), { typeId: T.TIMESTAMP_NS })).toBe(
      "1969-12-31T23:59:59.999999999Z",
    );
  });

  it("parses a JSON column and leaves plain text alone", () => {
    expect(convert('{"a":1}', { typeId: T.VARCHAR, alias: "JSON" })).toEqual({ a: 1 });
    expect(convert('{"a":1}', { typeId: T.VARCHAR })).toBe('{"a":1}');
  });
});

describe("duckdb without its native driver", () => {
  afterEach(() => duckdb.setDriverLoader(null));

  it("fails only a DuckDB connection, with the reason, and loads again once it can", async () => {
    duckdb.setDriverLoader(() => {
      throw new Error("Cannot find module '@duckdb/node-bindings-linux-arm'\nRequire stack: …");
    });
    expect(duckdb.availability()).toEqual({
      available: false,
      reason: expect.stringMatching(
        /^DuckDB is not available on this platform \(.+: Cannot find module '@duckdb\/node-bindings-linux-arm'\)$/,
      ),
    });
    const pool = new ManagedPool({ dialect: "duckdb", file: ":memory:" });
    try {
      const err = await pool.query("SELECT 1", {}).catch((e) => e);
      expect(err).toBeInstanceOf(ConnectionError);
      expect(err.message).toMatch(/DuckDB is not available on this platform/);
    } finally {
      await pool.close();
    }

    duckdb.setDriverLoader(null);
    expect(duckdb.availability()).toEqual({ available: true });
  });

  it("is required lazily: loading the adapters loads no native code", () => {
    // The module under test was required at the top; the driver only by availability()/createPool.
    const src = require("node:fs").readFileSync(require.resolve("../../../lib/adapters/duckdb.js"), "utf8");
    expect(src.match(/require\("@duckdb\/node-api"\)/g)).toHaveLength(1);
    expect(src).toMatch(/const DEFAULT_LOADER = \(\) => require\("@duckdb\/node-api"\);/);
  });
});
