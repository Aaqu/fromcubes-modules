import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { parseSql } = require("../../lib/sql/parse.js");
const { SqlSyntaxError } = require("../../lib/errors.js");
const { PRODUCT_IDS } = require("../../lib/sql/dialect.js");

const names = (sql, dialect = "postgres") => [...parseSql(sql, dialect).names];

describe("parseSql", () => {
  it("finds named placeholders", () => {
    expect(names("SELECT * FROM t WHERE a = :a AND b = :b")).toEqual(["a", "b"]);
  });

  it("lists a repeated placeholder once", () => {
    expect(names("SELECT :x, :x, :y")).toEqual(["x", "y"]);
  });

  it("marks spread placeholders", () => {
    const parsed = parseSql("SELECT * FROM t WHERE id IN (:...ids)", "postgres");
    expect(parsed.names).toEqual(["ids"]);
    expect(parsed.spreadNames.has("ids")).toBe(true);
  });

  it.each(PRODUCT_IDS)("ignores placeholders inside string literals (%s)", (dialect) => {
    expect(names("SELECT ':notaparam' AS s, :real", dialect)).toEqual(["real"]);
  });

  it.each(PRODUCT_IDS)("ignores placeholders inside line comments (%s)", (dialect) => {
    expect(names("SELECT 1 -- :nope\n, :yes", dialect)).toEqual(["yes"]);
  });

  it.each(PRODUCT_IDS)("ignores placeholders inside block comments (%s)", (dialect) => {
    expect(names("SELECT /* :nope */ :yes", dialect)).toEqual(["yes"]);
  });

  it("handles doubled quotes inside literals", () => {
    expect(names("SELECT 'it''s :nope' , :yes")).toEqual(["yes"]);
  });

  it("treats T-SQL's :: (static methods, ON SCHEMA::) as text, not a placeholder", () => {
    expect(names("INSERT INTO g VALUES (geography::STGeomFromText(:wkt, 4326))", "mssql")).toEqual(["wkt"]);
    expect(names("GRANT SELECT ON SCHEMA::dbo TO :who", "mssql")).toEqual(["who"]);
  });

  it("treats :: as a Postgres cast, not a placeholder", () => {
    expect(names("SELECT created::text FROM t WHERE id = :id")).toEqual(["id"]);
  });

  it("ignores placeholders inside quoted identifiers", () => {
    expect(names('SELECT "weird:col" FROM t WHERE id = :id')).toEqual(["id"]);
  });

  it("treats [brackets] as identifiers on MSSQL only", () => {
    expect(names("SELECT [a:b] FROM t WHERE x = :x", "mssql")).toEqual(["x"]);
    // On Postgres the same text is array subscripting, so :b is a real parameter.
    expect(names("SELECT a[:b] FROM t", "postgres")).toEqual(["b"]);
  });

  it("ignores placeholders inside backtick identifiers on MySQL", () => {
    expect(names("SELECT `a:b` FROM t WHERE x = :x", "mysql")).toEqual(["x"]);
  });

  it("ignores placeholders inside dollar-quoted strings on Postgres", () => {
    expect(names("SELECT $tag$ :nope $tag$, :yes")).toEqual(["yes"]);
  });

  it("does not mistake $1 for a dollar-quote opener", () => {
    expect(names("SELECT $1, :yes")).toEqual(["yes"]);
  });

  it("handles MySQL backslash escapes inside literals", () => {
    expect(names("SELECT 'a\\':nope' , :yes", "mysql")).toEqual(["yes"]);
  });

  it("leaves a bare colon alone", () => {
    expect(names("SELECT :1 FROM t")).toEqual([]);
  });

  it.each(["mysql", "oracle", "sqlite", "firebird"])(
    "closes a block comment at its first */ where comments do not nest (%s)",
    (dialect) => {
      // `/* a /* b */` is one whole comment there; it used to be read as unterminated.
      expect(names("SELECT /* a /* b */ :x", dialect)).toEqual(["x"]);
    },
  );

  it.each(["postgres", "mssql", "clickhouse"])("nests block comments where the server does (%s)", (dialect) => {
    expect(names("SELECT /* a /* :hidden */ still comment */ :x", dialect)).toEqual(["x"]);
  });

  it("rejects unterminated literals and comments", () => {
    expect(() => parseSql("SELECT 'oops", "postgres")).toThrow(SqlSyntaxError);
    expect(() => parseSql("SELECT /* oops", "postgres")).toThrow(SqlSyntaxError);
    expect(() => parseSql('SELECT "oops', "postgres")).toThrow(SqlSyntaxError);
  });

  it("rejects non-string SQL", () => {
    expect(() => parseSql({ evil: true }, "postgres")).toThrow(SqlSyntaxError);
  });

  it("round-trips the original text when there are no placeholders", () => {
    const sql = "SELECT 'a''b' /* c */ -- d\n, \"e\" FROM t";
    const parsed = parseSql(sql, "postgres");
    const rebuilt = parsed.tokens.map((t) => (t.kind === "text" ? t.text : "")).join("");
    expect(rebuilt).toBe(sql);
  });
});
