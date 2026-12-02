import { afterEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  CAPABILITIES,
  CAPABILITY_NAMES,
  capability,
  capabilitiesOf,
  statementNeeds,
  statementProblem,
  assertStatementSupported,
} = require("../../lib/capabilities");
const { PRODUCT_IDS, PRODUCTS } = require("../../lib/sql/dialect");
const { ManagedPool } = require("../../lib/pool");
const { ParameterError } = require("../../lib/errors");
const { resultSetSupport } = require("../../lib/result-sets");
const { outputSupport } = require("../../lib/output-params");
const { preview } = require("../../lib/editor-preview");
const { parseSql } = require("../../lib/sql/parse");

/** Products whose statement capabilities were measured as missing. */
const LACKING = Object.entries(CAPABILITIES).flatMap(([product, caps]) =>
  ["transactions", "delete", "update", "returning"]
    .filter((name) => typeof caps[name] === "string")
    .map((name) => [product, name]),
);

describe("capabilities — one table, per product", () => {
  it("decides every capability for every product, with a reason where it says no", () => {
    for (const id of PRODUCT_IDS) {
      for (const name of CAPABILITY_NAMES) {
        const support = capability(id, name);
        expect(typeof support.supported, `${id}.${name}`).toBe("boolean");
        if (!support.supported) expect(support.reason, `${id}.${name}`).toMatch(/\w{3}/);
      }
    }
  });

  it("keys only products and engines that exist, and only capabilities that exist", () => {
    for (const [key, caps] of Object.entries(CAPABILITIES)) {
      expect(
        PRODUCTS[key] || ["postgres", "mysql", "mssql", "oracle", "sqlite", "firebird", "clickhouse"].includes(key),
      ).toBeTruthy();
      for (const [name, value] of Object.entries(caps)) {
        expect(CAPABILITY_NAMES, `${key}.${name}`).toContain(name);
        expect(value === true || typeof value === "string", `${key}.${name}`).toBe(true);
      }
    }
  });

  it("result sets and output parameters are read from it", () => {
    for (const id of PRODUCT_IDS) {
      expect(resultSetSupport(id)).toEqual(capability(id, "resultSets"));
      expect(outputSupport(id)).toEqual(capability(id, "outputs"));
    }
  });

  it("falls back to the engine one capability at a time", () => {
    // TiDB names its own result sets, and says nothing about transactions.
    expect(capability("tidb", "resultSets").supported).toBe(false);
    expect(capability("tidb", "transactions")).toEqual({ supported: true });
  });

  it("refuses an unknown product, and an unknown capability loudly", () => {
    expect(capability("nope", "resultSets")).toEqual({ supported: false, reason: "Unknown database: nope" });
    expect(() => capability("mysql", "teleport")).toThrow(/Unknown capability/);
    expect(statementProblem("nope", "DELETE FROM t")).toBeNull();
  });

  it("capabilitiesOf lists them all", () => {
    expect(Object.keys(capabilitiesOf("postgres"))).toEqual(CAPABILITY_NAMES);
  });
});

describe("statementNeeds — read from the SQL text, never from a value", () => {
  it("sees the statement's first word", () => {
    expect(statementNeeds("DELETE FROM t WHERE a = :a", "postgres")).toEqual(["delete"]);
    expect(statementNeeds("  update t set a = 1", "postgres")).toEqual(["update"]);
    expect(statementNeeds("ROLLBACK", "postgres")).toEqual(["transactions"]);
    expect(statementNeeds("start transaction", "mysql")).toEqual(["transactions"]);
    expect(statementNeeds("SELECT 1", "postgres")).toEqual([]);
    expect(statementNeeds("INSERT INTO t (a) VALUES (:a)", "postgres")).toEqual([]);
  });

  it("sees RETURNING only on a statement that writes", () => {
    expect(statementNeeds("INSERT INTO t (a) VALUES (:a) RETURNING id", "postgres")).toEqual(["returning"]);
    expect(statementNeeds("DELETE FROM t RETURNING *", "postgres")).toEqual(["delete", "returning"]);
    expect(statementNeeds("SELECT returning FROM t", "postgres")).toEqual([]);
  });

  it("skips comments, strings, quoted names and placeholders", () => {
    expect(statementNeeds("-- DELETE\n/* ROLLBACK */ SELECT 'DELETE' AS \"update\"", "postgres")).toEqual([]);
    expect(statementNeeds("INSERT INTO t (a) VALUES ('RETURNING')", "postgres")).toEqual([]);
    expect(statementNeeds("# DELETE\nSELECT 1", "mysql")).toEqual([]);
    expect(statementNeeds("INSERT INTO t (`returning`) VALUES (:returning)", "mysql")).toEqual([]);
  });

  it("answers nothing for SQL that does not parse — the parser says why later", () => {
    expect(statementNeeds("DELETE FROM t WHERE a = 'open", "postgres")).toEqual([]);
  });

  it("parseSql's code keeps every offset", () => {
    const sql = "SELECT 'a:b' /* c */ , :x -- d\n FROM t";
    const { code } = parseSql(sql, "postgres");
    expect(code).toHaveLength(sql.length);
    expect(code).not.toMatch(/a:b|c \*|:x| d/);
    expect(code.trim().startsWith("SELECT")).toBe(true);
  });
});

describe("a statement the product cannot honour", () => {
  const saved = JSON.parse(JSON.stringify(CAPABILITIES.tidb));
  afterEach(() => {
    CAPABILITIES.tidb = JSON.parse(JSON.stringify(saved));
  });

  it("is refused with the product's reason, short for the status and full for the log", () => {
    CAPABILITIES.tidb.delete = "TiDB keeps its rows today";
    expect(statementProblem("tidb", "DELETE FROM t")).toEqual({
      capability: "delete",
      message: "DELETE not supported: TiDB keeps its rows today",
      status: "DELETE not supported on TiDB",
    });
    expect(() => assertStatementSupported("tidb", "DELETE FROM t")).toThrow(ParameterError);
    expect(statementProblem("tidb", "SELECT 1")).toBeNull();
    // MySQL, on the same engine, is not affected.
    expect(statementProblem("mysql", "DELETE FROM t")).toBeNull();
  });

  it("is refused by the pool before connecting", async () => {
    CAPABILITIES.tidb.transactions = "TiDB ignores them today";
    // Nothing listens on port 1: reaching the driver would fail differently.
    const pool = new ManagedPool({ dialect: "tidb", host: "127.0.0.1", port: 1, database: "x", user: "u" });
    try {
      const err = await pool.query("ROLLBACK", {}).catch((e) => e);
      expect(err).toBeInstanceOf(ParameterError);
      expect(err.message).toBe("Transactions not supported: TiDB ignores them today");
    } finally {
      await pool.close();
    }
  });

  it("is shown by the SQL Editor's preview", () => {
    CAPABILITIES.tidb.update = "TiDB refuses today";
    expect(preview({ product: "tidb", sql: "UPDATE t SET a = 1" }).statement).toEqual({
      capability: "update",
      message: "UPDATE not supported: TiDB refuses today",
    });
    expect(preview({ product: "mysql", sql: "UPDATE t SET a = 1" }).statement).toBeUndefined();
  });

  it("measured gaps, each with its reason", () => {
    for (const [product, name] of LACKING) {
      expect(capability(product, name).supported, `${product}.${name}`).toBe(false);
    }
  });
});
