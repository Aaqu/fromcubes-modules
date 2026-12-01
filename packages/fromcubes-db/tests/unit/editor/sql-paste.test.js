import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const P = require("../../../nodes/editor/sql-paste.js");
const { parseSql } = require("../../../lib/sql/parse.js");
const { PRODUCTS, PRODUCT_IDS, engineFor, lexisFor } = require("../../../lib/sql/dialect.js");

/** Convert `pasted` as if pasted between `before` and `after`, on `product`. */
function paste(product, pasted, { before = "", after = "", params = [] } = {}) {
  const sql = before + pasted + after;
  return P.convertPasted(
    sql,
    { start: before.length, end: before.length + pasted.length },
    { engine: engineFor(product), lexis: lexisFor(product), params },
  );
}
const all = (product, sql, params) => paste(product, sql, { params });
const text = (product, sql, params) => all(product, sql, params).text;

describe("pasted placeholders → :name", () => {
  describe("SQL Server @name", () => {
    it("converts undeclared @names and asks for a row each", () => {
      const r = all("mssql", "SELECT * FROM t WHERE id = @id AND name = @Name");
      expect(r.text).toBe("SELECT * FROM t WHERE id = :id AND name = :Name");
      expect(r.conversions).toEqual([
        { from: "@id", to: ":id" },
        { from: "@Name", to: ":Name" },
      ]);
      expect(r.newParams).toEqual(["id", "Name"]);
    });

    it("treats @ID and @id as one variable, as T-SQL does", () => {
      const r = all("mssql", "WHERE a = @id OR b = @ID");
      expect(r.text).toBe("WHERE a = :id OR b = :id");
      expect(r.conversions).toHaveLength(1);
    });

    it("keeps system variables", () => {
      expect(text("mssql", "SELECT @@ROWCOUNT, @@IDENTITY, @x")).toBe("SELECT @@ROWCOUNT, @@IDENTITY, :x");
    });

    it("keeps DECLAREd locals in a pasted batch, wherever the DECLARE is", () => {
      const sql = [
        "DECLARE @total INT = 0, @since DATE = (SELECT MIN(d) FROM t), @rows TABLE (id INT);",
        "SELECT @total = COUNT(*) FROM t WHERE created >= @since AND owner = @owner;",
        "INSERT INTO @rows SELECT id FROM t WHERE flag = @flag",
        "SELECT @total, @late",
        "DECLARE @late INT",
      ].join("\n");
      const r = all("mssql", sql);
      expect(r.newParams).toEqual(["owner", "flag"]);
      expect(r.text).toContain("@total = COUNT(*)");
      expect(r.text).toContain("INSERT INTO @rows");
      expect(r.text).toContain("SELECT @total, @late");
      expect(r.text).toContain("owner = :owner");
    });

    it("ends a DECLARE list at the next statement, with or without a semicolon", () => {
      const r = all("mssql", "DECLARE @a INT = 1 SELECT @a, @b, x FROM t WHERE y IN (1, @c)");
      expect(r.text).toBe("DECLARE @a INT = 1 SELECT @a, :b, x FROM t WHERE y IN (1, :c)");
    });

    it("keeps a cursor declaration's statement and its FETCH INTO locals", () => {
      const sql = "DECLARE c CURSOR FOR SELECT id FROM t WHERE k = @k; DECLARE @id INT; FETCH NEXT FROM c INTO @id";
      expect(text("mssql", sql)).toBe(
        "DECLARE c CURSOR FOR SELECT id FROM t WHERE k = :k; DECLARE @id INT; FETCH NEXT FROM c INTO @id",
      );
    });

    it("keeps a procedure's own parameters", () => {
      const sql =
        "CREATE OR ALTER PROCEDURE dbo.p @from DATE, @to DATE = NULL OUTPUT AS SELECT * FROM t WHERE d BETWEEN @from AND @to";
      expect(all("mssql", sql).edits).toEqual([]);
      const fn = "CREATE FUNCTION f(@x INT) RETURNS INT AS BEGIN RETURN @x + @y END";
      expect(text("mssql", fn)).toBe("CREATE FUNCTION f(@x INT) RETURNS INT AS BEGIN RETURN @x + :y END");
    });

    it("keeps EXEC's named arguments and converts their values", () => {
      expect(text("mssql", "EXEC dbo.report @From = @from, @To = @to, @Total = @total OUTPUT")).toBe(
        "EXEC dbo.report @From = :from, @To = :to, @Total = :total OUTPUT",
      );
      // Outside EXEC `@a = x` is a comparison: @a is a value.
      expect(text("mssql", "SELECT * FROM t WHERE @a = x")).toBe("SELECT * FROM t WHERE :a = x");
    });

    it("leaves strings, N-strings, [brackets], quoted names and comments alone", () => {
      const sql = "SELECT [@a], \"@b\", N'@c', '@d''@e' -- @f\n/* @g /* @h */ @i */ FROM t WHERE x = @x";
      expect(text("mssql", sql)).toBe(
        "SELECT [@a], \"@b\", N'@c', '@d''@e' -- @f\n/* @g /* @h */ @i */ FROM t WHERE x = :x",
      );
    });

    it("keeps names our placeholders cannot spell, and money literals", () => {
      expect(text("mssql", "WHERE a = @a#b AND b = @é AND c = $1")).toBe("WHERE a = @a#b AND b = @é AND c = $1");
    });

    it("does not read `::` static calls or :name of ours", () => {
      expect(text("mssql", "SELECT geography::Point(@lat, @lon, 4326), :keep")).toBe(
        "SELECT geography::Point(:lat, :lon, 4326), :keep",
      );
    });

    it("converts ODBC ? too", () => {
      expect(text("mssql", "WHERE a = ? AND b = ?")).toBe("WHERE a = :p1 AND b = :p2");
    });
  });

  describe("PostgreSQL $1", () => {
    it("names numbered placeholders, one name per number", () => {
      const r = all("postgres", "SELECT * FROM t WHERE a = $1 AND b = $2 OR c = $1");
      expect(r.text).toBe("SELECT * FROM t WHERE a = :p1 AND b = :p2 OR c = :p1");
      expect(r.conversions).toEqual([
        { from: "$1", to: ":p1" },
        { from: "$2", to: ":p2" },
      ]);
    });

    it("keeps casts, dollar-quoted bodies, operators and identifiers", () => {
      const sql =
        "SELECT $1::int, data ? 'k', a @> b, my$col, $fn$ SELECT $1 $fn$, $$ $2 $$, E'$3', \"$4\" FROM t WHERE x = $5";
      expect(text("postgres", sql)).toBe(
        "SELECT :p1::int, data ? 'k', a @> b, my$col, $fn$ SELECT $1 $fn$, $$ $2 $$, E'$3', \"$4\" FROM t WHERE x = :p5",
      );
    });

    it("leaves @ and ? alone — operators here", () => {
      expect(all("postgres", "SELECT @x, j ?| array['a'], j ? 'b'").edits).toEqual([]);
    });

    it("applies to the products on the postgres engine", () => {
      expect(text("cockroachdb", "WHERE a = $1")).toBe("WHERE a = :p1");
      expect(text("yugabytedb", "WHERE a = $1")).toBe("WHERE a = :p1");
    });
  });

  describe("MySQL ?", () => {
    it("names each ? by its position", () => {
      const r = all("mysql", "INSERT INTO t (a, b, c) VALUES (?, ?, ?)");
      expect(r.text).toBe("INSERT INTO t (a, b, c) VALUES (:p1, :p2, :p3)");
      expect(r.newParams).toEqual(["p1", "p2", "p3"]);
    });

    it("never touches user variables, ?? identifiers, # comments or backslash strings", () => {
      const sql = "SET @n := 0; SELECT @n := @n + 1, ?? , `?`, 'it\\'s ?' # ?\nFROM t WHERE a = ?";
      expect(text("mysql", sql)).toBe(
        "SET @n := 0; SELECT @n := @n + 1, ?? , `?`, 'it\\'s ?' # ?\nFROM t WHERE a = :p1",
      );
    });

    it("keeps a word after ? apart from the new name", () => {
      expect(text("mariadb", "WHERE a=?and b=?")).toBe("WHERE a=:p1 and b=:p2");
    });

    it("applies to MariaDB and TiDB", () => {
      expect(text("mariadb", "a = ?")).toBe("a = :p1");
      expect(text("tidb", "a = ?")).toBe("a = :p1");
    });
  });

  describe("SQLite", () => {
    it("converts ?, ?NNN, @name and $name by SQLite's own numbering", () => {
      expect(text("sqlite", "VALUES (?, ?5, ?, @a, $b, :c)")).toBe("VALUES (:p1, :p5, :p6, :a, :b, :c)");
    });
  });

  describe("Oracle", () => {
    it("names :1, :2 and keeps @dblink and :name", () => {
      expect(text("oracle", "SELECT * FROM t@remote WHERE a = :1 AND b = :2 AND c = :1 AND d = :keep")).toBe(
        "SELECT * FROM t@remote WHERE a = :p1 AND b = :p2 AND c = :p1 AND d = :keep",
      );
    });
  });

  it("leaves ClickHouse alone — ? is its ternary operator", () => {
    expect(all("clickhouse", "SELECT a > 1 ? 'x' : 'y', @a, $1").edits).toEqual([]);
  });

  it("converts ? on Firebird", () => {
    expect(text("firebird", "a = ?")).toBe("a = :p1");
  });

  describe("only inside the pasted range, read in its context", () => {
    it("leaves the rest of the statement as it was", () => {
      const r = paste("mssql", "b = @b", { before: "SELECT * FROM t WHERE a = @a AND ", after: " OR c = @c" });
      expect(r.text).toBe("SELECT * FROM t WHERE a = @a AND b = :b OR c = @c");
    });

    it("does nothing when pasted inside a string or a comment", () => {
      expect(paste("mssql", "@x", { before: "SELECT 'a ", after: " b'" }).edits).toEqual([]);
      expect(paste("postgres", "$1", { before: "SELECT 1 /* ", after: " */" }).edits).toEqual([]);
      expect(paste("mysql", "?", { before: "SELECT 1 -- ", after: "\nFROM t" }).edits).toEqual([]);
    });

    it("sees a DECLARE outside the paste", () => {
      expect(paste("mssql", "WHERE a = @a AND b = @b", { before: "DECLARE @a INT = 1;\nSELECT 1 " }).text).toBe(
        "DECLARE @a INT = 1;\nSELECT 1 WHERE a = @a AND b = :b",
      );
    });

    it("is a fragment-safe lexer: an unterminated string swallows the rest", () => {
      expect(text("mysql", "SELECT 'open ? ")).toBe("SELECT 'open ? ");
    });
  });

  describe("naming positional placeholders", () => {
    it("reuses the node's k-th row when nothing else in the SQL uses it", () => {
      const r = all("mysql", "SELECT * FROM t WHERE id = ? AND name = ?", ["id", "name"]);
      expect(r.text).toBe("SELECT * FROM t WHERE id = :id AND name = :name");
      expect(r.newParams).toEqual([]);
    });

    it("does not reuse a row the rest of the statement still uses", () => {
      const r = paste("mysql", " AND b = ?", { before: "SELECT * FROM t WHERE a = :id", params: ["id"] });
      expect(r.text).toBe("SELECT * FROM t WHERE a = :id AND b = :p1");
      expect(r.newParams).toEqual(["p1"]);
    });

    it("moves to p1_2 when p1 is used elsewhere", () => {
      const r = paste("mysql", " OR b = ?", { before: "WHERE a = :p1", params: ["p1"] });
      expect(r.text).toBe("WHERE a = :p1 OR b = :p1_2");
    });

    it("lets a named placeholder keep its name and fits the positional ones around it", () => {
      const r = all("mssql", "WHERE a = ? AND b = @p1", []);
      expect(r.text).toBe("WHERE a = :p1_2 AND b = :p1");
    });

    it("reuses an existing row for a named placeholder of the same name", () => {
      const r = all("mssql", "WHERE id = @id AND x = @x", ["id"]);
      expect(r.newParams).toEqual(["x"]);
    });

    it("skips a row whose name is not a placeholder name", () => {
      expect(text("mysql", "a = ?", ["has space"])).toBe("a = :p1");
    });
  });

  it("returns nothing without lexis or for an unknown engine", () => {
    expect(P.convertPasted("a = ?", { start: 0, end: 5 }, { engine: "mysql" }).edits).toEqual([]);
    expect(P.convertPasted("a = ?", { start: 0, end: 5 }, { engine: "nosql", lexis: {} }).edits).toEqual([]);
  });

  it("returns edits in ascending order that rebuild the text", () => {
    const sql = "WHERE a = $1 AND b = $2";
    const r = all("postgres", sql);
    let rebuilt = sql;
    [...r.edits].reverse().forEach((e) => (rebuilt = rebuilt.slice(0, e.start) + e.text + rebuilt.slice(e.end)));
    expect(rebuilt).toBe(r.text);
    expect(r.edits.map((e) => e.start)).toEqual([...r.edits.map((e) => e.start)].sort((a, b) => a - b));
  });

  it("describes what it did, briefly", () => {
    expect(P.describeConversions([{ from: "@a", to: ":a" }])).toBe("Converted 1 parameter: @a → :a");
    const many = Array.from({ length: 7 }, (_, i) => ({ from: "?", to: ":p" + (i + 1) }));
    expect(P.describeConversions(many)).toBe("Converted 7 parameters: ? → :p1, ? → :p2, ? → :p3, ? → :p4, ? → :p5, …");
  });

  it("produces SQL whose placeholders the server's parser reads as the new names", () => {
    const r = all("mssql", "SELECT [a:b], 'x :y' FROM t WHERE a = @a AND b IN (@b, @a)");
    expect(parseSql(r.text, "mssql").names).toEqual(["a", "b"]);
  });
});

/**
 * The lexer must agree with lib/sql/parse.js on where a :name is — it reads
 * the same lexis, so a string, comment or quoted name means the same thing
 * to both.
 */
describe("lexer agrees with lib/sql/parse.js", () => {
  const SAMPLES = [
    "SELECT :a, ':b', \"c:d\", e::text, :...f FROM t -- :g\nWHERE h = :h /* :i */",
    "SELECT `j:k`, [l:m], 'n\\':o', :p # :q\n, :r",
    "SELECT $$ :s $$, $t$ :u $t$, :v, x$y, :w",
    "SELECT /* outer /* :inner */ :still */ :x",
    "SELECT 'it''s :no', :yes, a:b, :1, :=",
  ];
  const names = (product, sql) =>
    P.lex(sql, lexisFor(product), engineFor(product))
      .filter((t) => t.kind === "param")
      .map((t) => t.name)
      .filter((n, i, a) => a.indexOf(n) === i);

  it.each(PRODUCT_IDS)("on %s", (product) => {
    for (const sql of SAMPLES) {
      let expected;
      try {
        expected = parseSql(sql, product).names;
      } catch {
        continue; // unterminated on this dialect: parse.js refuses, nothing to compare
      }
      expect(names(product, sql), `${PRODUCTS[product].label}: ${sql}`).toEqual(expected);
    }
  });
});
