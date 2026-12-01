import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { compile, nameParams } = require("../../lib/sql/compile.js");
const { ManagedPool } = require("../../lib/pool.js");
const { coerceParam, bindParam } = require("../../lib/params.js");
const { outParam } = require("../../lib/output-params.js");
const { DbError, QueryError, TimeoutError, ParameterError } = require("../../lib/errors.js");

/** Twelve parameters, so that `$1`/`@p1` sit beside `$10`/`@p10`. */
const NAMES = ["id", "b", "c", "d", "e", "f", "g", "h", "i", "total", "k", "l"];
const SQL = `SELECT ${NAMES.map((n) => `:${n}`).join(", ")}`;
const VALUES = Object.fromEntries(NAMES.map((n, i) => [n, i]));
const named = (dialect, message, sql = SQL, values = VALUES) => nameParams(message, compile(sql, values, dialect));

describe("compile records which name each placeholder stands for", () => {
  it("by position on positional dialects", () => {
    const c = compile("SELECT :a, :...ids, :a", { a: 1, ids: [7, 8] }, "postgres");
    expect(c.text).toBe("SELECT $1, $2, $3, $1");
    expect(c.placeholders).toEqual({ 1: ":a", 2: ":...ids[0]", 3: ":...ids[1]" });
    expect(compile("SELECT :a, :a", { a: 1 }, "mysql").placeholders).toEqual({ 1: ":a", 2: ":a" });
  });

  it("by bind key on named dialects", () => {
    expect(compile("SELECT :a, :b, :a", { a: 1, b: 2 }, "mssql").placeholders).toEqual({ p1: ":a", p2: ":b" });
  });
});

describe("nameParams — driver messages in the user's names", () => {
  it("PostgreSQL family: $N, never inside $1N", () => {
    for (const dialect of ["postgres", "cockroachdb", "yugabytedb"]) {
      expect(named(dialect, "could not determine data type of parameter $1")).toBe(
        "could not determine data type of parameter :id",
      );
      expect(named(dialect, "inconsistent types deduced for parameter $10")).toBe(
        "inconsistent types deduced for parameter :total",
      );
      // $13 was never bound; a$1 is not a placeholder.
      expect(named(dialect, "$13 and a$1")).toBe("$13 and a$1");
    }
  });

  it("SQL Server: @pN and tedious' quoted key, never @p1 inside @p10", () => {
    expect(named("mssql", "Validation failed for parameter 'p10'. Invalid number.")).toBe(
      "Validation failed for parameter ':total'. Invalid number.",
    );
    expect(named("mssql", "The parameterized query '(@p1 int,@p10 int)SELECT' expects the parameter '@p10'")).toBe(
      "The parameterized query '(:id int,:total int)SELECT' expects the parameter ':total'",
    );
    expect(named("mssql", "@p13 @p1x x@p1")).toBe("@p13 @p1x x@p1");
    // A bare p1 is an ordinary word — a column may well be called that.
    expect(named("mssql", "Invalid column name 'p1'.")).toBe("Invalid column name 'p1'.");
  });

  it("Oracle: :pN in either case, and the quoted bind name", () => {
    expect(named("oracle", 'NJS-097: no bind placeholder named ":P10" was found')).toBe(
      'NJS-097: no bind placeholder named ":total" was found',
    );
    expect(named("oracle", 'NJS-012: maxSize for bind "p1" must be specified')).toBe(
      'NJS-012: maxSize for bind ":id" must be specified',
    );
    expect(named("oracle", ":p13 :p1x")).toBe(":p13 :p1x");
  });

  it("ClickHouse: the compiled {pN:…}, and the key the server quotes", () => {
    expect(
      named("clickhouse", "Value abc cannot be parsed as Int32 for query parameter 'p10' because it isn't parsed"),
    ).toBe("Value abc cannot be parsed as Int32 for query parameter ':total' because it isn't parsed");
    expect(named("clickhouse", "Substitution `p1` is not set")).toBe("Substitution `:id` is not set");
    expect(named("clickhouse", "near {p1:Nullable(String)}, {p10:Nullable(String)}")).toBe("near :id, :total");
  });

  it("SQLite: the position node:sqlite reports", () => {
    expect(named("sqlite", "Provided value cannot be bound to SQLite parameter 10.")).toBe(
      "Provided value cannot be bound to SQLite parameter :total.",
    );
    expect(named("sqlite", "Provided value cannot be bound to SQLite parameter 13.")).toBe(
      "Provided value cannot be bound to SQLite parameter 13.",
    );
  });

  it("names a :...list item by its index", () => {
    expect(named("postgres", "bad $3", "SELECT :a WHERE x IN (:...ids)", { a: 1, ids: [5, 6] })).toBe("bad :...ids[1]");
  });

  it("leaves MySQL, Firebird and anything without placeholders alone", () => {
    expect(named("mysql", "Incorrect integer value: '$1' for column 'a' at row 1")).toBe(
      "Incorrect integer value: '$1' for column 'a' at row 1",
    );
    expect(named("firebird", "conversion error @p1")).toBe("conversion error @p1");
    expect(nameParams("x $1", undefined)).toBe("x $1");
  });
});

describe("ManagedPool.query — the error a flow sees", () => {
  function poolFailingWith(driverErr, dialect = "mssql") {
    const adapter = {
      dialect,
      async createPool() {
        return {};
      },
      async execute() {
        throw driverErr;
      },
      async closePool() {},
      translateError(err) {
        return err instanceof DbError ? err : new QueryError(err.message, { dialect, cause: err });
      },
    };
    return new ManagedPool({ dialect, adapter });
  }

  it("names the parameter and keeps the driver's text", async () => {
    const pool = poolFailingWith(new Error("Validation failed for parameter 'p2'. Invalid number."));
    try {
      const err = await pool.query("INSERT INTO t VALUES (:id, :total)", { id: 1, total: "x" }).catch((e) => e);
      expect(err).toBeInstanceOf(QueryError);
      expect(err.message).toBe("Validation failed for parameter ':total'. Invalid number.");
      expect(err.driverMessage).toBe("Validation failed for parameter 'p2'. Invalid number.");
      expect(err.stack.split("\n")[0]).toContain(":total");
    } finally {
      await pool.close();
    }
  });

  it("never touches an error the pool raised itself (no second translation)", async () => {
    const own = new TimeoutError("Query exceeded 5 ms at @p1");
    const pool = poolFailingWith(own);
    try {
      const err = await pool.query("SELECT :id", { id: 1 }).catch((e) => e);
      expect(err).toBe(own);
      expect(err.message).toBe("Query exceeded 5 ms at @p1");
      expect(err.driverMessage).toBeUndefined();
    } finally {
      await pool.close();
    }
  });
});

describe("our own parameter errors already speak in names", () => {
  it("type checks", () => {
    expect(() => coerceParam("total", "abc", "number")).toThrow(/^Parameter :total — /);
    expect(() => coerceParam("total", 70000, "smallint", "postgres")).toThrow(/^Parameter :total — /);
    expect(() => coerceParam("ids", [1, "x"], "integer")).toThrow(/^Parameter :ids\[1\] — /);
  });

  it("a malformed declaration names the row it is on", () => {
    expect(() => coerceParam("total", "a", "varchar(50", "postgres")).toThrow(
      /^Parameter :total — Type "varchar\(50" is missing its closing bracket/,
    );
    expect(() => bindParam("total", null, "varchar(50", "postgres")).toThrow(/^Parameter :total — /);
    expect(() => coerceParam("total", "a", "varchar(5,2,1)", "postgres")).toThrow(/^Parameter :total — /);
    expect(() => outParam("total", "varchar(50", "mssql")).toThrow(/^Parameter :total — /);
  });

  it("missing values", () => {
    expect(() => compile("SELECT :id, :total", { id: 1 }, "mssql")).toThrow(ParameterError);
    expect(() => compile("SELECT :id, :total", { id: 1 }, "mssql")).toThrow(/:total/);
  });
});
