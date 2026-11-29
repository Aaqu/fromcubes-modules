import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { coerceParam, bindParam } = require("../../../lib/params.js");
const { typesFor, resolveType } = require("../../../lib/sql/types.js");
const { compile } = require("../../../lib/sql/compile.js");
const { toClickHouse, fromClickHouse } = require("../../../lib/adapters/clickhouse.js");
const { ParameterError } = require("../../../lib/errors.js");

/**
 * ClickHouse 25.8+ (docs/column-types.md). The contract suite
 * (tests/integration/clickhouse.test.js) creates a column of each type, checks
 * each alias against system.columns and binds a sample of each; this file pins
 * the catalogue, the placeholder text and the adapter's conversions.
 */
describe("clickhouse catalogue", () => {
  const types = typesFor("clickhouse");

  it("keeps the server's spelling and is looked up in any case", () => {
    expect(types.Int32).toBeDefined();
    expect(resolveType("clickhouse", "int32").name).toBe("Int32");
    expect(resolveType("clickhouse", "LOWCARDINALITY").name).toBe("LowCardinality");
  });

  it("reads the MySQL-style aliases as the server does", () => {
    expect(resolveType("clickhouse", "TINYINT").name).toBe("Int8");
    expect(resolveType("clickhouse", "VARCHAR").name).toBe("String");
    expect(resolveType("clickhouse", "BINARY").name).toBe("FixedString");
    expect(resolveType("clickhouse", "TIMESTAMP").name).toBe("DateTime");
    expect(resolveType("clickhouse", "DOUBLE PRECISION").name).toBe("Float64");
  });

  it("checks a type wrapped in Nullable or LowCardinality as the type inside", () => {
    expect(() => coerceParam("v", 300, "Nullable(UInt8)", "clickhouse")).toThrow(ParameterError);
    expect(coerceParam("v", 255, "Nullable(UInt8)", "clickhouse")).toBe(255);
    expect(() => coerceParam("v", 70000, "LowCardinality(Nullable(UInt16))", "clickhouse")).toThrow(ParameterError);
  });

  it("reads TINYINT UNSIGNED as UInt8's range", () => {
    expect(() => coerceParam("v", -1, "TINYINT UNSIGNED", "clickhouse")).toThrow(ParameterError);
    expect(coerceParam("v", 255, "TINYINT UNSIGNED", "clickhouse")).toBe(255);
  });

  it("checks the 256-bit integers to the last digit", () => {
    const max = 2n ** 256n - 1n;
    expect(String(coerceParam("v", String(max), "UInt256", "clickhouse"))).toBe(String(max));
    expect(() => coerceParam("v", String(max + 1n), "UInt256", "clickhouse")).toThrow(ParameterError);
  });

  it("does not read Decimal32(4) as a precision of 4", () => {
    expect(coerceParam("v", "12345.6789", "Decimal32(4)", "clickhouse")).toBe("12345.6789");
  });

  it("keeps DateTime to its range, DateTime64 past milliseconds as text", () => {
    expect(() => coerceParam("v", "1969-12-31T23:59:59Z", "DateTime", "clickhouse")).toThrow(ParameterError);
    expect(coerceParam("v", "2026-11-28 10:20:30.123456789", "DateTime64(9)", "clickhouse")).toBe(
      "2026-11-28 10:20:30.123456789",
    );
  });
});

describe("clickhouse binding", () => {
  it("binds every placeholder as Nullable(String), the same text for every value", () => {
    const { text } = compile("SELECT :a, :b, :a", { a: 1, b: 2 }, "clickhouse");
    expect(text).toMatch(
      /^SELECT \{p\d+:Nullable\(String\)\}, \{p\d+:Nullable\(String\)\}, \{p\d+:Nullable\(String\)\}$/,
    );
    expect(text.match(/\{(p\d+):/g)[0]).toBe(text.match(/\{(p\d+):/g)[2]);
  });

  it("sends values as the text the server converts", () => {
    expect(toClickHouse(null)).toBeNull();
    expect(toClickHouse(true)).toBe("1");
    expect(toClickHouse(NaN)).toBe("nan");
    expect(toClickHouse(-Infinity)).toBe("-inf");
    expect(toClickHouse(new Date("2026-11-28T10:20:30.123Z"))).toBe("2026-11-28 10:20:30.123");
    expect(toClickHouse([1, "a'b", null])).toBe("[1,'a\\'b',NULL]");
    expect(toClickHouse({ k: [1] })).toBe("{'k':[1]}");
  });

  it("sends a Tuple as (…) and JSON as its text", () => {
    expect(toClickHouse(bindParam("v", [1, "a"], "Tuple(Int32, String)", "clickhouse"))).toBe("(1,'a')");
    expect(toClickHouse(bindParam("v", { a: 1 }, "JSON", "clickhouse"))).toBe('{"a":1}');
  });

  it("refuses bytes that are not UTF-8", () => {
    expect(toClickHouse(Buffer.from("ok"))).toBe("ok");
    expect(() => toClickHouse(Buffer.from([0xff]))).toThrow(ParameterError);
  });
});

describe("clickhouse read-back", () => {
  it("hands values over as the other adapters do", () => {
    expect(fromClickHouse("42", "Int64")).toBe(42);
    expect(fromClickHouse("18446744073709551615", "Nullable(UInt64)")).toBe("18446744073709551615"); // past 2^53: exact text, as on every adapter;
    expect(Number.isNaN(fromClickHouse("nan", "Float64"))).toBe(true);
    expect(fromClickHouse("2026-11-28", "Date").toISOString()).toBe("2026-11-28T00:00:00.000Z");
    expect(fromClickHouse("2026-11-28T10:20:30Z", "DateTime('Europe/Warsaw')").toISOString()).toBe(
      "2026-11-28T10:20:30.000Z",
    );
    expect(fromClickHouse("2026-11-28T10:20:30.123Z", "DateTime64(3)")).toBeInstanceOf(Date);
    expect(fromClickHouse("2026-11-28T10:20:30.123456Z", "DateTime64(6)")).toBe("2026-11-28T10:20:30.123456Z");
  });
});
