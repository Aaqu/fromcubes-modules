import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { exactNumber, vectorArray } = require("../../lib/adapters/read.js");
const { ManagedPool } = require("../../lib/pool.js");

describe("exactNumber — a number only when the double is that number", () => {
  it("makes small integers and short decimals numbers", () => {
    expect(exactNumber("42")).toBe(42);
    expect(exactNumber("-9007199254740991")).toBe(-9007199254740991);
    expect(exactNumber("0.1")).toBe(0.1);
    expect(exactNumber(".5")).toBe(0.5);
    expect(exactNumber("1.50")).toBe(1.5);
    expect(exactNumber(7n)).toBe(7);
  });

  it("keeps as text what a double would change", () => {
    expect(exactNumber("9007199254740993")).toBe("9007199254740993");
    expect(exactNumber(2n ** 63n - 1n)).toBe("9223372036854775807");
    expect(exactNumber("12345678901234567890.123456789")).toBe("12345678901234567890.123456789");
    expect(exactNumber("0.1234567890123456")).toBe("0.1234567890123456");
  });

  it("leaves what is not a plain decimal alone", () => {
    expect(exactNumber(null)).toBeNull();
    expect(exactNumber("NaN")).toBe("NaN");
    expect(exactNumber("1e5")).toBe("1e5");
    expect(exactNumber(1.5)).toBe(1.5);
  });
});

describe("vectorArray", () => {
  it("turns every driver's vector into an array of numbers", () => {
    expect(vectorArray(new Float32Array([1, 2.5]))).toEqual([1, 2.5]);
    expect(vectorArray("[1,2.5,-3]")).toEqual([1, 2.5, -3]);
    expect(vectorArray([1, 2])).toEqual([1, 2]);
    expect(vectorArray(null)).toBeNull();
    expect(vectorArray("not a vector")).toBe("not a vector");
  });
});

describe("SQLite reads like the other products", () => {
  async function withPool(fn) {
    const pool = new ManagedPool({ dialect: "sqlite", file: ":memory:" });
    try {
      await fn(pool);
    } finally {
      await pool.close();
    }
  }

  it("reads an INTEGER past 2^53 instead of failing the whole row", async () => {
    await withPool(async (pool) => {
      await pool.query("CREATE TABLE t (big INTEGER, small INTEGER)", {});
      await pool.query("INSERT INTO t VALUES (:b, :s)", { b: 9223372036854775807n, s: 42 });
      const { rows } = await pool.query("SELECT big, small FROM t", {});
      expect(rows[0]).toEqual({ big: "9223372036854775807", small: 42 });
    });
  });

  it("hands over Buffers, ordinary objects and parsed JSON columns", async () => {
    await withPool(async (pool) => {
      await pool.query("CREATE TABLE t (b BLOB, j JSON, s TEXT)", {});
      await pool.query("INSERT INTO t VALUES (:b, :j, :s)", { b: Buffer.from([1, 255]), j: { a: 1 }, s: '{"a":1}' });
      const { rows } = await pool.query("SELECT b, j, s FROM t", {});
      expect(Buffer.isBuffer(rows[0].b)).toBe(true);
      expect(rows[0].j).toEqual({ a: 1 });
      // A TEXT column holding JSON is text: only the declaration says otherwise.
      expect(rows[0].s).toBe('{"a":1}');
      expect(Object.getPrototypeOf(rows[0])).toBe(Object.prototype);
    });
  });

  it("reports the generated key as a number", async () => {
    await withPool(async (pool) => {
      await pool.query("CREATE TABLE t (id INTEGER PRIMARY KEY, x TEXT)", {});
      const result = await pool.query("INSERT INTO t (x) VALUES (:x)", { x: "a" });
      expect(result.insertId).toBe(1);
    });
  });
});
