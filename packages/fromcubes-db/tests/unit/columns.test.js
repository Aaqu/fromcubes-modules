import { afterEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { compile } = require("../../lib/sql/compile");
const { ManagedPool } = require("../../lib/pool");
const { QueryError } = require("../../lib/errors");
const { APP_NAME } = require("../../lib/settings");
const postgres = require("../../lib/adapters/postgres");
const mysql = require("../../lib/adapters/mysql");
const mssql = require("../../lib/adapters/mssql");

let HAS_SQLITE = true;
try {
  require("node:sqlite");
} catch {
  HAS_SQLITE = false;
}

describe("PostgreSQL: one statement per query, always", () => {
  function fakePool(answer) {
    const seen = [];
    return {
      seen,
      pool: {
        query: async (config) => {
          seen.push(config);
          return answer;
        },
      },
    };
  }

  it("sends every query through the extended protocol, values or not", async () => {
    // The simple protocol (what pg picks for a query without values) runs
    // `UPDATE …; SELECT …` whole and answers with an array the adapter lost.
    const { pool, seen } = fakePool({ rows: [], rowCount: 0, fields: [] });
    await postgres.execute(pool, compile("SELECT 1", {}, "postgres"));
    await postgres.execute(pool, compile("SELECT :a", { a: 1 }, "postgres"));
    expect(seen.map((config) => config.queryMode)).toEqual(["extended", "extended"]);
  });

  it("names the columns by pg's type names, also with no row", async () => {
    const { pool } = fakePool({
      rows: [],
      rowCount: 0,
      fields: [
        { name: "id", dataTypeID: 23 },
        { name: "at", dataTypeID: 1184 },
        { name: "tags", dataTypeID: 1009 },
        { name: "embedding", dataTypeID: 99999 },
      ],
    });
    const result = await postgres.execute(pool, compile("SELECT id, at, tags, embedding FROM t", {}, "postgres"));
    expect(result.columns).toEqual([
      { name: "id", type: "int4" },
      { name: "at", type: "timestamptz" },
      { name: "tags", type: "text[]" },
      // An extension's type has an OID pg does not know by name.
      { name: "embedding", type: null },
    ]);
  });

  describe("application_name", () => {
    const pgPath = require.resolve("pg");
    const real = require.cache[pgPath];
    let created = null;

    function stubPg() {
      const realPg = require("pg");
      class Pool {
        constructor(options) {
          created = options;
        }
        on() {}
        async connect() {
          return { release() {} };
        }
      }
      require.cache[pgPath] = { ...real, exports: { ...realPg, Pool } };
    }

    afterEach(() => {
      require.cache[pgPath] = real;
      created = null;
    });

    it("defaults to fromcubes-db and yields to options.application_name", async () => {
      stubPg();
      const base = { host: "h", database: "d", onPoolError() {} };
      await postgres.createPool(base);
      expect(created.application_name).toBe(APP_NAME);
      await postgres.createPool({ ...base, options: { application_name: "sqltool" } });
      expect(created.application_name).toBe("sqltool");
    });
  });
});

describe("MySQL: columns under the names the SQL uses", () => {
  it("maps protocol types, telling text from binary by character set", async () => {
    const fields = [
      { name: "id", columnType: 3, characterSet: 63 },
      { name: "name", columnType: 253, characterSet: 255 },
      { name: "hash", columnType: 253, characterSet: 63 },
      { name: "body", columnType: 252, characterSet: 255 },
      { name: "blob", columnType: 251, characterSet: 63 },
      { name: "price", columnType: 246, characterSet: 63 },
    ];
    const pool = { execute: async () => [[], fields] };
    const result = await mysql.execute(pool, compile("SELECT 1", {}, "mysql"));
    expect(result.columns).toEqual([
      { name: "id", type: "int" },
      { name: "name", type: "varchar" },
      { name: "hash", type: "varbinary" },
      { name: "body", type: "text" },
      { name: "blob", type: "longblob" },
      { name: "price", type: "decimal" },
    ]);
  });

  it("has no columns for a statement that changes rows", async () => {
    const pool = { execute: async () => [{ affectedRows: 2, insertId: 0 }, undefined] };
    const result = await mysql.execute(pool, compile("UPDATE t SET a = 1", {}, "mysql"));
    expect(result.columns).toEqual([]);
  });
});

describe("SQL Server: columns in the server's order", () => {
  it("reads the T-SQL declaration of each column", async () => {
    const sql = require("mssql");
    const recordset = [];
    recordset.columns = {
      name: { index: 1, name: "name", type: sql.NVarChar },
      id: { index: 0, name: "id", type: sql.Int },
    };
    const pool = {
      request: () => ({ input() {}, output() {}, query: async () => ({ recordset, rowsAffected: [0] }) }),
    };
    const result = await mssql.execute(pool, compile("SELECT id, name FROM t", {}, "mssql"));
    expect(result.columns).toEqual([
      { name: "id", type: "int" },
      { name: "name", type: "nvarchar" },
    ]);
  });
});

describe.skipIf(!HAS_SQLITE)("SQLite: one statement per query, and its columns", () => {
  async function withPool(run) {
    const pool = new ManagedPool({ dialect: "sqlite", file: ":memory:", poolMax: 1 });
    try {
      await pool.query("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)", {});
      await run(pool);
    } finally {
      await pool.close();
    }
  }

  it("refuses a second statement and runs neither", async () => {
    // node:sqlite prepares the first statement and silently drops the rest.
    await withPool(async (pool) => {
      await expect(pool.query("INSERT INTO t (name) VALUES ('a'); SELECT * FROM t", {})).rejects.toBeInstanceOf(
        QueryError,
      );
      const { rows } = await pool.query("SELECT count(*) AS n FROM t", {});
      expect(rows[0].n).toBe(0);
    });
  });

  it("takes a trailing semicolon, comments and a trigger body", async () => {
    await withPool(async (pool) => {
      await pool.query("SELECT 1; -- done\n /* and this */ ;", {});
      await pool.query(
        "CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE t SET name = 'x' WHERE id = 0; DELETE FROM t WHERE id < 0; END;",
        {},
      );
    });
  });

  it("names the columns of an empty result, declared type or none", async () => {
    await withPool(async (pool) => {
      const result = await pool.query("SELECT id, name, 1 + 1 AS two FROM t WHERE 0", {});
      expect(result.rows).toEqual([]);
      expect(result.columns).toEqual([
        { name: "id", type: "INTEGER" },
        { name: "name", type: "TEXT" },
        { name: "two", type: null },
      ]);
      const written = await pool.query("INSERT INTO t (name) VALUES (:n)", { n: "a" });
      expect(written.columns).toEqual([]);
    });
  });
});
