import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { TYPES, CATEGORIES, typesFor, resolveType } = require("../../lib/sql/types.js");
const { PRODUCT_IDS } = require("../../lib/sql/dialect.js");

describe("the catalogue is well formed", () => {
  it("gives every product a table", () => {
    for (const product of PRODUCT_IDS) {
      expect(Object.keys(typesFor(product)).length, product).toBeGreaterThan(0);
    }
  });

  it("rejects a database it does not know", () => {
    expect(() => typesFor("mongo")).toThrow(/Unknown database/);
  });

  it("describes every type it lists", () => {
    for (const [database, types] of Object.entries(TYPES)) {
      for (const [name, spec] of Object.entries(types)) {
        const where = `${database}.${name}`;
        expect(CATEGORIES, where).toContain(spec.category);
        expect(["none", "length", "precision", "type"], where).toContain(spec.args);
        // A length limit that does not say what it counts is the bug this
        // whole table exists to prevent.
        if (spec.args === "length") expect(spec.lengthIn, where).toBeDefined();
        if (spec.lengthIn) expect(["chars", "bytes", "utf16units", "elements"], where).toContain(spec.lengthIn);
        // Integer bounds are BigInt; the money types carry theirs as decimal
        // text, because neither end of ±922337203685477.5807 is a double.
        const boundType = spec.check === "money" ? "string" : "bigint";
        if (spec.min !== undefined) expect(typeof spec.min, where).toBe(boundType);
        if (spec.max !== undefined) expect(typeof spec.max, where).toBe(boundType);
      }
    }
  });

  it("never lets an alias shadow a type of its own", () => {
    for (const [database, types] of Object.entries(TYPES)) {
      const names = new Set(Object.keys(types));
      for (const [name, spec] of Object.entries(types)) {
        for (const alias of spec.aliases || []) {
          expect(names.has(alias), `${database}: ${name} claims the alias ${alias}`).toBe(false);
        }
      }
    }
  });
});

describe("length semantics per product", () => {
  // The single most consequential column in docs/column-types.md: the same
  // varchar(50) is 50 characters on one product and 50 bytes on another.
  it("counts characters on PostgreSQL, CockroachDB, MySQL and MariaDB", () => {
    for (const product of ["postgres", "cockroachdb", "mysql", "mariadb"]) {
      expect(typesFor(product).varchar.lengthIn, product).toBe("chars");
    }
  });

  it("counts bytes for SQL Server varchar and byte-pairs for nvarchar", () => {
    expect(typesFor("mssql").varchar.lengthIn).toBe("bytes");
    expect(typesFor("mssql").nvarchar.lengthIn).toBe("utf16units");
  });

  it("counts bytes for Oracle VARCHAR2", () => {
    expect(typesFor("oracle").varchar2.lengthIn).toBe("bytes");
  });
});

describe("products that differ from their engine", () => {
  it("gives MariaDB its own varchar and decimal limits", () => {
    expect(typesFor("mysql").varchar.maxLength).toBe(65535);
    expect(typesFor("mariadb").varchar.maxLength).toBe(65532);
    expect(typesFor("mysql").decimal.maxScale).toBe(30);
    expect(typesFor("mariadb").decimal.maxScale).toBe(38);
  });

  it("drops the PostgreSQL types CockroachDB does not have", () => {
    expect(typesFor("postgres").money).toBeDefined();
    expect(typesFor("cockroachdb").money).toBeUndefined();
    expect(typesFor("cockroachdb").bytes).toBeDefined();
  });

  it("leaves the CockroachDB limits nobody documented unset", () => {
    // Guessing a number here would be worse than having none: the contract
    // suite measures them against a real server instead.
    expect(typesFor("cockroachdb").varchar.maxLength).toBeUndefined();
    expect(typesFor("cockroachdb").decimal.maxPrecision).toBeUndefined();
  });

  it("keeps tinyint unsigned on SQL Server and signed on MySQL", () => {
    expect(typesFor("mssql").tinyint.min).toBe(0n);
    expect(typesFor("mysql").tinyint.min).toBe(-128n);
    expect(typesFor("mysql").tinyint.unsignedMax).toBe(255n);
  });
});

describe("resolveType", () => {
  it("finds a type by any of its spellings", () => {
    expect(resolveType("postgres", "integer").name).toBe("integer");
    expect(resolveType("postgres", "INT4").name).toBe("integer");
    expect(resolveType("postgres", "  Character Varying ").name).toBe("varchar");
    expect(resolveType("postgres", "timestamp   with time zone").name).toBe("timestamp with time zone");
  });

  it("returns nothing for a type the database does not have", () => {
    expect(resolveType("postgres", "varchar2")).toBeUndefined();
    expect(resolveType("mysql", "timestamptz")).toBeUndefined();
    expect(resolveType("postgres", 42)).toBeUndefined();
  });
});

describe("types and limits newer than some servers", () => {
  const { compareVersions, availableIn, maxDateIn, typesFor } = require("../../lib/sql/types.js");

  it("compares versions as numbers, part by part", () => {
    expect(compareVersions("10.10", "10.9")).toBe(1);
    expect(compareVersions("9.0", "9")).toBe(0);
    expect(compareVersions("8.4", "9.0")).toBe(-1);
  });

  it("knows which server first has a type", () => {
    expect(availableIn(typesFor("mysql").vector, "8.4")).toBe(false);
    expect(availableIn(typesFor("mysql").vector, "9.7")).toBe(true);
    expect(availableIn(typesFor("mssql").json, "16.0")).toBe(false);
    expect(availableIn(typesFor("mariadb").vector, "11.7")).toBe(true);
    // No version known — the newest catalogue applies.
    expect(availableIn(typesFor("mariadb").vector, null)).toBe(true);
  });

  it("knows MariaDB's TIMESTAMP ended in 2038 before 11.5", () => {
    const ts = typesFor("mariadb").timestamp;
    expect(maxDateIn(ts, "11.4")).toBe("2038-01-19T03:14:07.999Z");
    expect(maxDateIn(ts, "11.8")).toBe("2106-02-07T06:28:15.999Z");
  });
});
