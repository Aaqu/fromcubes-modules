import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const {
  SET_NAME,
  RESERVED,
  resultSetSupport,
  parseSetNames,
  setsConfigProblem,
  shapeResultSets,
} = require("../../lib/result-sets");
const { PRODUCT_IDS } = require("../../lib/sql/dialect");
const { CAPABILITIES } = require("../../lib/capabilities");
const { ManagedPool } = require("../../lib/pool");
const { ResultSetCountError, QueryError, ParameterError, DbError } = require("../../lib/errors");
const errorsFromIndex = require("../../index.js");
const mysql = require("../../lib/adapters/mysql");
const mssql = require("../../lib/adapters/mssql");
const postgres = require("../../lib/adapters/postgres");
const oracle = require("../../lib/adapters/oracle");
const { preview, resultSetsOf } = require("../../lib/editor-preview");

const SUPPORTED = [
  "mssql",
  "mysql",
  "mariadb",
  "oracle",
  "postgres",
  "cockroachdb",
  "yugabytedb",
  "timescaledb",
  "oceanbase",
];
const UNSUPPORTED = ["cratedb", "tidb", "vitess", "sqlite", "firebird", "clickhouse", "duckdb", "spanner"];

describe("parseSetNames", () => {
  it("an empty field means no names", () => {
    for (const text of ["", "   ", undefined, null]) {
      expect(parseSetNames(text)).toEqual({ names: [], problems: [] });
    }
  });

  it("splits on commas and trims", () => {
    expect(parseSetNames(" cabinets,items ,  ports ")).toEqual({ names: ["cabinets", "items", "ports"], problems: [] });
  });

  it("takes every JavaScript identifier shape the dialog allows", () => {
    expect(parseSetNames("a, _b, $c, d1, controlCabinets, ALL_CAPS").problems).toEqual([]);
  });

  it("reports an empty slot by position rather than closing the gap", () => {
    expect(parseSetNames("a,,b").problems).toEqual(["Result set name 2 is empty"]);
    expect(parseSetNames("a,b,").problems).toEqual(["Result set name 3 is empty"]);
    expect(parseSetNames(",a").problems).toEqual(["Result set name 1 is empty"]);
    // Positions are kept, so an empty slot cannot shift later names.
    expect(parseSetNames("a,,b").names).toEqual(["a", "", "b"]);
  });

  it("refuses names that are not identifiers", () => {
    for (const bad of ["1abc", "my set", "a-b", "a.b", "ą", "a;b", "a'b"]) {
      expect(parseSetNames(bad).problems, bad).toHaveLength(1);
      expect(parseSetNames(bad).problems[0], bad).toMatch(/is not a valid name/);
    }
  });

  it("refuses names that would reach the prototype", () => {
    for (const name of RESERVED) {
      expect(parseSetNames(`a, ${name}`).problems).toEqual([`"${name}" cannot be a result set name`]);
    }
  });

  it("refuses a duplicate, case-sensitively", () => {
    expect(parseSetNames("a, b, a").problems).toEqual(['"a" is named twice']);
    expect(parseSetNames("a, A").problems).toEqual([]);
  });

  it("refuses a name over 64 characters", () => {
    expect(parseSetNames("x".repeat(64)).problems).toEqual([]);
    expect(parseSetNames("x".repeat(65)).problems[0]).toMatch(/longer than 64/);
  });

  it("refuses more than 256 names", () => {
    const many = Array.from({ length: 257 }, (_, i) => `s${i}`).join(",");
    expect(parseSetNames(many).problems).toContain("At most 256 result set names");
  });

  it("reports every problem, in order", () => {
    expect(parseSetNames("a,,1x,a").problems).toEqual([
      "Result set name 2 is empty",
      '"1x" is not a valid name — use letters, digits, _ and $, not starting with a digit',
      '"a" is named twice',
    ]);
  });
});

describe("shapeResultSets", () => {
  const sets = [[{ id: 1 }], [], [{ id: 2 }]];

  it("without names hands the sets on as they are", () => {
    expect(shapeResultSets(sets, [])).toBe(sets);
    expect(shapeResultSets([], [])).toEqual([]);
  });

  it("with names builds an object in the order given", () => {
    const out = shapeResultSets(sets, ["cabinets", "items", "ports"]);
    expect(out).toEqual({ cabinets: [{ id: 1 }], items: [], ports: [{ id: 2 }] });
    expect(Object.keys(out)).toEqual(["cabinets", "items", "ports"]);
    // The very same arrays, not copies.
    expect(out.cabinets).toBe(sets[0]);
  });

  it("refuses fewer sets than names, naming the span", () => {
    const names = ["cabinets", "items", "ports", "controlCabinets"];
    expect(() => shapeResultSets(sets, names, "mssql")).toThrow(
      "expected 4 result sets (cabinets…controlCabinets), got 3",
    );
  });

  it("refuses more sets than names", () => {
    expect(() => shapeResultSets(sets, ["a", "b"])).toThrow("expected 2 result sets (a…b), got 3");
  });

  it("says 'set' for one", () => {
    expect(() => shapeResultSets([], ["only"])).toThrow("expected 1 result set (only), got 0");
  });

  it("the error is a QueryError a flow can branch on, with both counts", () => {
    let caught;
    try {
      shapeResultSets(sets, ["a"], "mysql");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ResultSetCountError);
    expect(caught).toBeInstanceOf(QueryError);
    expect(caught).toBeInstanceOf(DbError);
    expect(caught.name).toBe("ResultSetCountError");
    expect(caught.dialect).toBe("mysql");
    expect(caught.expected).toBe(1);
    expect(caught.actual).toBe(3);
  });

  it("is exported from the package entry point with the other errors", () => {
    expect(errorsFromIndex.ResultSetCountError).toBe(ResultSetCountError);
  });
});

describe("which databases return result sets", () => {
  it("decides for every product the dialog offers", () => {
    for (const id of PRODUCT_IDS) {
      const support = resultSetSupport(id);
      expect(typeof support.supported, id).toBe("boolean");
      if (!support.supported) expect(support.reason, id).toMatch(/\w/);
    }
  });

  it("supports the products measured on a real server", () => {
    for (const id of SUPPORTED) expect(resultSetSupport(id).supported, id).toBe(true);
  });

  it("refuses the ones that cannot, each with its reason", () => {
    for (const id of UNSUPPORTED) expect(resultSetSupport(id).supported, id).toBe(false);
    expect(resultSetSupport("tidb").reason).toMatch(/no stored procedures/);
  });

  it("is decided per product, not per engine: TiDB is refused although MySQL works", () => {
    expect(CAPABILITIES.tidb.resultSets).toMatch(/no stored procedures/);
    expect(CAPABILITIES.mysql.resultSets).toBe(true);
  });

  it("refuses an unknown product", () => {
    expect(resultSetSupport("nope")).toEqual({ supported: false, reason: "Unknown database: nope" });
  });

  it("setsConfigProblem: a short status and a full message", () => {
    expect(setsConfigProblem("mssql", "a, b")).toBeNull();
    expect(setsConfigProblem("mssql", "")).toBeNull();
    expect(setsConfigProblem("sqlite", "a")).toEqual({
      message: expect.stringMatching(/^Result sets are not supported: SQLite has no stored procedures/),
      status: "result sets not supported on SQLite",
    });
    expect(setsConfigProblem("mysql", "a,a")).toEqual({ message: '"a" is named twice', status: '"a" is named twice' });
  });
});

describe("the edit dialog checks names the way the runtime does", () => {
  const html = fs.readFileSync(path.join(__dirname, "../../nodes/query.html"), "utf8");

  it("SET_NAME is the same pattern", () => {
    const m = /const SET_NAME = (\/.+\/);/.exec(html);
    expect(m).not.toBeNull();
    expect(m[1]).toBe(String(SET_NAME));
  });

  it("the reserved names are the same", () => {
    const m = /const RESERVED_SET_NAMES = (\[[^\]]*\]);/.exec(html);
    expect(m).not.toBeNull();
    expect(JSON.parse(m[1])).toEqual([...RESERVED]);
  });

  it("offers the shape and keeps rows the default", () => {
    expect(html).toContain('<option value="resultSets" data-i18n="output.resultSets">');
    expect(html).toMatch(/output: \{ value: "rows" \}/);
    expect(html).toContain('id="node-input-setNames"');
  });
});

describe("ManagedPool with result sets", () => {
  function fakeAdapter(answer) {
    const calls = [];
    return {
      calls,
      adapter: {
        async createPool() {
          return {};
        },
        async execute(pool, compiled, options) {
          calls.push({ compiled, options });
          return answer;
        },
        async closePool() {},
        translateError: (err) => err,
      },
    };
  }

  it("asks the adapter for sets and counts their rows itself", async () => {
    const { adapter, calls } = fakeAdapter({ sets: [[{ a: 1 }, { a: 2 }], [], [{ b: 1 }]], rowCount: 999 });
    const pool = new ManagedPool({ dialect: "mssql", adapter });
    try {
      const result = await pool.query("EXEC dbo.load @id = :id", { id: 1 }, { resultSets: true });
      expect(calls[0].options).toEqual({ resultSets: true });
      expect(result.sets).toHaveLength(3);
      expect(result.rowCounts).toEqual([2, 0, 1]);
      // The driver's own count (SQL Server counts every statement) is not used.
      expect(result.rowCount).toBe(3);
      expect(result.rows).toBeUndefined();
    } finally {
      await pool.close();
    }
  });

  it("an adapter answering no sets means zero sets", async () => {
    const { adapter } = fakeAdapter({});
    const pool = new ManagedPool({ dialect: "postgres", adapter });
    try {
      const result = await pool.query("SELECT 1", {}, { resultSets: true });
      expect(result).toMatchObject({ sets: [], rowCounts: [], rowCount: 0 });
    } finally {
      await pool.close();
    }
  });

  it("leaves the plain path alone", async () => {
    const { adapter, calls } = fakeAdapter({ rows: [{ a: 1 }], rowCount: 1 });
    const pool = new ManagedPool({ dialect: "mssql", adapter });
    try {
      const result = await pool.query("SELECT 1", {});
      expect(calls[0].options).toEqual({ resultSets: false });
      expect(result.rows).toEqual([{ a: 1 }]);
      expect(result.rowCounts).toBeUndefined();
    } finally {
      await pool.close();
    }
  });

  it("refuses on a product without result sets before connecting or running anything", async () => {
    for (const dialect of UNSUPPORTED) {
      let created = 0;
      const { adapter, calls } = fakeAdapter({ sets: [] });
      adapter.createPool = async () => {
        created++;
        return {};
      };
      const pool = new ManagedPool({ dialect, adapter, lazyConnect: true });
      try {
        await expect(pool.query("SELECT 1", {}, { resultSets: true })).rejects.toBeInstanceOf(ParameterError);
        expect(calls, dialect).toHaveLength(0);
        expect(created, dialect).toBe(0);
      } finally {
        await pool.close();
      }
    }
  });
});

describe("MySQL: what a CALL returns", () => {
  // The shapes mysql2 hands back, as measured on MySQL 26.10 and MariaDB 13.1.
  class ResultSetHeader {
    constructor() {
      this.fieldCount = 0;
      this.affectedRows = 0;
      this.insertId = 0;
    }
  }

  it("a CALL: one array per SELECT, the trailing header dropped, empty sets kept", () => {
    const call = [[{ a: 7 }], [], [{ big: "9007199254740993" }], new ResultSetHeader()];
    expect(mysql.setsOf(call)).toEqual([[{ a: 7 }], [], [{ big: "9007199254740993" }]]);
  });

  it("a CALL whose procedure ran no SELECT: no sets", () => {
    expect(mysql.setsOf([new ResultSetHeader()])).toEqual([]);
    expect(mysql.setsOf(new ResultSetHeader())).toEqual([]);
  });

  it("a plain SELECT is one set, an empty one included", () => {
    expect(mysql.setsOf([{ a: 1 }, { a: 2 }])).toEqual([[{ a: 1 }, { a: 2 }]]);
    expect(mysql.setsOf([])).toEqual([[]]);
  });

  it("a row that merely has a column called fieldCount is still a row", () => {
    const rows = [{ fieldCount: 0, affectedRows: 0 }];
    expect(mysql.setsOf(rows)).toEqual([rows]);
  });

  it("execute passes the sets through and binds the values as usual", async () => {
    const seen = [];
    const pool = {
      async execute(text, values) {
        seen.push({ text, values });
        return [[[{ a: 1 }], new ResultSetHeader()], []];
      },
    };
    const out = await mysql.execute(pool, { text: "CALL load(?)", values: [7] }, { resultSets: true });
    expect(out).toEqual({ sets: [[{ a: 1 }]] });
    expect(seen).toEqual([{ text: "CALL load(?)", values: [7] }]);
  });
});

describe("SQL Server: every recordset read by its own columns", () => {
  const sql = require("mssql");

  function recordset(rows, columns) {
    const set = rows.slice();
    set.columns = Object.fromEntries(columns.map(([name, type]) => [name, { name, type }]));
    return set;
  }

  it("readSet turns each set's BIGINT columns into exact numbers, and only those", () => {
    const set = recordset(
      [{ big: "9007199254740993", small: "42", text: "42" }],
      [
        ["big", sql.BigInt],
        ["small", sql.BigInt],
        ["text", sql.NVarChar],
      ],
    );
    // A recordset is an array carrying a `columns` property; compare the rows.
    expect([...mssql.readSet(sql, set)]).toEqual([{ big: "9007199254740993", small: 42, text: "42" }]);
  });

  it("execute returns every recordset, each normalised by its own column list", async () => {
    const recordsets = [
      recordset([{ id: "1" }], [["id", sql.NVarChar]]),
      recordset([], [["empty_col", sql.Int]]),
      recordset([{ id: "1" }], [["id", sql.BigInt]]),
    ];
    const inputs = [];
    const pool = {
      request() {
        return {
          input: (...args) => inputs.push(args),
          query: async () => ({ recordsets, recordset: recordsets[0], rowsAffected: [1, 0, 1] }),
        };
      },
    };
    const out = await mssql.execute(pool, { text: "EXEC dbo.load @id = @id", values: { id: 7 } }, { resultSets: true });
    // The first set's "1" is text in an nvarchar column; the third set's is a BIGINT.
    expect(out.sets.map((set) => [...set])).toEqual([[{ id: "1" }], [], [{ id: 1 }]]);
    expect(inputs[0][0]).toBe("id");
  });

  it("execute without the option still returns the first set only", async () => {
    const recordsets = [recordset([{ a: 1 }], [["a", sql.Int]]), recordset([{ b: 2 }], [["b", sql.Int]])];
    const pool = {
      request: () => ({ input() {}, query: async () => ({ recordsets, recordset: recordsets[0], rowsAffected: [] }) }),
    };
    const out = await mssql.execute(pool, { text: "EXEC x", values: {} });
    expect([...out.rows]).toEqual([{ a: 1 }]);
    expect(out.rowCount).toBe(1);
  });
});

describe("Oracle: implicit results", () => {
  function fakePool(answer) {
    const executed = [];
    let closed = 0;
    return {
      executed,
      closed: () => closed,
      pool: {
        async getConnection() {
          return {
            async execute(text, binds, options) {
              executed.push({ text, binds, options });
              return answer;
            },
            async close() {
              closed++;
            },
          };
        },
      },
    };
  }

  it("returns the DBMS_SQL.RETURN_RESULT cursors as sets, read through the same fetch handler", async () => {
    const fake = fakePool({ implicitResults: [[{ A: 7 }], [], [{ BIG: "9007199254740993" }]] });
    const out = await oracle.execute(
      fake.pool,
      { text: "BEGIN load(:id); END;", values: { id: 7 } },
      { resultSets: true },
    );
    expect(out).toEqual({ sets: [[{ A: 7 }], [], [{ BIG: "9007199254740993" }]] });
    expect(typeof fake.executed[0].options.fetchTypeHandler).toBe("function");
    expect(fake.closed()).toBe(1);
  });

  it("a plain SELECT is one set; a block that returned nothing, none", async () => {
    let fake = fakePool({ rows: [{ X: 1 }] });
    expect(await oracle.execute(fake.pool, { text: "SELECT 1 x FROM dual", values: {} }, { resultSets: true })).toEqual(
      {
        sets: [[{ X: 1 }]],
      },
    );
    fake = fakePool({ rowsAffected: 0 });
    expect(await oracle.execute(fake.pool, { text: "BEGIN NULL; END;", values: {} }, { resultSets: true })).toEqual({
      sets: [],
    });
  });
});

describe("PostgreSQL: refcursors read in the transaction that opened them", () => {
  const REFCURSOR = postgres.REFCURSOR_OID;

  function fakePool(script) {
    const log = [];
    let released;
    const client = {
      escapeIdentifier: (name) => `"${name.replace(/"/g, '""')}"`,
      async query(arg) {
        const text = typeof arg === "string" ? arg : arg.text;
        log.push(typeof arg === "string" ? text : { text, values: arg.values });
        return script(text, arg) || { rows: [], fields: [] };
      },
      release(err) {
        released = err === undefined ? "ok" : err;
      },
    };
    return { log, released: () => released, pool: { connect: async () => client } };
  }

  it("a SETOF refcursor function: BEGIN, the call, FETCH ALL per cursor, COMMIT", async () => {
    const fake = fakePool((text) => {
      if (/^SELECT/.test(text)) {
        return {
          fields: [{ name: "load", dataTypeID: REFCURSOR }],
          rows: [{ load: "<unnamed portal 1>" }, { load: "<unnamed portal 2>" }],
        };
      }
      if (text === 'FETCH ALL FROM "<unnamed portal 1>"') return { rows: [{ a: 7 }], fields: [] };
      if (text === 'FETCH ALL FROM "<unnamed portal 2>"') return { rows: [], fields: [] };
      return undefined;
    });
    const out = await postgres.execute(
      fake.pool,
      { text: "SELECT * FROM load($1)", values: [7] },
      { resultSets: true },
    );
    expect(out).toEqual({ sets: [[{ a: 7 }], []] });
    expect(fake.log).toEqual([
      "BEGIN",
      { text: "SELECT * FROM load($1)", values: [7] },
      'FETCH ALL FROM "<unnamed portal 1>"',
      'FETCH ALL FROM "<unnamed portal 2>"',
      "COMMIT",
    ]);
    expect(fake.released()).toBe("ok");
  });

  it("a procedure's INOUT cursors: one row, cursors in column order; a NULL cursor is an empty set", async () => {
    const fake = fakePool((text) => {
      if (/^CALL/.test(text)) {
        return {
          fields: [
            { name: "r1", dataTypeID: REFCURSOR },
            { name: "r2", dataTypeID: REFCURSOR },
            { name: "r3", dataTypeID: REFCURSOR },
          ],
          rows: [{ r1: "c1", r2: null, r3: "c3" }],
        };
      }
      if (/c1/.test(text)) return { rows: [{ x: 1 }] };
      if (/c3/.test(text)) return { rows: [{ y: 3 }] };
      return undefined;
    });
    const out = await postgres.execute(
      fake.pool,
      { text: "CALL load($1, NULL, NULL, NULL)", values: [1] },
      { resultSets: true },
    );
    expect(out).toEqual({ sets: [[{ x: 1 }], [], [{ y: 3 }]] });
    expect(fake.log.filter((l) => typeof l === "string" && l.startsWith("FETCH"))).toHaveLength(2);
  });

  it("a cursor name from the server is quoted as an identifier — a quote in it cannot end the statement", async () => {
    const evil = 'x"; DROP TABLE users; --';
    const fake = fakePool((text) => {
      if (/^SELECT/.test(text)) return { fields: [{ name: "c", dataTypeID: REFCURSOR }], rows: [{ c: evil }] };
      return undefined;
    });
    await postgres.execute(fake.pool, { text: "SELECT * FROM f()", values: [] }, { resultSets: true });
    expect(fake.log).toContain('FETCH ALL FROM "x""; DROP TABLE users; --"');
  });

  it("a query without refcursor columns is the one set it returned; one without columns, none", async () => {
    let fake = fakePool((text) =>
      /^SELECT/.test(text) ? { fields: [{ name: "a", dataTypeID: 23 }], rows: [{ a: 1 }] } : undefined,
    );
    expect(await postgres.execute(fake.pool, { text: "SELECT 1 a", values: [] }, { resultSets: true })).toEqual({
      sets: [[{ a: 1 }]],
    });
    expect(fake.log).toEqual(["BEGIN", { text: "SELECT 1 a", values: [] }, "COMMIT"]);

    fake = fakePool((text) => (/^UPDATE/.test(text) ? { fields: [], rows: [] } : undefined));
    expect(await postgres.execute(fake.pool, { text: "UPDATE t SET a = 1", values: [] }, { resultSets: true })).toEqual(
      {
        sets: [],
      },
    );
  });

  it("refuses refcursors mixed with ordinary columns, and rolls back", async () => {
    const fake = fakePool((text) =>
      /^SELECT/.test(text)
        ? {
            fields: [
              { name: "c", dataTypeID: REFCURSOR },
              { name: "n", dataTypeID: 23 },
            ],
            rows: [{ c: "x", n: 1 }],
          }
        : undefined,
    );
    await expect(
      postgres.execute(fake.pool, { text: "SELECT * FROM f()", values: [] }, { resultSets: true }),
    ).rejects.toThrow(/refcursor columns next to ordinary ones/);
    expect(fake.log[fake.log.length - 1]).toBe("ROLLBACK");
    expect(fake.released()).toBe("ok");
  });

  it("a failing call rolls back and gives the connection back", async () => {
    const fake = fakePool((text) => {
      if (/^SELECT/.test(text))
        throw Object.assign(new Error("function load(integer) does not exist"), { code: "42883" });
      return undefined;
    });
    await expect(
      postgres.execute(fake.pool, { text: "SELECT * FROM load($1)", values: [1] }, { resultSets: true }),
    ).rejects.toThrow(/does not exist/);
    expect(fake.log).toEqual(["BEGIN", { text: "SELECT * FROM load($1)", values: [1] }, "ROLLBACK"]);
    expect(fake.released()).toBe("ok");
  });

  it("a connection that cannot roll back is destroyed, not pooled", async () => {
    const lost = new Error("connection lost");
    const fake = fakePool((text) => {
      if (/^SELECT/.test(text)) throw new Error("boom");
      if (text === "ROLLBACK") throw lost;
      return undefined;
    });
    await expect(postgres.execute(fake.pool, { text: "SELECT 1", values: [] }, { resultSets: true })).rejects.toThrow(
      "boom",
    );
    expect(fake.released()).toBe(lost);
  });

  it("without the option nothing changes: pool.query, no transaction", async () => {
    const calls = [];
    const pool = {
      async query(arg) {
        calls.push(arg);
        return { rows: [{ load: "<unnamed portal 1>" }], rowCount: 1, command: "SELECT" };
      },
    };
    const out = await postgres.execute(pool, { text: "SELECT * FROM load($1)", values: [1] });
    expect(out.rows).toEqual([{ load: "<unnamed portal 1>" }]);
    expect(calls).toHaveLength(1);
  });
});

describe("SQL Editor preview", () => {
  it("shows the names and their problems, nothing about a count it cannot know", () => {
    expect(resultSetsOf("mssql", { output: "resultSets", setNames: "a, b" })).toEqual({
      supported: true,
      reason: undefined,
      names: ["a", "b"],
      problems: [],
    });
    expect(resultSetsOf("mssql", { output: "resultSets", setNames: "a,,a" }).problems).toEqual([
      "Result set name 2 is empty",
      '"a" is named twice',
    ]);
  });

  it("says why a database cannot return sets", () => {
    const out = resultSetsOf("clickhouse", { output: "resultSets", setNames: "a" });
    expect(out.supported).toBe(false);
    expect(out.reason).toMatch(/ClickHouse/);
  });

  it("stays silent for every other shape", () => {
    expect(resultSetsOf("mssql", { output: "rows", setNames: "a" })).toBeUndefined();
    expect(preview({ product: "mssql", sql: "SELECT 1" }).resultSets).toBeUndefined();
  });

  it("travels with the rest of the preview", () => {
    const out = preview({
      product: "mysql",
      sql: "CALL load(:id)",
      params: [{ name: "id", type: "num", value: "7" }],
      output: "resultSets",
      setNames: "cabinets, items",
    });
    expect(out.resultSets.names).toEqual(["cabinets", "items"]);
    expect(out.compiled.text).toBe("CALL load(?)");
  });
});
