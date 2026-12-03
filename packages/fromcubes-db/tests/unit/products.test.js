import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { compile } = require("../../lib/sql/compile.js");
const { parseSql } = require("../../lib/sql/parse.js");
const { driverConfigFor } = require("../../lib/settings.js");
const { adapterFor } = require("../../lib/adapters/index.js");
const {
  DIALECTS,
  PRODUCTS,
  PRODUCT_IDS,
  byDatabase,
  engineFor,
  isProduct,
  lexisFor,
} = require("../../lib/sql/dialect.js");

/**
 * MariaDB is not MySQL and CockroachDB is not PostgreSQL — they are separate
 * choices that happen to run on the same engine today. These tests pin both
 * halves of that: they behave identically now, and one of them can be given its
 * own behaviour without the other moving.
 */

const SHARED = [
  ["mariadb", "mysql"],
  ["cockroachdb", "postgres"],
  ["yugabytedb", "postgres"],
  ["timescaledb", "postgres"],
  ["cratedb", "postgres"],
  ["tidb", "mysql"],
  ["vitess", "mysql"],
  ["oceanbase", "mysql"],
];

describe("products and engines", () => {
  it("lists every product separately", () => {
    expect(PRODUCT_IDS).toEqual([
      "postgres",
      "cockroachdb",
      "yugabytedb",
      "timescaledb",
      "cratedb",
      "mysql",
      "mariadb",
      "tidb",
      "vitess",
      "oceanbase",
      "mssql",
      "oracle",
      "sqlite",
      "firebird",
      "clickhouse",
      "duckdb",
      "spanner",
    ]);
  });

  it("gives every product its own label", () => {
    const labels = PRODUCT_IDS.map((id) => PRODUCTS[id].label);
    expect(new Set(labels).size).toBe(labels.length);
    expect(PRODUCTS.mariadb.label).toBe("MariaDB");
    expect(PRODUCTS.cockroachdb.label).toBe("CockroachDB");
  });

  it("points every product at an engine this package implements", () => {
    for (const id of PRODUCT_IDS) expect(DIALECTS).toContain(PRODUCTS[id].engine);
  });

  it("keeps CockroachDB on its own port", () => {
    expect(PRODUCTS.cockroachdb.defaultPort).toBe(26257);
    expect(PRODUCTS.postgres.defaultPort).toBe(5432);
  });

  it("accepts engine ids too, so old saved values keep working", () => {
    expect(isProduct("postgres")).toBe(true);
    expect(engineFor("postgres")).toBe("postgres");
    expect(isProduct("nosuchdb")).toBe(false);
    expect(() => engineFor("nosuchdb")).toThrow(/Unknown database/);
  });
});

describe.each(SHARED)("%s currently rides on the %s engine", (product, engine) => {
  const SQL = "SELECT * FROM t WHERE a = :a AND b IN (:...bs)";
  const values = { a: 1, bs: [2, 3] };

  it("emits the same SQL as its engine", () => {
    expect(compile(SQL, values, product).text).toBe(compile(SQL, values, engine).text);
  });

  it("parses with the same lexis", () => {
    expect(lexisFor(product)).toBe(lexisFor(engine));
    expect(parseSql(SQL, product).names).toEqual(parseSql(SQL, engine).names);
  });

  it("loads the same driver", () => {
    expect(adapterFor(product)).toBe(adapterFor(engine));
  });

  it("builds the same driver configuration", () => {
    const config = { pgSsl: "require", mySsl: true, appName: "x", host: "h", database: "d" };
    expect(driverConfigFor(product, config)).toEqual(driverConfigFor(engine, config));
  });
});

describe("the door left open for splitting a product off", () => {
  it("prefers an entry keyed by the product over its engine", () => {
    const table = { mysql: "shared", mariadb: "its own" };
    expect(byDatabase(table, "mysql")).toBe("shared");
    expect(byDatabase(table, "mariadb")).toBe("its own");
  });

  it("falls back to the engine when the product declares nothing", () => {
    expect(byDatabase({ postgres: "shared" }, "cockroachdb")).toBe("shared");
  });

  it("returns undefined for a database nobody declared", () => {
    expect(byDatabase({ postgres: "shared" }, "nosuchdb")).toBeUndefined();
  });
});
