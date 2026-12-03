import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const {
  isOutParam,
  isInOutParam,
  returnsOutput,
  inOutParam,
  outputsConfigProblem,
} = require("../../lib/output-params");
const { Out, InOut, Bound, plain } = require("../../lib/bound");
const { bindParam } = require("../../lib/params");
const { compile } = require("../../lib/sql/compile");
const { ManagedPool } = require("../../lib/pool");
const { ParameterError } = require("../../lib/errors");
const mssql = require("../../lib/adapters/mssql");
const oracle = require("../../lib/adapters/oracle");
const { preview } = require("../../lib/editor-preview");
const M = require("../../nodes/editor/sql-model.js");

const declared = (p) => (!p.as || p.as === "auto" ? p.as : p.asArgs ? `${p.as}(${p.asArgs})` : p.as);

describe("INOUT rows", () => {
  it("are input rows flagged inout: true — the flag means nothing on an output row", () => {
    expect(isInOutParam({ name: "n", type: "msg", value: "payload", inout: true })).toBe(true);
    expect(isInOutParam({ name: "n", type: "jsonata", value: "1", inout: true })).toBe(true);
    // A saved flow without the field, or with anything but true, is a plain input.
    expect(isInOutParam({ name: "n", type: "msg", value: "payload" })).toBe(false);
    expect(isInOutParam({ name: "n", type: "msg", value: "payload", inout: "true" })).toBe(false);
    expect(isInOutParam({ name: "n", type: "out", inout: true })).toBe(false);
    expect(isOutParam({ name: "n", type: "out", inout: true })).toBe(true);
    expect(returnsOutput({ type: "out" })).toBe(true);
    expect(returnsOutput({ type: "num", inout: true })).toBe(true);
    expect(returnsOutput({ type: "num" })).toBe(false);
    expect(isInOutParam(null)).toBe(false);
  });

  it("carry the value bindParam checked, with its declared type, and are outputs", () => {
    const v = inOutParam("n", "41", "int", "mssql");
    expect(v).toBeInstanceOf(InOut);
    expect(v).toBeInstanceOf(Out);
    expect(v).toMatchObject({ value: 41, type: "int" });
    expect(plain(v)).toBe(41);
    // Exactly what an input of that type would have bound.
    const bound = bindParam("n", "2026-01-02T03:04:05.1234567", "datetime2(7)", "mssql");
    expect(bound).toBeInstanceOf(Bound);
    expect(inOutParam("n", "2026-01-02T03:04:05.1234567", "datetime2(7)", "mssql").value).toEqual(bound.value);
  });

  it("are checked against the declared type like any input", () => {
    expect(() => inOutParam("label", "abcd", "varchar(3)", "mssql")).toThrow(ParameterError);
    expect(() => inOutParam("n", "x", "int", "mssql")).toThrow(ParameterError);
  });

  it("need a declared type, one the database has", () => {
    expect(() => inOutParam("n", 1, undefined, "mssql")).toThrow(
      "Parameter :n is returned as output and needs a declared type",
    );
    expect(() => inOutParam("n", 1, "auto", "oracle")).toThrow(/needs a declared type/);
    // The generic checks are not a type the driver can receive.
    expect(() => inOutParam("n", 1, "string", "mssql")).toThrow(/has no type "string"/);
    expect(() => inOutParam("n", 1, "nosuch", "oracle")).toThrow(/has no type "nosuch"/);
  });

  it("missing stays missing (refused as 'Missing value' later), NULL goes in as NULL", () => {
    expect(inOutParam("n", undefined, "int", "mssql")).toBeUndefined();
    const v = inOutParam("n", null, "int", "mssql");
    expect(v).toBeInstanceOf(InOut);
    expect(v.value).toBeNull();
  });

  it("cannot be a list", () => {
    expect(() => inOutParam("ids", [1, 2], "int", "mssql")).toThrow(
      "Parameter :ids is returned as output, which a list cannot be",
    );
  });
});

describe("outputsConfigProblem with INOUT rows", () => {
  const row = (extra) => ({ name: "n", type: "msg", value: "payload", inout: true, as: "int", ...extra });

  it("refuses them where output parameters are refused", () => {
    expect(outputsConfigProblem("postgres", [row({ as: "integer" })], declared)).toMatchObject({
      status: "output parameters not supported on PostgreSQL",
      message: expect.stringMatching(/^Output parameters are not supported: .*bind the value as a plain input/),
    });
    expect(outputsConfigProblem("mysql", [row()], declared).status).toMatch(/not supported on MySQL/);
  });

  it("needs a type, said in INOUT's own words", () => {
    expect(outputsConfigProblem("mssql", [row({ as: "auto" })], declared)).toEqual({
      message: "Parameter :n is returned as output and needs a declared type",
      status: ":n needs a type",
    });
    expect(outputsConfigProblem("mssql", [row()], declared)).toBeNull();
    expect(outputsConfigProblem("oracle", [row({ as: "number" })], declared)).toBeNull();
  });

  it("leaves plain inputs alone, on every database", () => {
    const plainRow = { name: "n", type: "msg", value: "payload", as: "auto" };
    expect(outputsConfigProblem("postgres", [plainRow], declared)).toBeNull();
    expect(outputsConfigProblem("mssql", [{ ...plainRow, inout: false }], declared)).toBeNull();
  });
});

describe("compile and the pool with INOUT", () => {
  it("records the bind key like an output, the value bound — never in the text", () => {
    const compiled = compile(
      "EXEC dbo.p @n = :n OUTPUT, @n2 = :n",
      { n: inOutParam("n", "'; DROP TABLE t; --", "nvarchar(40)", "mssql") },
      "mssql",
    );
    expect(compiled.text).toBe("EXEC dbo.p @n = @p1 OUTPUT, @n2 = @p1");
    expect(compiled.outputs).toEqual({ n: "p1" });
    expect(compiled.values.p1).toBeInstanceOf(InOut);
    expect(compiled.values.p1.value).toBe("'; DROP TABLE t; --");
  });

  it("refuses a positional dialect and a :... list", () => {
    const v = inOutParam("n", 1, "int", "mssql");
    expect(() => compile("SELECT :n", { n: v }, "postgres")).toThrow(ParameterError);
    expect(() => compile("SELECT 1 WHERE x IN (:...n)", { n: v }, "mssql")).toThrow(ParameterError);
  });

  it("the pool refuses them on a database without output parameters, before connecting", async () => {
    let executed = 0;
    const adapter = {
      async createPool() {
        return {};
      },
      async execute() {
        executed++;
        return { rows: [], rowCount: 0 };
      },
      async closePool() {},
      translateError: (err) => err,
    };
    const pool = new ManagedPool({ dialect: "postgres", adapter });
    try {
      const v = inOutParam("n", 1, "int", "mssql");
      const err = await pool.query("CALL p(:n)", { n: v }).then(
        () => null,
        (e) => e,
      );
      expect(err).toBeInstanceOf(ParameterError);
      expect(err.message).toMatch(/^Output parameters are not supported: /);
      expect(executed).toBe(0);
    } finally {
      await pool.close();
    }
  });

  it("the pool hands the value read back under the placeholder's name", async () => {
    const adapter = {
      async createPool() {
        return {};
      },
      async execute(p, compiled) {
        return { rows: [], rowCount: 0, output: { [compiled.outputs.n]: 42 } };
      },
      async closePool() {},
      translateError: (err) => err,
    };
    const pool = new ManagedPool({ dialect: "mssql", adapter });
    try {
      const result = await pool.query("EXEC dbo.p @n = :n OUTPUT", { n: inOutParam("n", 41, "int", "mssql") });
      expect(result.output).toEqual({ n: 42 });
    } finally {
      await pool.close();
    }
  });
});

describe("SQL Server: INOUT values", () => {
  const sql = require("mssql");
  const value = (v, type) => mssql.mssqlInOutValue(inOutParam("x", v, type, "mssql"), "x");

  it("a datetime2 keeps its seven digits: the milliseconds in the Date, the rest in nanosecondDelta", () => {
    const d = value("2026-01-02T03:04:05.1234567", "datetime2(7)");
    expect(d).toBeInstanceOf(Date);
    expect(d.toISOString()).toBe("2026-01-02T03:04:05.123Z");
    expect(d.nanosecondDelta).toBeCloseTo(0.0004567, 10);
    expect(value(new Date("2026-01-02T03:04:05.678Z"), "datetime2").nanosecondDelta).toBeUndefined();
  });

  it("naive text is UTC, as every input is", () => {
    expect(value("2026-11-28 10:20", "datetime2").toISOString()).toBe("2026-11-28T10:20:00.000Z");
    expect(value("2026-02-28", "date").toISOString()).toBe("2026-02-28T00:00:00.000Z");
  });

  it("a datetimeoffset keeps the offset it was written with — not the process's zone", () => {
    const d = value("2026-01-02T03:04:05.5+02:00", "datetimeoffset");
    expect(d.toISOString()).toBe("2026-01-02T01:04:05.500Z");
    expect(d.getTimezoneOffset()).toBe(-120);
    expect(value("2026-01-02T03:04:05-05:30", "datetimeoffset").getTimezoneOffset()).toBe(330);
    // A Date names an instant only: it goes as UTC, like the input path's `…Z`.
    expect(value(new Date("2026-01-02T03:04:05Z"), "datetimeoffset").getTimezoneOffset()).toBe(0);
  });

  it("a time of day is that time on 1970-01-01, digits past the millisecond kept", () => {
    const t = value("10:20:30.1234567", "time(7)");
    expect(t.toISOString()).toBe("1970-01-01T10:20:30.123Z");
    expect(t.nanosecondDelta).toBeCloseTo(0.0004567, 10);
    expect(value("10:20", "time").toISOString()).toBe("1970-01-01T10:20:00.000Z");
  });

  it("json goes as its text; bytes, bits and text as they are", () => {
    expect(value({ a: [1, 2] }, "json")).toBe('{"a":[1,2]}');
    expect(value(Buffer.from([1, 2]), "varbinary(8)")).toEqual(Buffer.from([1, 2]));
    expect(value(true, "bit")).toBe(true);
    expect(value("zażółć", "nvarchar(20)")).toBe("zażółć");
    expect(value(null, "int")).toBeNull();
  });

  it("a decimal goes through tedious's double, so past fifteen digits it is refused, not rounded", () => {
    expect(value("1234567890123.45", "decimal(15,2)")).toBe("1234567890123.45");
    expect(value("0.000000000000012345", "decimal(20,18)")).toBe("0.000000000000012345");
    expect(() => value("1234567890123456.78", "decimal(20,2)")).toThrow(ParameterError);
    expect(() => value("1234567890123456.78", "decimal(20,2)")).toThrow(/^Parameter :x — /);
    expect(() => value("922337203685477.5807", "money")).toThrow(/double/);
  });

  it("a bigint past 2^53 stays exact", () => {
    const v = value("9223372036854775807", "bigint");
    expect(String(v)).toBe("9223372036854775807");
    expect(typeof v === "bigint" || typeof v === "string").toBe(true);
  });

  it("execute declares them with request.output, value included, and reads them back", async () => {
    const seen = { inputs: [], outputs: [] };
    const pool = {
      request() {
        return {
          input: (key, ...rest) => seen.inputs.push([key, ...rest]),
          output: (key, ...rest) => seen.outputs.push([key, ...rest]),
          query: async () => ({
            recordset: [],
            recordsets: [],
            rowsAffected: [0],
            output: { p1: 42, p2: "9007199254740994" },
          }),
        };
      },
    };
    const compiled = compile(
      "EXEC dbo.p @n = :n OUTPUT, @big = :big OUTPUT, @id = :id",
      { n: inOutParam("n", 41, "int", "mssql"), big: inOutParam("big", "9007199254740993", "bigint", "mssql"), id: 1 },
      "mssql",
    );
    const result = await mssql.execute(pool, compiled);
    expect(seen.outputs).toHaveLength(2);
    expect(seen.outputs[0]).toEqual(["p1", sql.Int, 41]);
    expect(seen.outputs[1][1]).toBe(sql.BigInt);
    expect(String(seen.outputs[1][2])).toBe("9007199254740993");
    expect(seen.inputs.map(([k]) => k)).toEqual(["p3"]);
    expect(result.output).toEqual({ p1: 42, p2: "9007199254740994" });
  });

  it("execute names the placeholder when a value cannot go", async () => {
    const pool = { request: () => ({ input() {}, output() {}, query: async () => ({}) }) };
    const compiled = compile(
      "EXEC dbo.p @d = :amount OUTPUT",
      { amount: inOutParam("amount", "12345678901234567.8", "decimal(20,1)", "mssql") },
      "mssql",
    );
    await expect(mssql.execute(pool, compiled)).rejects.toThrow(/^Parameter :amount — /);
  });
});

describe("Oracle: IN OUT binds", () => {
  const oracledb = require("oracledb");
  const bindOf = (v, type) => oracle.inOutBind(oracledb, inOutParam("x", v, type, "oracle"), "x");

  it("numbers go as exact text both ways", () => {
    const { bind, read } = bindOf("9007199254740993", "number");
    expect(bind).toEqual({ dir: oracledb.BIND_INOUT, type: oracledb.STRING, maxSize: 200, val: "9007199254740993" });
    expect(read("9007199254740994")).toBe("9007199254740994");
    expect(read("42")).toBe(42);
    expect(bindOf(41, "integer").bind.val).toBe("41");
    expect(bindOf(1.5, "binary_double").bind).toEqual({ dir: oracledb.BIND_INOUT, type: oracledb.NUMBER, val: 1.5 });
  });

  it("points in time go as NLS text, every digit and the offset kept, and come back as the instant", () => {
    const ts = bindOf("2026-01-02T03:04:05.123456789", "timestamp(9)");
    expect(ts.bind).toEqual({
      dir: oracledb.BIND_INOUT,
      type: oracledb.STRING,
      maxSize: 64,
      val: "2026-01-02T03:04:05.123456789",
    });
    expect(ts.read(" 2026-01-03T03:04:05.123456789").toISOString()).toBe("2026-01-03T03:04:05.123Z");
    const tz = bindOf("2026-01-02T03:04:05.5+02:00", "timestamp with time zone");
    expect(tz.bind.val).toBe("2026-01-02T03:04:05.5+02:00");
    expect(tz.read("2026-01-02T04:04:05.500000000+02:00").toISOString()).toBe("2026-01-02T02:04:05.500Z");
    const d = bindOf("2026-02-28", "date");
    expect(d.bind.val).toBe("2026-02-28T00:00:00");
    // Oracle's -4001 is 4001 BC, astronomical -4000.
    expect(d.read("-4001-06-16T00:00:00").toISOString()).toBe("-004000-06-16T00:00:00.000Z");
    expect(bindOf(null, "date").bind.val).toBeNull();
  });

  it("text and RAW are sized for the value, and PL/SQL's 32767 bytes is the ceiling", () => {
    expect(bindOf("zażółć", "varchar2(20)").bind).toEqual({
      dir: oracledb.BIND_INOUT,
      type: oracledb.STRING,
      maxSize: 80,
      val: "zażółć",
    });
    expect(bindOf(Buffer.from("dead", "hex"), "raw(8)").bind).toMatchObject({ type: oracledb.BUFFER, maxSize: 8 });
    expect(() => bindOf("x".repeat(32768), "clob")).toThrow(ParameterError);
    expect(() => bindOf("x".repeat(32768), "clob")).toThrow(
      "Parameter :x — Oracle returns at most 32767 bytes through an IN OUT parameter, got 32768",
    );
    expect(bindOf("x".repeat(32767), "clob").bind.maxSize).toBe(32767);
  });

  it("booleans and json keep their driver types; a json object is a value, never a bind definition", () => {
    expect(bindOf(true, "boolean").bind).toEqual({
      dir: oracledb.BIND_INOUT,
      type: oracledb.DB_TYPE_BOOLEAN,
      val: true,
    });
    const payload = { dir: oracledb.BIND_OUT, val: "sneaky" };
    expect(bindOf(payload, "json").bind).toEqual({
      dir: oracledb.BIND_INOUT,
      type: oracledb.DB_TYPE_JSON,
      val: payload,
    });
  });

  it("execute binds them IN OUT and reads outBinds by type", async () => {
    let seen;
    const connection = {
      execute: async (text, values) => {
        seen = { text, values };
        return { outBinds: { p1: "42", p2: "zażółć!" } };
      },
      close: async () => {},
    };
    const compiled = compile(
      "BEGIN p(:n, :label); END;",
      { n: inOutParam("n", 41, "number", "oracle"), label: inOutParam("label", "zażółć", "varchar2(20)", "oracle") },
      "oracle",
    );
    const result = await oracle.execute({ getConnection: async () => connection }, compiled);
    expect(seen.values.p1).toMatchObject({ dir: oracledb.BIND_INOUT, val: "41" });
    expect(seen.values.p2).toMatchObject({ dir: oracledb.BIND_INOUT, val: "zażółć" });
    expect(result.output).toEqual({ p1: 42, p2: "zażółć!" });
  });

  it("execute refuses an oversized value before taking a connection", async () => {
    let taken = 0;
    const compiled = compile(
      "BEGIN p(:big); END;",
      { big: inOutParam("big", "x".repeat(40000), "clob", "oracle") },
      "oracle",
    );
    await expect(
      oracle.execute(
        {
          getConnection: async () => {
            taken++;
            return {};
          },
        },
        compiled,
      ),
    ).rejects.toThrow(/^Parameter :big — Oracle returns at most 32767 bytes/);
    expect(taken).toBe(0);
  });
});

describe("SQL Editor preview of INOUT rows", () => {
  const base = {
    product: "mssql",
    msg: { payload: { n: 41 } },
    params: [{ name: "n", type: "msg", value: "payload.n", inout: true, as: "int" }],
  };

  it("shows the value it sends and that it comes back", () => {
    const p = preview({ ...base, sql: "EXEC dbo.p @n = :n OUTPUT" });
    expect(p.params[0]).toMatchObject({ status: "ok", value: { kind: "number", text: "41", as: "int", inout: true } });
    expect(p.compiled.text).toBe("EXEC dbo.p @n = @p1 OUTPUT");
    expect(p.compiled.values.p1).toMatchObject({ text: "41", inout: true });
  });

  it("points out an INOUT argument SQL Server would never write back", () => {
    expect(preview({ ...base, sql: "EXEC dbo.p @n = :n" }).params[0]).toMatchObject({
      status: "error",
      message: "SQL Server never writes it back — write OUTPUT after :n",
    });
  });

  it("checks the value like an input, and the type like an output", () => {
    const bad = preview({ ...base, msg: { payload: { n: "x" } }, sql: "EXEC dbo.p @n = :n OUTPUT" });
    expect(bad.params[0].status).toBe("error");
    const untyped = preview({ ...base, params: [{ ...base.params[0], as: "auto" }], sql: "EXEC dbo.p @n = :n OUTPUT" });
    expect(untyped.params[0]).toMatchObject({
      status: "error",
      message: expect.stringMatching(/needs a declared type/),
    });
  });

  it("a runtime source still has its type and its database checked now", () => {
    const flowRow = { name: "n", type: "flow", value: "counter", inout: true, as: "int" };
    expect(preview({ ...base, params: [flowRow], sql: "EXEC dbo.p @n = :n OUTPUT" }).params[0].status).toBe("runtime");
    expect(
      preview({ ...base, params: [{ ...flowRow, as: "auto" }], sql: "EXEC dbo.p @n = :n OUTPUT" }).params[0].status,
    ).toBe("error");
    expect(
      preview({ ...base, product: "postgres", params: [{ ...flowRow, as: "integer" }], sql: "CALL p(:n)" }).params[0],
    ).toMatchObject({ status: "error", message: expect.stringMatching(/row of CALL/) });
  });

  it("a missing value is missing, as for any input", () => {
    const p = preview({ ...base, msg: { payload: {} }, sql: "EXEC dbo.p @n = :n OUTPUT" });
    expect(p.params[0].status).toBe("missing");
  });
});

describe("where INOUT is offered and saved", () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, "../..", file), "utf8");

  it("the SQL Editor keeps the flag only when it is set, never on an output row", () => {
    expect(M.normalizeParams([{ name: "n", type: "msg", value: "p", inout: true }])[0].inout).toBe(true);
    expect("inout" in M.normalizeParams([{ name: "n", type: "msg", value: "p" }])[0]).toBe(false);
    expect("inout" in M.normalizeParams([{ name: "n", type: "msg", value: "p", inout: false }])[0]).toBe(false);
    expect("inout" in M.normalizeParams([{ name: "n", type: "out", inout: true }])[0]).toBe(false);
    expect(
      M.sameParams([{ name: "n", type: "msg", value: "p" }], [{ name: "n", type: "msg", value: "p", inout: true }]),
    ).toBe(false);
  });

  it("the dialog has the checkbox and saves inout: true only when ticked", () => {
    const html = read("nodes/query.html");
    expect(html).toMatch(/class: "node-input-param-inout"/);
    expect(html).toMatch(
      /if \(param\.type !== "out" && row\.find\("\.node-input-param-inout"\)\.prop\("checked"\)\) param\.inout = true;/,
    );
  });

  it("the SQL Editor has the toggle beside the source", () => {
    expect(read("nodes/editor/sql-editor.js")).toMatch(/function renderInoutToggle\(entry, p, wrap\)/);
  });
});
