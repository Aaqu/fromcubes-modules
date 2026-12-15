import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { coerceParam, bindParam } = require("../../../lib/params.js");
const { typesFor, resolveType } = require("../../../lib/sql/types.js");
const { compile } = require("../../../lib/sql/compile.js");
const { parseSql } = require("../../../lib/sql/parse.js");
const spanner = require("../../../lib/adapters/spanner.js");
const { driverConfigFor } = require("../../../lib/settings.js");
const errors = require("../../../lib/errors.js");

/**
 * Spanner, GoogleSQL (docs/column-types.md). The contract suite
 * (tests/integration/spanner.test.js) runs every type against the official
 * emulator; this file pins the catalogue, the lexis, the placeholders, the
 * types the adapter sends and the errors it maps.
 */
describe("spanner catalogue", () => {
  it("has GoogleSQL's names and no aliases the server refuses", () => {
    expect(Object.keys(typesFor("spanner")).sort()).toEqual(
      ["bool", "bytes", "date", "float32", "float64", "int64", "json", "numeric", "string", "timestamp", "uuid"].sort(),
    );
    expect(resolveType("spanner", "INTEGER")).toBeUndefined();
    expect(resolveType("spanner", "STRING").name).toBe("string");
  });

  it("holds NUMERIC to 29 digits before the point", () => {
    expect(coerceParam("v", "12345678901234567890123456789.123456789", "numeric", "spanner")).toBe(
      "12345678901234567890123456789.123456789",
    );
    expect(() => coerceParam("v", "123456789012345678901234567890", "numeric", "spanner")).toThrow(
      errors.ParameterError,
    );
  });

  it("counts STRING(n) in characters and takes STRING(MAX)", () => {
    expect(coerceParam("v", "żółw", "string(4)", "spanner")).toBe("żółw");
    expect(() => coerceParam("v", "żółwie", "string(4)", "spanner")).toThrow(errors.ParameterError);
    expect(coerceParam("v", "x".repeat(5000), "string(max)", "spanner")).toHaveLength(5000);
  });

  it("keeps a TIMESTAMP past milliseconds as text", () => {
    expect(coerceParam("v", "2026-11-28T10:20:30.123456789Z", "timestamp", "spanner")).toBe(
      "2026-11-28T10:20:30.123456789Z",
    );
  });
});

describe("spanner lexis and placeholders", () => {
  it("compiles :name to @pN, reused for the same name", () => {
    const { text, values } = compile(parseSql("SELECT :a, :b, :a", "spanner"), { a: 1, b: 2 }, "spanner");
    expect(text).toBe("SELECT @p1, @p2, @p1");
    expect(values).toEqual({ p1: 1, p2: 2 });
  });

  it.each([
    ['"x :a"', "a double-quoted string"],
    ["'''it's :a'''", "a triple-quoted string"],
    ['"""say ":a" """', "a triple double-quoted string"],
    ["r'\\':a'", "a raw string whose backslash keeps the quote"],
    ["b'\\x00 :a'", "a bytes literal"],
    ["`col:a`", "a quoted identifier"],
    ["# :a\n1", "a # comment"],
  ])("finds no placeholder in %s (%s)", (sql) => {
    expect(parseSql(`SELECT ${sql}`, "spanner").names).toEqual([]);
  });
});

describe("spanner statement kinds, from the SQL text", () => {
  it.each([
    ["SELECT 1", "query"],
    ["WITH a AS (SELECT 1) SELECT * FROM a", "query"],
    ["-- note\n@{LOCK_SCANNED_RANGES=exclusive} UPDATE t SET a = 1 WHERE TRUE", "dml"],
    ["/* x */ (INSERT INTO t (a) VALUES (1))", "dml"],
    ["delete from t where true", "dml"],
    ["CREATE TABLE IF NOT EXISTS t (a INT64) PRIMARY KEY (a)", "ddl"],
    ["# c\nALTER TABLE t ADD COLUMN b INT64", "ddl"],
  ])("%s → %s", (sql, kind) => {
    expect(spanner.statementKind(sql)).toBe(kind);
  });
});

describe("spanner binding", () => {
  it("sends the declared type, and the value in the form the client encodes it", () => {
    const { params, types } = spanner.bindAll({
      p1: bindParam("v", "9223372036854775807", "int64", "spanner"),
      p2: bindParam("v", 0.1, "numeric", "spanner"),
      p3: bindParam("v", "2026-11-28T12:20:30.123456789+02:00", "timestamp", "spanner"),
      p4: bindParam("v", new Date("2026-11-28T23:30:00Z"), "date", "spanner"),
      p5: bindParam("v", null, "int64", "spanner"),
      p6: bindParam("v", { a: [1, 2n] }, "json", "spanner"),
    });
    expect(types).toEqual({ p1: "int64", p2: "numeric", p3: "timestamp", p4: "date", p5: "int64", p6: "json" });
    expect(params).toEqual({
      p1: "9223372036854775807",
      p2: "0.1",
      p3: "2026-11-28T10:20:30.123456789Z",
      p4: "2026-11-28",
      p5: null,
      p6: '{"a":[1,"2"]}',
    });
  });

  it("sends float32 and float64 as numbers, whole numbers too (the client would send 7 as text)", () => {
    const { params, types } = spanner.bindAll({
      a: bindParam("v", 7, "float64", "spanner"),
      b: bindParam("v", 1e30, "float64", "spanner"),
      c: bindParam("v", 5e12, "float32", "spanner"),
      d: bindParam("v", null, "float64", "spanner"),
      e: 1e30,
      f: -(2 ** 63),
    });
    expect(types).toEqual({ a: "float64", b: "float64", c: "float32", d: "float64", e: "float64", f: "int64" });
    expect(params.a.constructor.name).toBe("Float");
    expect(params.c.constructor.name).toBe("Float32");
    expect([params.a.value, params.b.value, params.c.value, params.d]).toEqual([7, 1e30, 5e12, null]);
  });

  it("infers a type for an undeclared value, a STRING for an undeclared null", () => {
    const { types } = spanner.bindAll({
      a: 1,
      b: 1.5,
      c: 2n ** 62n,
      d: true,
      e: new Date(0),
      f: Buffer.from([1]),
      g: [1, 2],
      h: { x: 1 },
      i: "s",
      j: null,
    });
    expect(types).toEqual({
      a: "int64",
      b: "float64",
      c: "int64",
      d: "bool",
      e: "timestamp",
      f: "bytes",
      g: { type: "array", child: "int64" },
      h: "json",
      i: "string",
      j: "string",
    });
  });
});

describe("spanner errors", () => {
  const err = (code, details) => Object.assign(new Error(`${code} ${details}`), { code, details });
  it.each([
    [6, "UNIQUE violation on index ux", "UniqueViolationError"],
    [6, "Failed to insert row with primary key ({pk#id:2}) due to previously existing row", "UniqueViolationError"],
    [9, "Cannot specify a null value for column: t.id in table: t", "NotNullViolationError"],
    [9, "Foreign key `fk` constraint violation on table `c`.", "ForeignKeyViolationError"],
    [11, "Check constraint `t`.`ck` is violated for key {Int64(10)}", "CheckViolationError"],
    [4, "Deadline exceeded", "TimeoutError"],
    [14, "No connection established", "ConnectionError"],
    [16, "Request had invalid authentication credentials", "ConnectionError"],
    [5, "Database not found: projects/p/instances/i/databases/d", "ConnectionError"],
    [5, "Table not found: nope", "QueryError"],
    [3, "Syntax error", "QueryError"],
  ])("code %i %s → %s", (code, details, name) => {
    expect(spanner.translateError(err(code, details)).name).toBe(name);
  });
});

describe("spanner connection settings", () => {
  it("builds the client's options from the dialog, the emulator in place of Google Cloud", () => {
    const config = driverConfigFor("spanner", {
      spannerProject: "p",
      spannerInstance: "i",
      spannerDatabase: "d",
      spannerEmulatorHost: "localhost:9010",
    });
    expect(config).toMatchObject({ projectId: "p", instance: "i", database: "d", emulatorHost: "localhost:9010" });
    const lib = { grpc: require("google-gax").grpc, googleAuthLibrary: require("google-gax").googleAuthLibrary };
    const options = spanner.clientOptions(config, lib);
    expect(options).toMatchObject({ projectId: "p", servicePath: "localhost", port: 9010 });
    expect(options.credentials).toBeUndefined();
  });

  it("refuses a missing project, and an emulator host with a scheme", () => {
    expect(() => driverConfigFor("spanner", { spannerInstance: "i", spannerDatabase: "d" })).toThrow(/project/);
    expect(() => spanner.clientOptions({ projectId: "p", emulatorHost: "http://localhost:9010" }, {})).toThrow(
      /without http/,
    );
  });

  it("reads the service-account key, and never repeats it in an error", () => {
    const key = { client_email: "a@b.iam.gserviceaccount.com", private_key: "-----BEGIN PRIVATE KEY-----\nsecret" };
    const options = spanner.clientOptions({ projectId: "p", serviceAccount: JSON.stringify(key) }, {});
    expect(options.credentials).toEqual(key);
    for (const bad of ['{"private_key": "secret-material"', '{"private_key": "secret-material"}']) {
      let message = "";
      try {
        spanner.clientOptions({ projectId: "p", serviceAccount: bad }, {});
      } catch (e) {
        message = e.message;
      }
      expect(message).toMatch(/service-account key/);
      expect(message).not.toMatch(/secret-material/);
    }
  });
});
