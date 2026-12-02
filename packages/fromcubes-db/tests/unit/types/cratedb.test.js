import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { coerceParam, bindParam } = require("../../../lib/params.js");
const { capability, statementProblem } = require("../../../lib/capabilities.js");
const { toPg } = require("../../../lib/adapters/postgres.js");

/**
 * CrateDB: PostgreSQL's wire protocol, its own catalogue — as measured by
 * tests/integration/cratedb.test.js.
 */
describe("cratedb — its own types on the postgres engine", () => {
  it("stops bigint one short of int64 at both ends", () => {
    expect(coerceParam("b", "9223372036854775806", "bigint", "cratedb")).toBe(9223372036854775806n);
    expect(() => coerceParam("b", "9223372036854775807", "bigint", "cratedb")).toThrow(/:b/);
    expect(() => coerceParam("b", "-9223372036854775808", "bigint", "cratedb")).toThrow(/:b/);
    expect(coerceParam("b", "9223372036854775807", "bigint", "postgres")).toBe(9223372036854775807n);
  });

  it("has no binary type and no bool alias", () => {
    expect(() => coerceParam("x", Buffer.from([1]), "bytea", "cratedb")).toThrow(/no type "bytea"/);
    expect(() => coerceParam("x", true, "bool", "cratedb")).toThrow(/no type "bool"/);
  });

  it("binds a float_vector as an array and a DATE as a bare day", () => {
    if (typeof toPg !== "function") return;
    expect(toPg(bindParam("v", [1, 2.5], "float_vector(2)", "cratedb"))).toEqual([1, 2.5]);
    expect(toPg(bindParam("v", [1, 2.5], "vector(2)", "tidb"))).toBe("[1,2.5]");
    expect(toPg(bindParam("d", "2026-11-28", "date", "cratedb"))).toBe("2026-11-28");
  });

  it("refuses transaction control, result sets and output parameters up front", () => {
    expect(capability("cratedb", "transactions").supported).toBe(false);
    expect(capability("cratedb", "resultSets").supported).toBe(false);
    expect(capability("cratedb", "outputs").supported).toBe(false);
    expect(statementProblem("cratedb", "ROLLBACK").status).toMatch(/Transactions not supported on CrateDB/);
    expect(statementProblem("cratedb", "INSERT INTO t (a) VALUES (:a) RETURNING a")).toBeNull();
    expect(statementProblem("cratedb", "DELETE FROM t WHERE a = :a")).toBeNull();
  });
});
