import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const {
  OUT_SOURCE,
  outputSupport,
  isOutParam,
  outParam,
  outputsConfigProblem,
  byParamName,
} = require("../../lib/output-params");
const { Out, Bound, plain } = require("../../lib/bound");
const { compile } = require("../../lib/sql/compile");
const { PRODUCT_IDS } = require("../../lib/sql/dialect");
const { ManagedPool } = require("../../lib/pool");
const { ParameterError, QueryError } = require("../../lib/errors");
const mssql = require("../../lib/adapters/mssql");
const oracle = require("../../lib/adapters/oracle");
const { preview } = require("../../lib/editor-preview");

const SUPPORTED = ["mssql", "oracle"];
const UNSUPPORTED = [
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
  "sqlite",
  "firebird",
  "clickhouse",
  "duckdb",
  "spanner",
];

const declared = (p) => (!p.as || p.as === "auto" ? p.as : p.asArgs ? `${p.as}(${p.asArgs})` : p.as);

describe("which databases return output parameters", () => {
  it("decides for every product the dialog offers", () => {
    expect([...SUPPORTED, ...UNSUPPORTED].sort()).toEqual([...PRODUCT_IDS].sort());
  });

  it("supports SQL Server and Oracle", () => {
    for (const product of SUPPORTED) expect(outputSupport(product), product).toEqual({ supported: true });
  });

  it("refuses the rest, each with its reason", () => {
    for (const product of UNSUPPORTED) {
      const support = outputSupport(product);
      expect(support.supported, product).toBe(false);
      expect(support.reason, product).toMatch(/\w/);
    }
    expect(outputSupport("postgres").reason).toMatch(/row of CALL/);
    expect(outputSupport("mysql").reason).toMatch(/session variables/);
  });

  it("refuses an unknown product", () => {
    expect(outputSupport("nope")).toEqual({ supported: false, reason: "Unknown database: nope" });
  });
});

describe("output parameter rows", () => {
  it("are the rows whose source is out", () => {
    expect(OUT_SOURCE).toBe("out");
    expect(isOutParam({ type: "out" })).toBe(true);
    expect(isOutParam({ type: "msg" })).toBe(false);
    expect(isOutParam(undefined)).toBe(false);
  });

  it("carry the declared type, resolved for the product", () => {
    const out = outParam("total", "decimal(10,2)", "mssql");
    expect(out).toBeInstanceOf(Out);
    expect(out).not.toBeInstanceOf(Bound);
    expect(out.type).toBe("decimal");
    expect(out.declared).toMatchObject({ precision: 10, scale: 2 });
    expect(outParam("rc", "integer", "mssql").type).toBe("int");
  });

  it("need a declared type: there is nothing to guess it from", () => {
    expect(() => outParam("total", "auto", "mssql")).toThrow("Parameter :total is an output and needs a declared type");
    expect(() => outParam("total", undefined, "oracle")).toThrow(ParameterError);
  });

  it("refuse a type the database does not have", () => {
    expect(() => outParam("total", "varchar2", "mssql")).toThrow('SQL Server has no type "varchar2"');
  });

  it("read as NULL wherever a plain value is wanted", () => {
    expect(plain(outParam("x", "int", "mssql"))).toBeNull();
  });
});

describe("outputsConfigProblem", () => {
  const out = (extra) => ({ name: "total", type: "out", value: "", as: "int", ...extra });

  it("says nothing when the node has no output row", () => {
    expect(outputsConfigProblem("postgres", [{ name: "id", type: "msg", value: "payload" }], declared)).toBeNull();
    expect(outputsConfigProblem("postgres", undefined, declared)).toBeNull();
  });

  it("says nothing when every output row is fine", () => {
    expect(outputsConfigProblem("mssql", [out()], declared)).toBeNull();
  });

  it("refuses a product without output parameters, with a short status", () => {
    expect(outputsConfigProblem("mysql", [out()], declared)).toEqual({
      message: expect.stringMatching(/^Output parameters are not supported: MySQL puts OUT parameters/),
      status: "output parameters not supported on MySQL",
    });
  });

  it("refuses an output row without a type", () => {
    expect(outputsConfigProblem("oracle", [out({ as: "auto" })], declared)).toEqual({
      message: "Parameter :total is an output and needs a declared type",
      status: ":total needs a type",
    });
  });
});

describe("compile with output placeholders", () => {
  it("binds them like any value and says which bind key each name got", () => {
    const total = outParam("total", "int", "mssql");
    const rc = outParam("rc", "int", "mssql");
    const compiled = compile("EXEC :rc = dbo.load @id = :id, @total = :total OUTPUT", { rc, id: 7, total }, "mssql");
    expect(compiled.text).toBe("EXEC @p1 = dbo.load @id = @p2, @total = @p3 OUTPUT");
    expect(compiled.values).toEqual({ p1: rc, p2: 7, p3: total });
    expect(compiled.outputs).toEqual({ rc: "p1", total: "p3" });
  });

  it("on Oracle as well, a name used twice keeping its one bind", () => {
    const n = outParam("n", "number", "oracle");
    const compiled = compile("BEGIN :n := f(:id); g(:n); END;", { n, id: 1 }, "oracle");
    expect(compiled.text).toBe("BEGIN :p1 := f(:p2); g(:p1); END;");
    expect(compiled.outputs).toEqual({ n: "p1" });
  });

  it("adds nothing to a statement without them", () => {
    expect(compile("SELECT :a", { a: 1 }, "mssql")).not.toHaveProperty("outputs");
  });

  it("refuses an output as a :... list, and on a positional dialect", () => {
    const out = outParam("x", "int", "mssql");
    expect(() => compile("SELECT 1 WHERE a IN (:...x)", { x: out }, "mssql")).toThrow(ParameterError);
    expect(() => compile("CALL p(:x)", { x: out }, "postgres")).toThrow(ParameterError);
  });
});

describe("ManagedPool with output parameters", () => {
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
          return answer(compiled);
        },
        async closePool() {},
        translateError: (err) => err,
      },
    };
  }

  it("turns the driver's bind keys back into the names the flow used", async () => {
    const { adapter } = fakeAdapter(() => ({ rows: [{ x: 1 }], rowCount: 1, output: { p1: 7, p3: 42 } }));
    const pool = new ManagedPool({ dialect: "mssql", adapter });
    try {
      const result = await pool.query("EXEC :rc = dbo.p @a = :a, @t = :t OUTPUT", {
        rc: outParam("rc", "int", "mssql"),
        a: 1,
        t: outParam("t", "int", "mssql"),
      });
      expect(result.output).toEqual({ rc: 7, t: 42 });
      expect(result.rows).toEqual([{ x: 1 }]);
    } finally {
      await pool.close();
    }
  });

  it("an output the driver did not answer is null, never missing", async () => {
    const { adapter } = fakeAdapter(() => ({ rows: [], rowCount: 0, output: {} }));
    const pool = new ManagedPool({ dialect: "oracle", adapter });
    try {
      const result = await pool.query("BEGIN p(:t); END;", { t: outParam("t", "number", "oracle") });
      expect(result.output).toEqual({ t: null });
    } finally {
      await pool.close();
    }
  });

  it("keeps them next to result sets", async () => {
    const { adapter } = fakeAdapter(() => ({ sets: [[{ a: 1 }], []], output: { p1: 3 } }));
    const pool = new ManagedPool({ dialect: "mssql", adapter });
    try {
      const result = await pool.query("EXEC :rc = dbo.p", { rc: outParam("rc", "int", "mssql") }, { resultSets: true });
      expect(result).toMatchObject({ rowCounts: [1, 0], rowCount: 1, output: { rc: 3 } });
    } finally {
      await pool.close();
    }
  });

  it("a statement without outputs gets no output, whatever the adapter says", async () => {
    const { adapter } = fakeAdapter(() => ({ rows: [], rowCount: 0, output: { p1: 1 } }));
    const pool = new ManagedPool({ dialect: "mssql", adapter });
    try {
      expect(await pool.query("SELECT 1", {})).not.toHaveProperty("output");
    } finally {
      await pool.close();
    }
  });

  it("refuses on a product without them before connecting or compiling", async () => {
    for (const dialect of UNSUPPORTED) {
      let created = 0;
      const { adapter, calls } = fakeAdapter(() => ({ rows: [] }));
      adapter.createPool = async () => {
        created++;
        return {};
      };
      const pool = new ManagedPool({ dialect, adapter, lazyConnect: true });
      try {
        const out = new Out("int", { category: "integer" }, { name: "int" });
        const err = await pool.query("CALL p(:x)", { x: out }).catch((e) => e);
        expect(err, dialect).toBeInstanceOf(ParameterError);
        expect(err.message, dialect).toMatch(/^Output parameters are not supported: /);
        expect(calls, dialect).toHaveLength(0);
        expect(created, dialect).toBe(0);
      } finally {
        await pool.close();
      }
    }
  });
});

describe("SQL Server: OUTPUT parameters", () => {
  const sql = require("mssql");

  it("are received as their declared type, sized as declared", () => {
    const type = (spec) => mssql.mssqlOutputType(sql, outParam("x", spec, "mssql"));
    expect(type("int")).toBe(sql.Int);
    expect(type("bit")).toBe(sql.Bit);
    expect(type("nvarchar(20)")).toMatchObject({ type: sql.NVarChar, length: 20 });
    // No length on a variable one: MAX, so nothing the procedure sets is cut.
    expect(type("nvarchar")).toMatchObject({ type: sql.NVarChar, length: sql.MAX });
    expect(type("varbinary(max)")).toMatchObject({ type: sql.VarBinary, length: sql.MAX });
    expect(type("char")).toMatchObject({ type: sql.Char, length: 1 });
    expect(type("decimal(10,2)")).toMatchObject({ type: sql.Decimal, precision: 10, scale: 2 });
    expect(type("numeric")).toMatchObject({ type: sql.Numeric, precision: 18, scale: 0 });
    expect(type("datetime2")).toMatchObject({ type: sql.DateTime2, scale: 7 });
    expect(type("time(3)")).toMatchObject({ type: sql.Time, scale: 3 });
    expect(type("uniqueidentifier")).toBe(sql.UniqueIdentifier);
  });

  it("take the nearest type where SQL Server has no OUTPUT of the declared one", () => {
    const type = (spec) => mssql.mssqlOutputType(sql, outParam("x", spec, "mssql"));
    expect(type("ntext")).toMatchObject({ type: sql.NVarChar, length: sql.MAX });
    expect(type("sysname")).toMatchObject({ type: sql.NVarChar, length: 128 });
    expect(type("rowversion")).toMatchObject({ type: sql.Binary, length: 8 });
  });

  it("say so for a type the driver cannot receive", () => {
    expect(() => mssql.mssqlOutputType(sql, outParam("x", "hierarchyid", "mssql"))).toThrow(QueryError);
  });

  function fakePool(answer) {
    const seen = { inputs: [], outputs: [], text: null };
    const pool = {
      request() {
        return {
          input: (key, ...rest) => seen.inputs.push([key, ...rest]),
          output: (key, type) => seen.outputs.push([key, type]),
          query: async (text) => {
            seen.text = text;
            return answer;
          },
        };
      },
    };
    return { pool, seen };
  }

  it("execute declares them with request.output and reads them like a row's column", async () => {
    const { pool, seen } = fakePool({
      recordset: [],
      recordsets: [],
      rowsAffected: [0],
      output: { p1: 7, p3: "9007199254740993", p4: "42" },
    });
    const compiled = compile(
      "EXEC :rc = dbo.p @id = :id, @big = :big OUTPUT, @small = :small OUTPUT",
      {
        rc: outParam("rc", "int", "mssql"),
        id: 5,
        big: outParam("big", "bigint", "mssql"),
        small: outParam("small", "bigint", "mssql"),
      },
      "mssql",
    );
    const result = await mssql.execute(pool, compiled);
    expect(seen.outputs.map(([key]) => key)).toEqual(["p1", "p3", "p4"]);
    expect(seen.inputs.map(([key]) => key)).toEqual(["p2"]);
    // tedious hands every BIGINT over as text: exact numbers become numbers.
    expect(result.output).toEqual({ p1: 7, p3: "9007199254740993", p4: 42 });
  });

  it("execute without outputs answers as before", async () => {
    const { pool } = fakePool({ recordset: [{ a: 1 }], recordsets: [[{ a: 1 }]], rowsAffected: [1] });
    expect(await mssql.execute(pool, compile("SELECT 1 AS a", {}, "mssql"))).toEqual({
      rows: [{ a: 1 }],
      rowCount: 1,
      columns: [],
    });
  });
});

describe("Oracle: OUT binds", () => {
  const oracledb = require("oracledb");
  const bindOf = (spec) => oracle.outBind(oracledb, outParam("x", spec, "oracle"));

  it("numbers arrive as text and become numbers only when exact", () => {
    const { bind, read } = bindOf("number");
    expect(bind).toEqual({ dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 200 });
    expect(read("42")).toBe(42);
    expect(read("9007199254740993")).toBe("9007199254740993");
    expect(bindOf("binary_double").bind.type).toBe(oracledb.NUMBER);
  });

  it("DATE and TIMESTAMP carry UTC wall-clock fields, as a row's column does", () => {
    const { bind, read } = bindOf("timestamp");
    expect(bind.type).toBe(oracledb.DB_TYPE_TIMESTAMP);
    // oracledb builds the Date from local fields; the fields are the UTC time.
    const local = new Date(2026, 0, 2, 3, 4, 5, 678);
    expect(read(local).toISOString()).toBe("2026-01-02T03:04:05.678Z");
    expect(bindOf("timestamp with time zone").bind.type).toBe(oracledb.DB_TYPE_TIMESTAMP_TZ);
  });

  it("text is sized in bytes from the declared length, never past PL/SQL's ceiling", () => {
    expect(bindOf("varchar2(10)").bind).toEqual({ dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 40 });
    expect(bindOf("varchar2").bind.maxSize).toBe(32767);
    expect(bindOf("raw(16)").bind).toEqual({ dir: oracledb.BIND_OUT, type: oracledb.BUFFER, maxSize: 16 });
  });

  it("execute binds them as OUT and returns outBinds read by type", async () => {
    let seen;
    const connection = {
      execute: async (text, values) => {
        seen = { text, values };
        return { rowsAffected: undefined, outBinds: { p2: "42", p3: null } };
      },
      close: async () => {},
    };
    const pool = { getConnection: async () => connection };
    const compiled = compile(
      "BEGIN p(:id, :total, :label); END;",
      { id: 1, total: outParam("total", "number", "oracle"), label: outParam("label", "varchar2(20)", "oracle") },
      "oracle",
    );
    const result = await oracle.execute(pool, compiled);
    expect(seen.values.p1).toBe(1);
    expect(seen.values.p2).toEqual({ dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 200 });
    expect(seen.values.p3).toEqual({ dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 80 });
    expect(result.output).toEqual({ p2: 42, p3: null });
  });
});

describe("SQL Editor preview", () => {
  const base = {
    product: "mssql",
    msg: { payload: 5 },
    params: [
      { name: "id", type: "msg", value: "payload" },
      { name: "total", type: "out", value: "", as: "int" },
      { name: "rc", type: "out", value: "", as: "int" },
    ],
  };

  it("shows where each output lands and binds it in the statement", () => {
    const p = preview({ ...base, sql: "EXEC :rc = dbo.p @id = :id, @total = :total OUTPUT" });
    expect(p.params[1]).toMatchObject({
      status: "ok",
      value: { kind: "out", text: "written by the statement", as: "int" },
    });
    expect(p.params[2]).toMatchObject({ status: "ok", value: { kind: "out", as: "int" } });
    expect(p.compiled.text).toBe("EXEC @p1 = dbo.p @id = @p2, @total = @p3 OUTPUT");
    expect(p.compiled.values.p3).toEqual({ kind: "out", text: "written by the statement", as: "int" });
  });

  it("points out an argument SQL Server would leave NULL for want of OUTPUT", () => {
    const p = preview({ ...base, sql: "EXEC :rc = dbo.p @id = :id, @total = :total" });
    expect(p.params[1]).toMatchObject({
      status: "error",
      message: "SQL Server leaves it NULL — write OUTPUT after :total",
    });
    // The return code takes no keyword.
    expect(p.params[2].status).toBe("ok");
    expect(preview({ ...base, sql: "EXEC dbo.p @id = :id, @total = :total out" }).params[1].status).toBe("ok");
  });

  it("does not ask Oracle for a keyword it has not got", () => {
    const p = preview({ ...base, product: "oracle", sql: "BEGIN p(:id, :total); :rc := 1; END;" });
    expect(p.params[1].status).toBe("ok");
  });

  it("says why a database has none, and that an output needs a type", () => {
    expect(preview({ ...base, product: "postgres", sql: "CALL p(:id, :total, :rc)" }).params[1]).toMatchObject({
      status: "error",
      message: expect.stringMatching(/row of CALL/),
    });
    const untyped = preview({
      ...base,
      params: [{ name: "t", type: "out", as: "auto" }],
      sql: "EXEC p @t = :t OUTPUT",
    });
    expect(untyped.params[0]).toMatchObject({
      status: "error",
      message: expect.stringMatching(/needs a declared type/),
    });
  });
});

describe("the edit dialog and the SQL Editor offer the output source", () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, "../..", file), "utf8");

  it("the dialog's typedInput has it, reading no value", () => {
    expect(read("nodes/query.html")).toMatch(
      /\{ value: "out", label: tr\("param\.output"\), icon: "fa fa-sign-out", hasValue: false \}/,
    );
  });

  it("the dialog keeps a row's declared type while the column types load", () => {
    // The connection select fires "change" as the dialog opens; an older fill
    // finishing last once turned every declared type back into 'auto'.
    const html = read("nodes/query.html");
    expect(html).toMatch(/if \(as\.data\("fill"\) !== fill\) return;/);
    expect(html).toMatch(
      /fillTypePicker\(as, row\.find\("\.node-input-param-as-args"\), as\.data\("want"\) \|\| as\.val\(\) \|\| "auto"\)/,
    );
  });

  it("the SQL Editor lists it among the sources", () => {
    expect(read("nodes/editor/sql-editor.js")).toMatch(/\{ id: "out", label: "output", value: "none", initial: "" \}/);
  });

  it("the products route tells the editor where they work", () => {
    expect(read("nodes/connection.js")).toMatch(/outputs: outputSupport\(id\)\.supported/);
  });

  it("byParamName fills a missing answer with null", () => {
    expect(byParamName({ a: "p1", b: "p2" }, { p1: 0 })).toEqual({ a: 0, b: null });
    expect(byParamName({ a: "p1" }, undefined)).toEqual({ a: null });
  });
});
