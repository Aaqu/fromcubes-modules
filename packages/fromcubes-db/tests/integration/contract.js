import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { INVENTORY_SQL, STORED_TYPE_SQL, LEFT_OUT, normalizeListed, normalizeStored } from "./type-inventory.js";

const require = createRequire(import.meta.url);
const { ManagedPool } = require("../../lib/pool.js");
const { DbError, UniqueViolationError, PoolClosedError } = require("../../lib/errors.js");
const { typesFor, availableIn, maxDateIn, resolveType } = require("../../lib/sql/types.js");

// Types whose declaration needs more than a size.
const DECLARATION_OF = {
  mysql: { enum: true, set: true },
  mariadb: { enum: true, set: true },
  tidb: { enum: true, set: true },
  vitess: { enum: true, set: true },
  oceanbase: { enum: true, set: true },
  // ENUM needs its values to be a column at all.
  clickhouse: { Enum: true },
  duckdb: { struct: true, map: true, union: true, enum: true, tuple: true },
};

// The unsigned spelling of a type, where it is not `<type> unsigned`.
const UNSIGNED_OF = { clickhouse: { Int8: "UInt8", Int16: "UInt16", Int32: "UInt32", Int64: "UInt64" } };

/** How each product reports its version; the first dotted number is used. */
const VERSION_SQL = {
  postgres: "SHOW server_version",
  cockroachdb: "SELECT version() AS v",
  mysql: "SELECT VERSION() AS v",
  mariadb: "SELECT VERSION() AS v",
  // "8.0.11-TiDB-v8.5.8" and "PostgreSQL 15.12-YB-2026.1.3.1-b0": the product's own number follows its tag.
  tidb: "SELECT VERSION() AS v",
  vitess: "SELECT VERSION() AS v",
  oceanbase: "SELECT VERSION() AS v",
  yugabytedb: "SELECT version() AS v",
  // The PostgreSQL version: the catalogue it runs is PostgreSQL's.
  timescaledb: "SHOW server_version",
  // "CrateDB 6.5.2 (built …)"
  cratedb: "SELECT version() AS v",
  mssql: "SELECT CAST(SERVERPROPERTY('ProductVersion') AS varchar(32)) AS v",
  oracle: "SELECT version_full AS v FROM product_component_version",
  firebird: "SELECT rdb$get_context('SYSTEM', 'ENGINE_VERSION') AS v FROM rdb$database",
  clickhouse: "SELECT version() AS v",
  duckdb: "SELECT version() AS v",
};
const { bindParam } = require("../../lib/params.js");
import { SAMPLES } from "./type-samples.js";
import { describeResultSets } from "./result-sets.js";
import { describeOutputParams } from "./output-params.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const { PRODUCTS } = require("../../lib/sql/dialect.js");

/** Per product: a statement the driver rejects naming its 2nd placeholder. */
const UNTYPED_SECOND = { sql: "SELECT CAST(:id AS INT) AS a, :total IS NULL AS b", values: { id: 1, total: null } };
const PLACEHOLDER_MENTIONS = {
  postgres: { ...UNTYPED_SECOND, compiled: /\$2(?!\d)/ },
  cockroachdb: { ...UNTYPED_SECOND, compiled: /\$2(?!\d)/ },
  yugabytedb: { ...UNTYPED_SECOND, compiled: /\$2(?!\d)/ },
  mssql: { sql: "SELECT :id AS a, :total AS b", values: { id: 1, total: Infinity }, compiled: /p2(?!\d)/ },
  // A value node:sqlite cannot bind — no flow sends one; the driver's wording is what is checked.
  sqlite: { sql: "SELECT :id AS a, :total AS b", values: { id: 1, total: () => 1 }, compiled: /parameter 2\b/ },
};

/**
 * Reads a column whatever case the server reported it in. A key lookup rather
 * than `row.a ?? row.A`, which would skip over a genuine null.
 */
function col(row, name) {
  if (Object.prototype.hasOwnProperty.call(row, name)) return row[name];
  const upper = name.toUpperCase();
  if (Object.prototype.hasOwnProperty.call(row, upper)) return row[upper];
  throw new Error(`No column ${name} in row: ${JSON.stringify(row)}`);
}

/**
 * One suite, run against every database. Whatever differs here is a real
 * portability bug in an adapter, not a quirk to work around in a flow.
 *
 * @param {object} spec
 * @param {string} spec.dialect
 * @param {() => Promise<object>} spec.start  boots the container, returns pool config
 * @param {() => Promise<void>} spec.stop
 * @param {string} spec.createTable
 * @param {string} spec.dropTable
 * @param {boolean} [spec.reportsInsertId]  true for the drivers that hand back
 *   a generated key at all — mysql2 and node:sqlite. Everywhere else the field
 *   must simply be absent.
 * @param {string} spec.createTypes  a `misc` table: label, n_val, dec_val,
 *   ts_val, bin_val. The column types are the product's own; the values that go
 *   in and come out are not allowed to differ.
 * @param {string} spec.dropTypes
 * @param {boolean} [spec.emptyStringIsNull]  Oracle stores '' as NULL. Nothing
 *   we can fix, so it is pinned here rather than discovered in a flow.
 */
// The table a write names, for spec.refreshAfterWrite.
const WRITTEN_TABLE = /^\s*(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+([A-Za-z_]\w*)/i;

export function runContract(spec) {
  /**
   * CrateDB makes a write visible to other statements only after a refresh
   * (once a second by default). A flow that reads right after writing runs
   * REFRESH TABLE itself — its Quick Start does — and so does the suite, here.
   * Test-only: the package never adds a statement of its own.
   */
  function refreshing(pool) {
    if (!spec.refreshAfterWrite) return pool;
    const query = pool.query.bind(pool);
    pool.query = async (sql, values, options) => {
      const result = await query(sql, values, options);
      const m = WRITTEN_TABLE.exec(sql);
      if (m) await query(`REFRESH TABLE ${m[1]}`, {});
      return result;
    };
    return pool;
  }

  // spec.name lets a product that reuses a dialect (MariaDB on mysql,
  // CockroachDB on postgres) show up under its own name.
  describe(`contract: ${spec.name || spec.dialect}`, () => {
    /** @type {InstanceType<typeof ManagedPool>} */
    let pool;
    /** The server's version, so a type newer than it is skipped, not failed. */
    let serverVersion = null;
    const product = spec.name || spec.dialect;
    const has = (type) => availableIn(type, serverVersion);

    beforeAll(async () => {
      const config = await spec.start();
      pool = refreshing(new ManagedPool({ dialect: spec.dialect, ...config }));
      await pool.query(spec.dropTable, {}).catch(() => {});
      await pool.query(spec.createTable, {});
      await pool.query(spec.dropTypes, {}).catch(() => {});
      await pool.query(spec.createTypes, {});
      if (VERSION_SQL[product]) {
        const { rows } = await pool.query(VERSION_SQL[product], {});
        const text = String(Object.values(rows[0])[0]);
        // CockroachDB also names the PostgreSQL version it emulates; its own follows a "v".
        const m = (
          {
            cockroachdb: /v(\d+\.\d+)/,
            tidb: /TiDB-v(\d+\.\d+)/,
            yugabytedb: /YB-(\d+\.\d+)/,
            // "5.7.25-OceanBase_CE-v4.4.2.1": MySQL 5.7's protocol, OceanBase's own number.
            oceanbase: /OceanBase_CE-v(\d+\.\d+)/,
          }[product] || /(\d+\.\d+)/
        ).exec(text);
        serverVersion = m ? m[1] : null;
      }
    });

    it("reports the server version it is checked against", () => {
      if (VERSION_SQL[product]) expect(serverVersion).toMatch(/^\d+\.\d+$/);
      console.info(`${product} ${serverVersion || "(no version)"}`);
    });

    afterAll(async () => {
      if (pool) await pool.close();
      await spec.stop();
    });

    const insert = "INSERT INTO users (name, full_name, age) VALUES (:name, :full, :age)";
    // ClickHouse's DELETE needs a WHERE (a syntax error without one).
    const everything = spec.deleteNeedsWhere ? " WHERE 1 = 1" : "";
    const clear = `DELETE FROM users${everything}`;

    it("round-trips a row", async () => {
      await pool.query(clear, {});
      const written = await pool.query(insert, { name: "ann", full: "Ann Lee", age: 30 });
      expect(written.rowCount).toBe(1);

      const read = await pool.query("SELECT name, age FROM users WHERE name = :name", {
        name: "ann",
      });
      expect(read.rows).toHaveLength(1);
      expect(col(read.rows[0], "name")).toBe("ann");
      expect(Number(col(read.rows[0], "age"))).toBe(30);
    });

    it("stores a SQL injection payload as plain text and keeps the table", async () => {
      await pool.query(clear, {});
      const payload = "'; DROP TABLE users; --";

      await pool.query(insert, { name: payload, full: payload, age: 1 });

      const read = await pool.query("SELECT name FROM users WHERE name = :name", {
        name: payload,
      });
      expect(read.rows).toHaveLength(1);
      expect(col(read.rows[0], "name")).toBe(payload);

      // The table is still there — the payload never reached the parser.
      const all = await pool.query("SELECT name FROM users", {});
      expect(all.rows).toHaveLength(1);
    });

    it("binds a UNION injection attempt as a value", async () => {
      await pool.query(clear, {});
      await pool.query(insert, { name: "ann", full: "Ann", age: 30 });

      const read = await pool.query("SELECT name FROM users WHERE name = :name", {
        name: "x' OR '1'='1",
      });
      expect(read.rows).toHaveLength(0);
    });

    // A statement whose real driver error mentions the second placeholder.
    // Products missing here name no parameter in their messages (MySQL,
    // MariaDB, TiDB, Firebird bind `?` and say nothing about which one).
    const mentionCase = PLACEHOLDER_MENTIONS[product];
    it.skipIf(!mentionCase)("names a parameter in a driver error as the SQL does, not as compiled", async () => {
      const err = await pool.query(mentionCase.sql, mentionCase.values).catch((e) => e);
      expect(err).toBeInstanceOf(DbError);
      expect(err.message).toContain(":total");
      expect(err.message).not.toMatch(mentionCase.compiled);
      expect(err.driverMessage).toMatch(mentionCase.compiled);
    });

    it("expands a spread list", async () => {
      await pool.query(clear, {});
      for (const name of ["a", "b", "c"]) {
        await pool.query(insert, { name, full: name, age: 1 });
      }

      const read = await pool.query("SELECT name FROM users WHERE name IN (:...names)", {
        names: ["a", "c"],
      });
      expect(read.rows).toHaveLength(2);
    });

    it("matches nothing for an empty spread list", async () => {
      const read = await pool.query("SELECT name FROM users WHERE name IN (:...names)", {
        names: [],
      });
      expect(read.rows).toHaveLength(0);
    });

    it("reuses a repeated placeholder", async () => {
      await pool.query(clear, {});
      await pool.query(insert, { name: "dup", full: "dup", age: 5 });

      const read = await pool.query("SELECT name FROM users WHERE name = :name OR full_name = :name", { name: "dup" });
      expect(read.rows).toHaveLength(1);
    });

    it("binds null", async () => {
      await pool.query(clear, {});
      // Spanner needs a type for every NULL: an undeclared one is a STRING,
      // which an INT64 column refuses — declaring the column's type is the fix.
      const age = spec.nullNeedsType ? bindParam("age", null, spec.nullNeedsType, product) : null;
      await pool.query(insert, { name: "nullish", full: null, age });

      const read = await pool.query("SELECT full_name, age FROM users WHERE name = :name", {
        name: "nullish",
      });
      const row = read.rows[0];
      expect(col(row, "full_name")).toBeNull();
      expect(col(row, "age")).toBeNull();
    });

    it("round-trips unicode", async () => {
      await pool.query(clear, {});
      const text = "żółć — 漢字 — 🙈";
      await pool.query(insert, { name: text, full: text, age: 1 });

      const read = await pool.query("SELECT name FROM users WHERE name = :name", { name: text });
      expect(col(read.rows[0], "name")).toBe(text);
    });

    it("reports rows affected by UPDATE and DELETE", async () => {
      await pool.query(clear, {});
      for (const name of ["x", "y"]) {
        await pool.query(insert, { name, full: name, age: 1 });
      }

      const updated = await pool.query("UPDATE users SET age = :age WHERE age = :old", {
        age: 2,
        old: 1,
      });
      // ClickHouse reports no count for UPDATE/DELETE: null, never a guess.
      expect(updated.rowCount).toBe(spec.noChangeCount ? null : 2);

      const deleted = await pool.query("DELETE FROM users WHERE age = :age", { age: 2 });
      expect(deleted.rowCount).toBe(spec.noChangeCount ? null : 2);
      if (spec.noChangeCount) {
        const { rows } = await pool.query("SELECT name FROM users", {});
        expect(rows).toHaveLength(0);
      }
    });

    it("reports a generated key only for a statement that inserts", async () => {
      await pool.query(clear, {});
      const inserted = await pool.query(insert, { name: "keyed", full: "keyed", age: 1 });

      const read = await pool.query("SELECT id FROM users WHERE name = :name", { name: "keyed" });
      const id = Number(col(read.rows[0], "id"));

      if (spec.reportsInsertId) {
        // The key of the row this very statement wrote, not merely some number.
        expect(Number(inserted.insertId)).toBe(id);
      } else {
        expect(inserted.insertId).toBeUndefined();
      }

      // What the adapters filter: MySQL answers 0 for an UPDATE, and SQLite
      // keeps reporting the id from the INSERT above. A plausible wrong number
      // is worse than no number, so the field has to be gone entirely.
      const updated = await pool.query("UPDATE users SET age = :age WHERE name = :name", {
        age: 2,
        name: "keyed",
      });
      expect(updated.rowCount).toBe(spec.noChangeCount ? null : 1);
      expect(updated.insertId).toBeUndefined();

      const selected = await pool.query("SELECT name FROM users", {});
      expect(selected.insertId).toBeUndefined();

      const deleted = await pool.query("DELETE FROM users WHERE name = :name", { name: "keyed" });
      expect(deleted.rowCount).toBe(spec.noChangeCount ? null : 1);
      expect(deleted.insertId).toBeUndefined();
    });

    it("maps a unique violation to one error type", async () => {
      await pool.query(clear, {});
      await pool.query(insert, { name: "once", full: "once", age: 1 });

      const again = pool.query(insert, { name: "once", full: "once", age: 2 });
      if (spec.noUniqueConstraints) {
        // ClickHouse has no UNIQUE: the second row lands. Pinned, so it stays known.
        await again;
        const { rows } = await pool.query("SELECT name FROM users WHERE name = :name", { name: "once" });
        expect(rows).toHaveLength(2);
        return;
      }
      await expect(again).rejects.toBeInstanceOf(UniqueViolationError);
    });

    it("serves concurrent queries from a bounded pool", async () => {
      await pool.query(clear, {});
      const names = Array.from({ length: 40 }, (_, i) => `bulk${i}`);

      await Promise.all(names.map((name) => pool.query(insert, { name, full: name, age: 1 })));

      const read = await pool.query("SELECT name FROM users", {});
      expect(read.rows).toHaveLength(40);
    });

    it("binds a LIKE pattern as a value", async () => {
      await pool.query(clear, {});
      for (const name of ["ann", "bob"]) {
        await pool.query(insert, { name, full: name, age: 1 });
      }

      const read = await pool.query("SELECT name FROM users WHERE name LIKE :pattern", {
        pattern: "%nn%",
      });
      expect(read.rows).toHaveLength(1);
      expect(col(read.rows[0], "name")).toBe("ann");
    });

    it("treats a wildcard inside a value as text under =", async () => {
      await pool.query(clear, {});
      await pool.query(insert, { name: "%", full: "%", age: 1 });
      await pool.query(insert, { name: "ann", full: "ann", age: 1 });

      const read = await pool.query("SELECT name FROM users WHERE name = :name", { name: "%" });
      expect(read.rows).toHaveLength(1);
      expect(col(read.rows[0], "name")).toBe("%");
    });

    it("expands a wide spread list", async () => {
      await pool.query(clear, {});
      const names = Array.from({ length: 200 }, (_, i) => `n${i}`);
      for (const name of names) await pool.query(insert, { name, full: name, age: 1 });

      // 200 placeholders in one IN list: under Oracle's 1000-element limit and
      // SQL Server's 2100 parameters, which is the point of choosing 200.
      const read = await pool.query("SELECT name FROM users WHERE name IN (:...names)", { names });
      expect(read.rows).toHaveLength(200);
    });

    it("keeps an empty string distinct from null — except on Oracle", async () => {
      await pool.query(clear, {});
      await pool.query(insert, { name: "empty", full: "", age: 1 });

      const read = await pool.query("SELECT full_name FROM users WHERE name = :name", {
        name: "empty",
      });
      const value = col(read.rows[0], "full_name");

      if (spec.emptyStringIsNull) expect(value).toBeNull();
      else expect(value).toBe("");
    });

    it("binds integer bounds and zero", async () => {
      await pool.query(clear, {});
      const cases = [
        ["zero", 0],
        ["low", -2147483648],
        ["high", 2147483647],
      ];
      for (const [name, age] of cases) await pool.query(insert, { name, full: name, age });

      for (const [name, age] of cases) {
        const read = await pool.query("SELECT age FROM users WHERE name = :name", { name });
        expect(Number(col(read.rows[0], "age"))).toBe(age);
      }
    });

    describe("value types", () => {
      const insertMisc = `INSERT INTO misc (label, t_val, n_val, dec_val, ts_val, bin_val, b_val)
        VALUES (:label, :t, :n, :dec, :ts, :bin, :b)`;
      const clearMisc = `DELETE FROM misc${everything}`;
      const when = new Date("2026-08-04T10:00:00.000Z");
      const bytes = Buffer.from([0, 1, 2, 127, 128, 254, 255, 65]);
      // ClickHouse takes parameters as UTF-8 text only (spec.noBinary).
      const defaults = { t: "x", n: 1, dec: 1, ts: when, bin: spec.noBinary ? Buffer.from("bin") : bytes, b: false };

      /** Drivers report a timestamp as a Date; node:sqlite as the ISO text it stored. */
      function epochOf(value) {
        return value instanceof Date ? value.getTime() : new Date(String(value)).getTime();
      }

      it("round-trips a long multi-byte string", async () => {
        await pool.query(clearMisc, {});
        // 800 characters, 1500 bytes in UTF-8 — inside Oracle's 4000-byte
        // VARCHAR2 and well past anything a VARCHAR(200) column would take.
        const long = "ą".repeat(300) + "x".repeat(300) + "漢".repeat(200);

        await pool.query(insertMisc, { ...defaults, label: "long", t: long });
        const read = await pool.query("SELECT t_val FROM misc WHERE label = :label", {
          label: "long",
        });

        expect(col(read.rows[0], "t_val")).toBe(long);
      });

      it("round-trips a Date without shifting it", async () => {
        await pool.query(clearMisc, {});
        await pool.query(insertMisc, { ...defaults, label: "ts" });

        const read = await pool.query("SELECT ts_val FROM misc WHERE label = :label", {
          label: "ts",
        });
        expect(epochOf(col(read.rows[0], "ts_val"))).toBe(when.getTime());
      });

      it.skipIf(spec.noBinary)("round-trips binary data byte for byte", async () => {
        await pool.query(clearMisc, {});
        await pool.query(insertMisc, { ...defaults, label: "bin" });

        const read = await pool.query("SELECT bin_val FROM misc WHERE label = :label", {
          label: "bin",
        });
        const value = col(read.rows[0], "bin_val");
        expect(Buffer.from(value).equals(bytes)).toBe(true);
      });

      it("round-trips a decimal, whatever type the driver reports it as", async () => {
        await pool.query(clearMisc, {});
        // Spanner converts no FLOAT64 into NUMERIC: there the parameter is declared.
        const dec = spec.decimalNeedsType ? bindParam("dec", 1234.56, spec.decimalNeedsType, product) : 1234.56;
        await pool.query(insertMisc, { ...defaults, label: "dec", dec });

        const read = await pool.query("SELECT dec_val FROM misc WHERE label = :label", {
          label: "dec",
        });
        // pg and mysql2 hand back a string for exact numerics so no precision is
        // lost on the way. Number() is the flow's problem, not a bug here.
        expect(Number(col(read.rows[0], "dec_val"))).toBe(1234.56);
      });

      it("round-trips a boolean, however the product spells one", async () => {
        await pool.query(clearMisc, {});
        await pool.query(insertMisc, { ...defaults, label: "yes", b: true });
        await pool.query(insertMisc, { ...defaults, label: "no", b: false });

        const read = await pool.query("SELECT label, b_val FROM misc WHERE label IN (:...labels) ORDER BY label", {
          labels: ["no", "yes"],
        });
        // BOOLEAN on Postgres, BIT on SQL Server, a small number everywhere
        // else — the truth of it has to survive whichever it is.
        expect(Boolean(col(read.rows[0], "b_val"))).toBe(false);
        expect(Boolean(col(read.rows[1], "b_val"))).toBe(true);
      });
    });

    describe("the catalogue against the server's own dictionary", () => {
      // See type-inventory.js: what the server lists must be catalogued or
      // knowingly left out, and every alias must be stored as its type.
      const types = typesFor(spec.dialect);
      const listSql = INVENTORY_SQL[product];
      const storedSql = STORED_TYPE_SQL[product];
      const SIZED = ["", "(10)"];
      let n = 0;
      const table = () => `inv_${++n}`;

      /** Creates a column of `decl` and reads back what the server stored; null when refused. */
      async function storedAs(decl) {
        for (const size of SIZED) {
          const tp = table();
          try {
            await pool.query(`CREATE TABLE ${tp} (c ${decl}${size})${spec.tableOptions || ""}`, {});
          } catch (err) {
            if (size) return { refused: err.message.split("\n")[0].slice(0, 120) };
            continue;
          }
          try {
            const { rows } = await pool.query(storedSql, { t: tp });
            return { stored: normalizeStored(Object.values(rows[0])[0]), declared: decl + size };
          } finally {
            await pool.query(`DROP TABLE ${tp}`, {}).catch(() => {});
          }
        }
        return { refused: "?" };
      }

      it.skipIf(!listSql)("lists no type the catalogue has not decided about", async () => {
        const config = await spec.start();
        const admin = new ManagedPool({ dialect: spec.dialect, ...config, ...(spec.inventoryLogin || {}) });
        let listed;
        try {
          const { rows } = await admin.query(listSql, {});
          listed = rows.map((r) => normalizeListed(product, Object.values(r)[0])).filter(Boolean);
        } finally {
          await admin.close();
        }
        expect(listed.length).toBeGreaterThan(10);
        const leftOut = LEFT_OUT[product] || {};
        const undecided = [...new Set(listed)].filter((name) => !resolveType(product, name) && !(name in leftOut));
        // Say what each one is, so the decision can be made from the failure.
        const report = [];
        for (const name of undecided) {
          const got = await storedAs(name);
          const target = got.stored && resolveType(product, got.stored);
          report.push(
            got.stored
              ? `${name}: a column type, stored as "${got.stored}"` +
                  (target ? ` = catalogue's ${target.name} — add as an alias?` : " — not catalogued")
              : `${name}: refused as a column (${got.refused}) — LEFT_OUT with a reason?`,
          );
        }
        expect(report).toEqual([]);
      });

      const aliasCases = Object.entries(types).flatMap(([name, type]) =>
        (type.aliases || []).map((alias) => [`${alias} is ${name}`, name, alias, type]),
      );
      it.skipIf(!storedSql || !aliasCases.length).for(aliasCases)("alias %s", async ([, name, alias, type], ctx) => {
        if (!has(type) || DECLARATION_OF[product]?.[name]) return ctx.skip();
        const canonical = await storedAs(name);
        const viaAlias = await storedAs(alias);
        expect(viaAlias.refused, `${alias} refused`).toBeUndefined();
        expect(viaAlias.stored).toBe(canonical.stored);
      });
    });

    describe("the column type catalogue", () => {
      // lib/sql/types.js is written from documentation, and documentation is
      // not the server. Every type it offers gets a column of its own here, so
      // a name that does not exist fails as a test rather than as an error in
      // somebody's flow.
      const types = typesFor(spec.dialect);

      // Types the server we test against does not have yet. Each one is real,
      // just newer than the container, so it stays in the catalogue.
      const NEWER_THAN_THE_CONTAINER = {};
      const skipped = NEWER_THAN_THE_CONTAINER[spec.dialect] || [];

      // MySQL's ENUM and SET are the only types whose declaration needs more
      // than a size.
      const DECLARATION = {
        mysql: { enum: "ENUM('a','b')", set: "SET('a','b')" },
        mariadb: { enum: "ENUM('a','b')", set: "SET('a','b')" },
        tidb: { enum: "ENUM('a','b')", set: "SET('a','b')" },
        vitess: { enum: "ENUM('a','b')", set: "SET('a','b')" },
        oceanbase: { enum: "ENUM('a','b')", set: "SET('a','b')" },
        firebird: { decfloat: "decfloat(34)" },
        clickhouse: {
          Decimal32: "Decimal32(2)",
          Decimal64: "Decimal64(2)",
          Decimal128: "Decimal128(2)",
          Decimal256: "Decimal256(2)",
          DateTime64: "DateTime64(3)",
          Time64: "Time64(3)",
          Enum8: "Enum8('a' = 1, 'b' = 2)",
          Enum16: "Enum16('a' = 1, 'b' = 2)",
          Enum: "Enum('a' = 1, 'b' = 2)",
          Array: "Array(Int32)",
          Tuple: "Tuple(Int32, String)",
          Map: "Map(String, Int32)",
          Variant: "Variant(Int32, String)",
          Nullable: "Nullable(Int32)",
          LowCardinality: "LowCardinality(String)",
          QBit: "QBit(Float32, 8)",
        },
        duckdb: {
          struct: "STRUCT(a INTEGER)",
          map: "MAP(VARCHAR, INTEGER)",
          union: "UNION(i INTEGER, s VARCHAR)",
          enum: "ENUM('a', 'b')",
          tuple: "TUPLE(INTEGER, VARCHAR)",
        },
      };

      function declarationFor(name) {
        const override = (DECLARATION[spec.dialect] || {})[name];
        if (override) return override;
        const type = types[name];
        if (type.args === "length") return `${name}(10)`;
        // Fractional-second precision is written inside the name on some
        // products (`time(3) with time zone`), so the bare type is the only
        // spelling that is portable — and precision is not what is under test.
        if (type.args === "precision" && type.category === "number") {
          return type.maxScale === undefined ? `${name}(10)` : `${name}(10,2)`;
        }
        return name;
      }

      const names = Object.keys(types).filter((name) => !skipped.includes(name));

      it(`names the ${names.length} catalogued types the server accepts, or those its version has`, async () => {
        const rejected = [];
        for (const name of names.filter((n) => has(types[n]))) {
          const table = `types_probe_${name.replace(/[^a-z0-9]/g, "_")}`;
          await pool.query(`DROP TABLE ${table}`, {}).catch(() => {});
          try {
            await pool.query(`CREATE TABLE ${table} (c ${declarationFor(name)})`, {});
          } catch (err) {
            rejected.push(`${name}: ${err.message}`);
          } finally {
            await pool.query(`DROP TABLE ${table}`, {}).catch(() => {});
          }
        }
        expect(rejected).toEqual([]);
      });

      if (skipped.length) {
        it.skip(`skips ${skipped.join(", ")} — newer than the container`, () => {});
      }

      if (spec.measureUndocumentedLimits) {
        // CockroachDB documents no maximum for STRING(n) or DECIMAL(p), so the
        // catalogue carries none. Rather than guess one, ask the server: if a
        // limit does exist, this is where it gets found, and the catalogue can
        // then record it as measured.
        async function largestAccepted(declaration, hi) {
          let low = 1;
          let high = hi;
          const accepts = async (n) => {
            const table = "types_limit_probe";
            await pool.query(`DROP TABLE ${table}`, {}).catch(() => {});
            try {
              await pool.query(`CREATE TABLE ${table} (c ${declaration(n)})`, {});
              return true;
            } catch {
              return false;
            } finally {
              await pool.query(`DROP TABLE ${table}`, {}).catch(() => {});
            }
          };
          if (await accepts(high)) return high;
          while (low < high) {
            const mid = Math.floor((low + high + 1) / 2);
            if (await accepts(mid)) low = mid;
            else high = mid - 1;
          }
          return low;
        }

        it("measures the limits nobody documented", async () => {
          const string = await largestAccepted((n) => `STRING(${n})`, 2 ** 31 - 1);
          const decimal = await largestAccepted((n) => `DECIMAL(${n})`, 2 ** 31 - 1);
          console.log(`measured on ${spec.name}: STRING(n) up to ${string}, DECIMAL(p) up to ${decimal}`);

          // The catalogue may only claim a limit it can back up with this.
          if (types.varchar.maxLength !== undefined) expect(types.varchar.maxLength).toBe(string);
          if (types.decimal.maxPrecision !== undefined) expect(types.decimal.maxPrecision).toBe(decimal);
          expect(string).toBeGreaterThan(0);
          expect(decimal).toBeGreaterThan(0);
        }, 120_000);

        it("asks the server where INT8 really stops", async () => {
          // The reference gives a symmetric range, one short of a Go int64 at
          // the bottom, and the catalogue follows it. Whether the server agrees
          // is not something documentation can settle.
          await pool.query("DROP TABLE int8_edge", {}).catch(() => {});
          await pool.query("CREATE TABLE int8_edge (v INT8)", {});
          try {
            const accepted = await pool
              .query("INSERT INTO int8_edge (v) VALUES (:v)", { v: "-9223372036854775808" })
              .then(() => true)
              .catch(() => false);

            expect(types.int8.min).toBe(accepted ? -9223372036854775808n : -9223372036854775807n);
          } finally {
            await pool.query("DROP TABLE int8_edge", {}).catch(() => {});
          }
        });
      }
    });

    describe("a value read back without loss", () => {
      const BIG = spec.bigintMax || "9223372036854775807";
      const DECIMAL = "1234567890123456789012345678.0123456789";
      /** Per product: the column to use, or null where the product has none. */
      const COLUMNS = {
        postgres: { big: "bigint", decimal: "numeric(38,10)", vector: null, binary: "bytea" },
        cockroachdb: { big: "int8", decimal: "decimal(38,10)", vector: "vector(3)", binary: "bytes" },
        mysql: { big: "bigint", decimal: "decimal(38,10)", vector: "vector(3)", binary: "varbinary(10)" },
        mariadb: { big: "bigint", decimal: "decimal(38,10)", vector: "vector(3)", binary: "varbinary(10)" },
        tidb: { big: "bigint", decimal: "decimal(38,10)", vector: "vector(3)", binary: "varbinary(10)" },
        vitess: { big: "bigint", decimal: "decimal(38,10)", vector: null, binary: "varbinary(10)" },
        oceanbase: { big: "bigint", decimal: "decimal(38,10)", vector: null, binary: "varbinary(10)" },
        yugabytedb: { big: "bigint", decimal: "numeric(38,10)", vector: null, binary: "bytea" },
        timescaledb: { big: "bigint", decimal: "numeric(38,10)", vector: null, binary: "bytea" },
        // No binary type at all; the vector type is float_vector.
        cratedb: {
          big: "bigint",
          decimal: "numeric(38,10)",
          vector: "float_vector(3)",
          vectorType: "float_vector",
          binary: null,
        },
        mssql: { big: "bigint", decimal: "decimal(38,10)", vector: "vector(3)", binary: "varbinary(10)" },
        oracle: {
          big: "number(19)",
          decimal: "number(38,10)",
          vector: "vector(3, float32)",
          binary: "raw(10)",
          clob: "clob",
        },
        sqlite: { big: "integer", decimal: null, vector: null, binary: "blob" },
        firebird: { big: "bigint", decimal: "numeric(38,10)", vector: null, binary: "varbinary(10)" },
        // No binary type: String holds bytes, but parameters are UTF-8 text (noBinary).
        clickhouse: { big: "Int64", decimal: "Decimal(38,10)", vector: null, binary: null },
        duckdb: { big: "bigint", decimal: "decimal(38,10)", vector: null, binary: "blob" },
        // NUMERIC is fixed at (38,9): no column holds the ten fractional digits.
        spanner: { big: "int64", decimal: null, vector: null, binary: "bytes(max)" },
      }[product];
      // Where the driver gives no way to read the value as it is stored. Pinned,
      // so a driver that starts allowing it is noticed.
      const LOSSY =
        {
          mssql: ["decimal", "vector"], // tedious computes a double; json/vector arrive as varchar
          mariadb: ["vector"], // the protocol reports VECTOR as plain binary
          tidb: ["vector"], // reported as LONGTEXT (type 251): nothing tells it from text
        }[product] || [];

      let n = 0;
      async function roundTrip(decl, value) {
        const tp = `rb${++n}`;
        await pool.query(`CREATE TABLE ${tp} (c ${decl})${spec.tableOptions || ""}`, {});
        try {
          await pool.query(`INSERT INTO ${tp} (c) VALUES (:v)`, { v: bindParam("v", value, decl, product) });
          const read = await pool.query(`SELECT c AS v FROM ${tp}`, {});
          return col(read.rows[0], "v");
        } finally {
          await pool.query(`DROP TABLE ${tp}`, {}).catch(() => {});
        }
      }

      it("keeps a BIGINT past 2^53 exactly, and a small one a number", async () => {
        expect(String(await roundTrip(COLUMNS.big, BIG))).toBe(BIG);
        expect(await roundTrip(COLUMNS.big, "42")).toBe(42);
      });

      it.skipIf(!COLUMNS.decimal)("keeps a 38-digit decimal exactly", async () => {
        const got = await roundTrip(COLUMNS.decimal, DECIMAL);
        if (LOSSY.includes("decimal")) expect(String(got)).not.toBe(DECIMAL);
        else expect(String(got)).toBe(DECIMAL);
      });

      it.skipIf(!COLUMNS.vector)("hands a vector over as an array of numbers", async (ctx) => {
        if (!has(typesFor(product)[COLUMNS.vectorType || "vector"])) return ctx.skip();
        const got = await roundTrip(COLUMNS.vector, [1, 2.5, -3]);
        if (LOSSY.includes("vector")) expect(Array.isArray(got)).toBe(false);
        else expect(got).toEqual([1, 2.5, -3]);
      });

      it.skipIf(!COLUMNS.binary)("hands binary data over as a Buffer", async () => {
        const got = await roundTrip(COLUMNS.binary, Buffer.from([0, 1, 255]));
        expect(Buffer.isBuffer(got)).toBe(true);
        expect(got.toString("hex")).toBe("0001ff");
      });

      it.skipIf(!COLUMNS.clob)("hands a CLOB over as text, not a stream object", async () => {
        expect(await roundTrip(COLUMNS.clob, "żółw")).toBe("żółw");
      });
    });

    describe("a value bound with a declared type", () => {
      // What the query node does with a parameter row whose type is set:
      // coerceParam against the connection's product, then the driver. The
      // column is of that very type, so a value our check lets through has to
      // be one the server stores — and stores as sent.
      const product = spec.dialect;
      const types = typesFor(product);
      const samples = SAMPLES[product] || {};

      it("has a sample for every catalogued type, and a type for every sample", () => {
        expect(Object.keys(types).filter((t) => !samples[t])).toEqual([]);
        expect(Object.keys(samples).filter((t) => !types[t])).toEqual([]);
      });

      const INT_TEXT = {
        postgres: "c::text",
        cockroachdb: "c::text",
        mysql: "CAST(c AS CHAR)",
        mariadb: "CAST(c AS CHAR)",
        tidb: "CAST(c AS CHAR)",
        vitess: "CAST(c AS CHAR)",
        oceanbase: "CAST(c AS CHAR)",
        yugabytedb: "c::text",
        timescaledb: "c::text",
        cratedb: "c::text",
        mssql: "CAST(c AS varchar(50))",
        oracle: "TO_CHAR(c)",
        sqlite: "CAST(c AS TEXT)",
        firebird: "CAST(c AS VARCHAR(50))",
        clickhouse: "toString(c)",
        duckdb: "CAST(c AS VARCHAR)",
        spanner: "CAST(c AS STRING)",
      };

      /** The catalogue's own limits, sent to the server: it must agree with them. */
      function boundaries(name, type) {
        const out = [];
        if (type.category === "integer" && type.min !== undefined) {
          for (const v of [type.min, type.max]) {
            out.push({ value: String(v), read: INT_TEXT[product], back: String(v), bound: true });
          }
          // MySQL's YEAR 0 reads back as 0000: only that it is accepted is asked.
          for (const v of type.alsoAllowed || []) out.push({ value: String(v), bound: true });
          if (type.unsignedMax !== undefined) {
            for (const v of [type.unsignedMin, type.unsignedMax]) {
              const decl = (UNSIGNED_OF[product] || {})[name] || `${name} unsigned`;
              out.push({ value: String(v), decl, read: INT_TEXT[product], back: String(v), bound: true });
            }
          }
        }
        if (type.category === "date" && (type.minDate || type.maxDate)) {
          // A column that rounds a fraction away is asked at full precision:
          // at precision 0 the last millisecond rounds past the end, and the
          // check rightly refuses it.
          const decl = type.roundsFraction ? `${name}(${type.maxPrecision})` : undefined;
          for (const iso of [type.minDate, type.maxDate].filter(Boolean)) {
            out.push({ value: new Date(iso), decl, bound: true });
          }
        }
        return out;
      }

      /**
       * Just past each limit, sent without our check: the server has to refuse
       * it, or the limit is narrower than the server's and the catalogue
       * refuses values the column would hold. SQLite has no limits to ask about.
       */
      function outside(type) {
        if (product === "sqlite") return [];
        const out = [];
        if (type.category === "integer" && type.min !== undefined) {
          out.push({ value: String(type.min - 1n), side: "min" }, { value: String(type.max + 1n), side: "max" });
        }
        if (type.category === "date") {
          if (type.minDate) out.push({ value: new Date(Date.parse(type.minDate) - 86_400_000), side: "min" });
          if (type.maxDate) out.push({ value: new Date(Date.parse(type.maxDate) + 86_400_000), side: "max" });
        }
        return out;
      }

      function columnFor(name, type, sample) {
        if (sample.decl) return sample.decl;
        if (type.args === "length") return `${name}(10)`;
        if (type.args === "precision" && type.category === "number") {
          return type.maxScale === undefined ? `${name}(10)` : `${name}(10,2)`;
        }
        return name;
      }

      function shown(value) {
        if (value instanceof Date) return value.toISOString();
        if (Buffer.isBuffer(value)) return `<${value.length} bytes>`;
        if (typeof value === "bigint") return `${value}n`;
        const text = JSON.stringify(value);
        return text.length > 40 ? `${text.slice(0, 37)}...` : text;
      }

      function normalise(value) {
        if (value === null || value === undefined) return value;
        if (Buffer.isBuffer(value) || value instanceof Uint8Array)
          return Buffer.from(value).toString("hex").toUpperCase();
        if (value instanceof Date) return value.toISOString();
        if (typeof value === "string") return value.trimEnd();
        if (typeof value === "object") return JSON.stringify(value);
        return String(value);
      }

      const cases = [];
      for (const [name, type] of Object.entries(types)) {
        for (const sample of [...(samples[name] || []), ...boundaries(name, type)]) {
          cases.push([`${name} ${sample.bound ? "limit " : ""}<- ${shown(sample.value)}`, name, type, sample]);
        }
      }

      const beyond = [];
      for (const [name, type] of Object.entries(types)) {
        for (const probe of outside(type)) beyond.push([`${name} refuses ${shown(probe.value)}`, name, type, probe]);
      }

      // A fresh table per case. Reusing one name across column types lets
      // MySQL's prepared statements keep the parameter type they were first
      // prepared against (a JSON value then arrives as CHARACTER SET binary).
      let tables = 0;
      const table = () => `tp${++tables}`;
      if (beyond.length) {
        it.for(beyond)("%s", async ([, name, type, { value, side }], ctx) => {
          if (!has(type)) return ctx.skip();
          const tp = table();
          await pool.query(`CREATE TABLE ${tp} (c ${columnFor(name, type, {})})${spec.tableOptions || ""}`, {});
          try {
            const insert = pool.query(`INSERT INTO ${tp} (c) VALUES (:v)`, { v: value });
            if ((spec.acceptsBeyond || []).includes(`${name}:${side}`)) {
              // The server takes more than its manual promises; the catalogue
              // keeps to the documented range. Pinned so the gap stays visible.
              await insert;
              return;
            }
            // A name wraps on both sides; `name:side` on that side only.
            const wraps = spec.wrapsOutOfRange || [];
            if (wraps.includes(name) || wraps.includes(`${name}:${side}`)) {
              // The server stores *something else* without a word: the
              // declared type's range check is the only thing standing between
              // a flow and a corrupted row. Pinned so a fix upstream is noticed.
              await insert;
              if (value instanceof Date) {
                // A date clamped to the column's end: a different instant.
                const read = await pool.query(`SELECT c AS r FROM ${tp}`, {});
                expect(new Date(col(read.rows[0], "r")).getTime()).not.toBe(value.getTime());
              } else {
                const read = await pool.query(`SELECT ${INT_TEXT[product]} AS r FROM ${tp}`, {});
                expect(col(read.rows[0], "r")).not.toBe(String(value));
              }
            } else {
              await expect(insert).rejects.toThrow();
            }
          } finally {
            await pool.query(`DROP TABLE ${tp}`, {}).catch(() => {});
          }
        });
      }

      it.for(cases)("%s", async ([, name, type, sample], ctx) => {
        if (!has(type)) return ctx.skip();
        // A limit this server's version does not have yet (MariaDB's TIMESTAMP
        // ended in 2038 before 11.5).
        if (sample.bound && sample.value instanceof Date && type.maxDate) {
          const ceiling = maxDateIn(type, serverVersion);
          if (sample.value.getTime() > Date.parse(ceiling)) return ctx.skip();
        }
        const column = columnFor(name, type, sample);
        const declared = sample.as || column;
        const tp = table();
        await pool.query(`CREATE TABLE ${tp} (c ${column})${spec.tableOptions || ""}`, {});
        try {
          const value = bindParam("v", sample.value, declared, product);
          await pool.query(`INSERT INTO ${tp} (c) VALUES (${sample.expr || ":v"})`, { v: value });
          const read = await pool.query(`SELECT ${sample.read || "c"} AS r FROM ${tp}`, {});
          expect(read.rows).toHaveLength(1);
          const got = normalise(col(read.rows[0], "r"));
          if (sample.back !== undefined) expect(got).toBe(sample.back);
          else if (sample.value !== null) expect(got).not.toBeNull();
        } finally {
          await pool.query(`DROP TABLE ${tp}`, {}).catch(() => {});
        }
      });

      // A double that happens to be whole: drivers that infer a type from the
      // JS value call 5e12 an integer and 1e30 a bigint it cannot be, and the
      // row is refused, declared float or not. Each approximate type takes
      // them all, declared and as a plain number.
      const APPROX_VALUES = [7, 7.5, 5e12, 1e30, -2e25, null];
      const approx = [];
      for (const [name, type] of Object.entries(types)) {
        if (type.category !== "number" || type.maxAbs === undefined || type.maxScale !== undefined) continue;
        for (const declared of [true, false]) {
          for (const value of APPROX_VALUES) {
            approx.push([`${name} ${declared ? "declared" : "plain"} <- ${shown(value)}`, name, type, value, declared]);
          }
        }
      }
      it.for(approx)("%s", async ([, name, type, value, declared], ctx) => {
        if (!has(type)) return ctx.skip();
        const tp = table();
        // ClickHouse refuses NULL into a column not declared Nullable (pinned in its own suite).
        const column = product === "clickhouse" ? `Nullable(${name})` : name;
        await pool.query(`CREATE TABLE ${tp} (c ${column})${spec.tableOptions || ""}`, {});
        try {
          const v = declared ? bindParam("v", value, name, product) : value;
          const insert = pool.query(`INSERT INTO ${tp} (c) VALUES (:v)`, { v });
          if (!declared && spec.plainRefused && spec.plainRefused(name, value)) {
            await expect(insert).rejects.toThrow();
            return;
          }
          await insert;
          const read = await pool.query(`SELECT c AS r FROM ${tp}`, {});
          expect(read.rows).toHaveLength(1);
          const got = col(read.rows[0], "r");
          if (value === null) {
            expect(got).toBeNull();
            return;
          }
          // bfloat16 keeps 8 bits of mantissa, the 32-bit types 24.
          const tolerance = /bfloat16/i.test(name) ? 1e-2 : type.maxAbs < 1e39 ? 1e-6 : 1e-15;
          expect(Math.abs(Number(got) - value)).toBeLessThanOrEqual(Math.abs(value) * tolerance);
        } finally {
          await pool.query(`DROP TABLE ${tp}`, {}).catch(() => {});
        }
      });
    });

    it("commits each statement on its own — no transaction spans two queries", async () => {
      await pool.query(clear, {});
      await pool.query(insert, { name: "committed", full: "committed", age: 1 });

      // A second pool is a second connection: it can only see what was committed.
      const other = new ManagedPool({
        dialect: spec.dialect,
        ...(await spec.start()),
        poolMax: 2,
      });
      try {
        const read = await other.query("SELECT name FROM users WHERE name = :name", {
          name: "committed",
        });
        expect(read.rows).toHaveLength(1);
      } finally {
        await other.close();
      }
    });

    it("stays usable after a statement the server rejects", async () => {
      await expect(pool.query("SELECT * FROM no_such_table_here", {})).rejects.toBeInstanceOf(DbError);

      const read = await pool.query("SELECT name FROM users", {});
      expect(Array.isArray(read.rows)).toBe(true);
    });

    // SQL Server runs a T-SQL batch as one request — a stored procedure body is
    // one — so only there is `a; b` a single statement (spec.batches).
    it.skipIf(spec.batches)("refuses two statements in one query and runs neither", async () => {
      await pool.query(clear, {});
      const one = "INSERT INTO users (name, full_name, age) VALUES ('multi-1', 'm', 1)";
      const two = "INSERT INTO users (name, full_name, age) VALUES ('multi-2', 'm', 2)";
      // No values: the case PostgreSQL's simple protocol used to run whole.
      await expect(pool.query(`${one}; ${two}`, {})).rejects.toBeInstanceOf(DbError);
      const { rows } = await pool.query("SELECT name FROM users", {});
      expect(rows).toHaveLength(0);
    });

    it("names the columns of a result, also when no row matched", async () => {
      await pool.query(clear, {});
      const empty = await pool.query("SELECT name, age FROM users WHERE name = :name", { name: "nobody" });
      expect(empty.rows).toHaveLength(0);
      expect(empty.columns.map((c) => c.name.toLowerCase())).toEqual(["name", "age"]);
      for (const c of empty.columns) expect(typeof c.type).toBe("string");

      const written = await pool.query(insert, { name: "cols", full: "c", age: 3 });
      expect(written.columns).toEqual([]);
    });

    it("binds undefined as null only when the connection says so", async () => {
      await pool.query(clear, {});
      await expect(pool.query(insert, { name: "u", full: undefined, age: 1 })).rejects.toBeInstanceOf(DbError);

      const lenient = refreshing(
        new ManagedPool({
          dialect: spec.dialect,
          ...(await spec.start()),
          poolMax: 2,
          undefinedAsNull: true,
        }),
      );
      try {
        await lenient.query(insert, { name: "u", full: undefined, age: 1 });
        const read = await lenient.query("SELECT full_name FROM users WHERE name = :name", {
          name: "u",
        });
        expect(col(read.rows[0], "full_name")).toBeNull();
      } finally {
        await lenient.close();
      }
    });

    it("closes without leaking sessions and refuses further work", async () => {
      const throwaway = new ManagedPool({
        dialect: spec.dialect,
        ...(await spec.start()),
        poolMax: 3,
      });
      await throwaway.query("SELECT name FROM users", {});
      await throwaway.close();

      expect(throwaway.state).toBe("closed");
      await expect(throwaway.query("SELECT name FROM users", {})).rejects.toBeInstanceOf(PoolClosedError);
    });

    describeResultSets(spec);
    describeOutputParams(spec);

    // The example a user imports first (Import → Examples → Quick Start),
    // deployed as real nodes against this server. SQLite's runs in
    // tests/nodes/examples.test.js, without a server.
    describe.skipIf(spec.dialect === "sqlite" || spec.dialect === "duckdb")("the Quick Start example, deployed", () => {
      const helper = require("node-red-node-test-helper");
      const connectionNode = require("../../nodes/connection.js");
      const queryNode = require("../../nodes/query.js");
      const file = join(import.meta.dirname, "../../examples/Quick Start", `${PRODUCTS[product].label}.json`);
      const nodes = JSON.parse(readFileSync(file, "utf8"));
      const byName = (name) => nodes.find((n) => n.type === "fromcubes-db-query" && n.name === name);
      // Off its tab, wired to the helper — and without x/y, or Node-RED skips it.
      const pick = (node) => {
        const copy = { ...node, wires: [["out"]] };
        delete copy.z;
        delete copy.x;
        delete copy.y;
        return copy;
      };

      beforeAll(async () => {
        helper.init(require.resolve("node-red"));
        await helper.startServer();
      });
      afterAll(async () => {
        await helper.unload();
        await helper.stopServer();
      });

      function run(id, msg) {
        return new Promise((resolve, reject) => {
          const node = helper.getNode(id);
          const out = helper.getNode("out");
          const done = (m) => {
            out.removeListener("input", done);
            resolve(m);
          };
          out.on("input", done);
          node.error = (err) => {
            out.removeListener("input", done);
            reject(err instanceof Error ? err : new Error(String(err)));
          };
          node.receive(msg);
        });
      }

      it("creates its table twice over, inserts, reads back, refuses text as a reading, clears", async () => {
        const config = await spec.start();
        const conn = nodes.find((n) => n.type === "fromcubes-db-connection");
        // Where this suite's server is; the rest exactly as the file has it.
        const live = spec.liveFields
          ? { ...conn, ...spec.liveFields(config) }
          : { ...conn, host: config.host, port: config.port, database: config.database };
        const parts = ["create table", "insert", "latest 10", "clear table"].map(byName);
        if (byName("refresh")) parts.push(byName("refresh"));
        await helper.load([connectionNode, queryNode], [live, ...parts.map(pick), { id: "out", type: "helper" }], {
          [conn.id]: { user: config.user, password: config.password || "" },
        });
        const [create, insert, select, clear] = parts;
        // CrateDB's flow refreshes the table between a write and the next read.
        const refresh = byName("refresh");
        const settle = async () => {
          if (refresh) await run(refresh.id, {});
        };
        const sample = JSON.parse(nodes.find((n) => n.name === "insert a row").payload);

        await run(create.id, {});
        await run(create.id, {}); // every deploy runs it again
        await run(clear.id, {});
        await run(insert.id, { payload: sample });
        await settle();
        let { payload: rows } = await run(select.id, {});
        expect(rows).toHaveLength(1);
        expect(Object.keys(rows[0]).sort()).toEqual(["created_at", "id", "note", "reading"]);
        expect([rows[0].note, rows[0].reading]).toEqual([sample.note, sample.reading]);
        expect(rows[0].created_at).toBeInstanceOf(Date);
        // Written just now — a created_at default that is not UTC shows here.
        expect(Math.abs(rows[0].created_at.getTime() - Date.now())).toBeLessThan(5 * 60_000);

        await expect(run(insert.id, { payload: { note: "x", reading: "abc" } })).rejects.toThrow(/:reading/);

        await run(clear.id, {});
        await settle();
        ({ payload: rows } = await run(select.id, {}));
        expect(rows).toEqual([]);
      });
    });
  });
}
