import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { preview, placeholdersOf, getPath } = require("../../../lib/editor-preview.js");
const { parseSql } = require("../../../lib/sql/parse.js");

/**
 * The SQL Editor's answers come from the functions a deployed node runs, so
 * these tests mostly pin the glue: offsets, sources, and that the statement it
 * shows is the one the database would get.
 */
describe("SQL Editor preview", () => {
  it("places each placeholder by character offset, spreads included", () => {
    const sql = "SELECT * FROM t WHERE a = :id AND b IN (:...tags) -- :not_me";
    const at = placeholdersOf(parseSql(sql, "postgres"));
    expect(at.map((p) => sql.slice(p.start, p.end))).toEqual([":id", ":...tags"]);
    expect(at[1].spread).toBe(true);
  });

  it("reads dotted and bracketed msg paths", () => {
    const msg = { payload: { rows: [{ "sensor-id": 7 }], a: { b: 1 } } };
    expect(getPath(msg, "payload.a.b")).toBe(1);
    expect(getPath(msg, 'payload.rows[0]["sensor-id"]')).toBe(7);
    expect(getPath(msg, "payload.nope.deeper")).toBeUndefined();
  });

  it("resolves parameters against the sample and compiles the statement", () => {
    const out = preview({
      product: "postgres",
      sql: "INSERT INTO t (id, note) VALUES (:id, :note)",
      params: [
        { name: "id", type: "msg", value: "payload.id", as: "integer" },
        { name: "note", type: "str", value: "hello", as: "varchar", asArgs: "10" },
      ],
      msg: { payload: { id: 42 } },
    });
    expect(out.names).toEqual(["id", "note"]);
    expect(out.params.map((p) => p.status)).toEqual(["ok", "ok"]);
    expect(out.params[1].value).toMatchObject({ kind: "string", text: "hello", as: "varchar" });
    expect(out.compiled.text).toBe("INSERT INTO t (id, note) VALUES ($1, $2)");
    expect(out.compiled.values.map((v) => v.text)).toEqual(["42", "hello"]);
    expect(out.missing).toEqual([]);
  });

  it("reports a declared type the value breaks, as the node would", () => {
    const out = preview({
      product: "postgres",
      sql: "SELECT :note",
      params: [{ name: "note", type: "str", value: "far too long", as: "varchar", asArgs: "3" }],
    });
    expect(out.params[0].status).toBe("error");
    expect(out.params[0].message).toMatch(/note/);
  });

  it("names placeholders without a parameter, and parameters the SQL does not use", () => {
    const out = preview({
      product: "mysql",
      sql: "SELECT :a, :b",
      params: [
        { name: "a", type: "num", value: "1" },
        { name: "zzz", type: "str", value: "x" },
      ],
    });
    expect(out.missing).toEqual(["b"]);
    expect(out.unused).toEqual(["zzz"]);
    // Missing names compile as NULL: the statement is still shown.
    expect(out.compiled.text).toBe("SELECT ?, ?");
  });

  it("flags a msg field the sample does not have, without failing the rest", () => {
    const out = preview({
      product: "sqlite",
      sql: "SELECT :x",
      params: [{ name: "x", type: "msg", value: "payload.x" }],
      msg: { payload: {} },
    });
    expect(out.params[0].status).toBe("missing");
    expect(out.compiled.error).toBeUndefined();
  });

  it("never evaluates env, context or JSONata — they are read when the flow runs", () => {
    process.env.FCDB_PREVIEW_SECRET = "do-not-leak";
    try {
      const out = preview({
        product: "postgres",
        sql: "SELECT :s, :f, :j",
        params: [
          { name: "s", type: "env", value: "FCDB_PREVIEW_SECRET" },
          { name: "f", type: "flow", value: "x" },
          { name: "j", type: "jsonata", value: "1+1" },
        ],
      });
      expect(out.params.map((p) => p.status)).toEqual(["runtime", "runtime", "runtime"]);
      expect(JSON.stringify(out)).not.toContain("do-not-leak");
    } finally {
      delete process.env.FCDB_PREVIEW_SECRET;
    }
  });

  it("expands a list placeholder from an array, and refuses a non-array", () => {
    const ok = preview({
      product: "postgres",
      sql: "SELECT * FROM t WHERE id IN (:...ids)",
      params: [{ name: "ids", type: "json", value: "[1,2,3]" }],
    });
    expect(ok.compiled.text).toBe("SELECT * FROM t WHERE id IN ($1, $2, $3)");
    const bad = preview({
      product: "postgres",
      sql: "SELECT * FROM t WHERE id IN (:...ids)",
      params: [{ name: "ids", type: "num", value: "1" }],
    });
    expect(bad.params[0].status).toBe("error");
  });

  it("answers unknown products and broken SQL with an error, not a throw", () => {
    expect(preview({ product: "nosuch", sql: "SELECT 1" }).error.kind).toBe("product");
    expect(preview({ product: "postgres", sql: "SELECT ':open" }).error.kind).toBe("sql");
  });

  it("compiles the dialect each product speaks", () => {
    const base = { sql: "SELECT :a", params: [{ name: "a", type: "num", value: "1" }] };
    expect(preview({ ...base, product: "mssql" }).compiled.text).toBe("SELECT @p1");
    expect(preview({ ...base, product: "oracle" }).compiled.text).toBe("SELECT :p1");
    expect(preview({ ...base, product: "clickhouse" }).compiled.text).toBe("SELECT {p1:Nullable(String)}");
  });
});
