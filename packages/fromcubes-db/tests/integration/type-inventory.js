/**
 * The server's own word on its types — how the catalogue in lib/sql/types.js
 * is checked during development. Nothing here ships: the package carries only
 * the catalogue, written from each product's documentation.
 *
 * The contract proves three things with it, on every server it runs against:
 *
 *  1. Every catalogued type exists — it creates a column of each (in
 *     contract.js, "the column type catalogue").
 *  2. Every type the server LISTS is catalogued, or named in LEFT_OUT below
 *     with the reason. A newer image bringing a new type fails until someone
 *     decides about it — from the documentation.
 *  3. Every alias in the catalogue is the type it claims to be: a column
 *     declared with the alias and one declared with the canonical name are
 *     stored as the same type, read back from the server's own dictionary.
 *
 * TiDB has no HELP tables (measured: mysql.help_category does not exist) and
 * no other list of its types, so for it (2) rests on its reference; (1) and
 * (3) still run.
 *
 * SQLite has neither a type list nor stored types (any name is accepted and
 * mapped to one of five affinities), so only (1) applies there.
 */

/** One row per type the server knows, column `name`. Some need an admin login (`inventoryLogin` in the suite). */
export const INVENTORY_SQL = {
  // Base, range and multirange types of pg_catalog; arrays and pseudo-types
  // are not column types of their own.
  postgres: `SELECT DISTINCT format_type(t.oid, NULL) AS name
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'pg_catalog' AND t.typtype IN ('b', 'r', 'm') AND t.typcategory <> 'A'`,
  cockroachdb: `SELECT DISTINCT format_type(t.oid, NULL) AS name
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'pg_catalog' AND t.typtype IN ('b', 'r', 'm') AND t.typcategory <> 'A'`,
  yugabytedb: `SELECT DISTINCT format_type(t.oid, NULL) AS name
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'pg_catalog' AND t.typtype IN ('b', 'r', 'm') AND t.typcategory <> 'A'`,
  // The extension's own types live in its _timescaledb_* schemas, not here.
  timescaledb: `SELECT DISTINCT format_type(t.oid, NULL) AS name
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'pg_catalog' AND t.typtype IN ('b', 'r', 'm') AND t.typcategory <> 'A'`,
  // pg_type here lists only what CrateDB maps to PostgreSQL's OIDs: its own
  // byte, ip, geo_shape and float_vector are missing from it (measured).
  cratedb: `SELECT DISTINCT format_type(t.oid, NULL) AS name
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'pg_catalog' AND t.typtype IN ('b', 'r', 'm') AND t.typcategory <> 'A'`,
  // MySQL and MariaDB keep no type table; their HELP tables hold one topic per
  // type (root only). The topics are prose titles, hence `topic` below.
  mysql: `SELECT t.name AS name FROM mysql.help_topic t
    JOIN mysql.help_category c ON c.help_category_id = t.help_category_id
    WHERE c.name = 'Data Types'`,
  mariadb: `SELECT t.name AS name FROM mysql.help_topic t
    JOIN mysql.help_category c ON c.help_category_id = t.help_category_id
    WHERE c.name = 'Data Types'`,
  // vtgate passes it through to the MySQL behind it (measured).
  vitess: `SELECT t.name AS name FROM mysql.help_topic t
    JOIN mysql.help_category c ON c.help_category_id = t.help_category_id
    WHERE c.name = 'Data Types'`,
  mssql: "SELECT name FROM sys.types WHERE is_user_defined = 0",
  // Built-in types have no owner; DBA view, so a DBA login.
  oracle: "SELECT type_name AS name FROM dba_types WHERE owner IS NULL",
  // The storage types of RDB$FIELDS.RDB$FIELD_TYPE, by their internal names
  // (TEXT, VARYING, INT64 …); FB_INTERNAL below spells them as SQL does.
  firebird: "SELECT TRIM(RDB$TYPE_NAME) AS name FROM RDB$TYPES WHERE RDB$FIELD_NAME = 'RDB$FIELD_TYPE'",
  // Every type family, aliases included (alias_to): the server's whole list.
  clickhouse: "SELECT name FROM system.data_type_families",
  // Every built-in type name, aliases included (listed once per attached database).
  duckdb: "SELECT DISTINCT type_name AS name FROM duckdb_types() WHERE internal",
};

/** The type a column `c` of table `:t` was stored as, by the server's dictionary. */
export const STORED_TYPE_SQL = {
  postgres: `SELECT format_type(a.atttypid, NULL) AS name FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid WHERE c.relname = :t AND a.attname = 'c'`,
  cockroachdb: `SELECT format_type(a.atttypid, NULL) AS name FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid WHERE c.relname = :t AND a.attname = 'c'`,
  mysql: `SELECT DATA_TYPE AS name FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :t AND COLUMN_NAME = 'c'`,
  mariadb: `SELECT DATA_TYPE AS name FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :t AND COLUMN_NAME = 'c'`,
  yugabytedb: `SELECT format_type(a.atttypid, NULL) AS name FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid WHERE c.relname = :t AND a.attname = 'c'`,
  timescaledb: `SELECT format_type(a.atttypid, NULL) AS name FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid WHERE c.relname = :t AND a.attname = 'c'`,
  tidb: `SELECT DATA_TYPE AS name FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :t AND COLUMN_NAME = 'c'`,
  oceanbase: `SELECT DATA_TYPE AS name FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :t AND COLUMN_NAME = 'c'`,
  vitess: `SELECT DATA_TYPE AS name FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :t AND COLUMN_NAME = 'c'`,
  cratedb: `SELECT data_type AS name FROM information_schema.columns
    WHERE table_schema = CURRENT_SCHEMA AND table_name = :t AND column_name = 'c'`,
  mssql: `SELECT t.name AS name FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id
    WHERE c.object_id = OBJECT_ID(:t) AND c.name = 'c'`,
  oracle: "SELECT data_type AS name FROM user_tab_columns WHERE table_name = UPPER(:t) AND column_name = 'C'",
  // Storage type, plus what tells apart types sharing one: the sub-type
  // (NUMERIC 1 / DECIMAL 2, BLOB 0 binary / 1 text) and the character set
  // (CHAR vs NCHAR vs BINARY are all TEXT).
  // Aliased `stored`, not `name`: in ClickHouse an alias is visible in WHERE and would shadow the column.
  clickhouse:
    "SELECT type AS stored FROM system.columns WHERE database = currentDatabase() AND table = :t AND name = 'c'",
  duckdb: "SELECT data_type AS name FROM information_schema.columns WHERE table_name = :t AND column_name = 'c'",
  firebird: `SELECT TRIM(t.RDB$TYPE_NAME)
      || CASE WHEN f.RDB$FIELD_TYPE IN (7, 8, 16, 26, 261) AND COALESCE(f.RDB$FIELD_SUB_TYPE, 0) <> 0
              THEN ' SUB_TYPE ' || f.RDB$FIELD_SUB_TYPE ELSE '' END
      || CASE WHEN f.RDB$FIELD_TYPE IN (14, 37) THEN ' ' || TRIM(cs.RDB$CHARACTER_SET_NAME) ELSE '' END AS name
    FROM RDB$RELATION_FIELDS rf
    JOIN RDB$FIELDS f ON f.RDB$FIELD_NAME = rf.RDB$FIELD_SOURCE
    JOIN RDB$TYPES t ON t.RDB$FIELD_NAME = 'RDB$FIELD_TYPE' AND t.RDB$TYPE = f.RDB$FIELD_TYPE
    LEFT JOIN RDB$CHARACTER_SETS cs ON cs.RDB$CHARACTER_SET_ID = f.RDB$CHARACTER_SET_ID
    WHERE rf.RDB$RELATION_NAME = UPPER(CAST(:t AS VARCHAR(63))) AND rf.RDB$FIELD_NAME = 'C'`,
};

/** Firebird's internal storage-type names, as the catalogue spells the type. */
const FB_INTERNAL = {
  text: "char",
  varying: "varchar",
  short: "smallint",
  long: "integer",
  int64: "bigint",
  int128: "int128",
  float: "float",
  double: "double precision",
  "decfloat(16)": "decfloat",
  "decfloat(34)": "decfloat",
  date: "date",
  time: "time",
  timestamp: "timestamp",
  "time with time zone": "time with time zone",
  "timestamp with time zone": "timestamp with time zone",
  boolean: "boolean",
  blob: "blob",
};

/** A listed name as the catalogue would spell it; null for a HELP topic that is not a type. */
export function normalizeListed(product, raw) {
  let name = String(raw).trim().toLowerCase().replace(/\s+/g, " ");
  if (["mysql", "mariadb", "tidb", "vitess", "oceanbase"].includes(product)) {
    name = name.replace(/ data type$/, "");
    // Topics about types rather than types: "Numeric Data Types", "DEC, NUMERIC, FIXED".
    if (/[,]|data types|overview|faq|accuracy|storage requirements/.test(name)) return null;
  }
  if (product === "firebird" && FB_INTERNAL[name]) return FB_INTERNAL[name];
  // `BIGINT UNSIGNED` is listed as a family of its own; the declaration parser
  // reads it as BIGINT with the unsigned modifier, and so does the catalogue.
  if (product === "clickhouse") name = name.replace(/ (?:un)?signed$/, "");
  return name;
}

/** A stored type in comparable form: `TIMESTAMP(6) WITH TIME ZONE` → `timestamp with time zone`. */
export function normalizeStored(raw) {
  return String(raw)
    .trim()
    .toLowerCase()
    .replace(/\(\d+(?:,\s*\d+)?\)/g, "")
    .replace(/\s+/g, " ");
}

const SYSTEM = "system catalogue type — describes the database itself, not data a flow stores";
const PG_LEFT_OUT = {
  '"char"': "PostgreSQL's internal one-byte type, used in its own catalogues; a flow wants char(n)",
  aclitem: SYSTEM,
  cid: SYSTEM,
  gtsvector: "internal storage of a GiST index over tsvector",
  name: "63-byte identifier type of the system catalogues",
  oid: SYSTEM,
  oid8: SYSTEM,
  pg_brin_bloom_summary: SYSTEM,
  pg_brin_minmax_multi_summary: SYSTEM,
  pg_dependencies: SYSTEM,
  pg_mcv_list: SYSTEM,
  pg_ndistinct: SYSTEM,
  pg_node_tree: SYSTEM,
  pg_snapshot: "transaction snapshot — server internals",
  txid_snapshot: "transaction snapshot — server internals (deprecated name of pg_snapshot)",
  refcursor: "a cursor handle for PL/pgSQL, not stored data",
  tid: "physical row address, changes on every update",
  xid: "transaction id — server internals",
  xid8: "transaction id — server internals",
};
for (const reg of [
  "regclass",
  "regcollation",
  "regconfig",
  "regdatabase",
  "regdictionary",
  "regnamespace",
  "regoper",
  "regoperator",
  "regproc",
  "regprocedure",
  "regrole",
  "regtype",
]) {
  PG_LEFT_OUT[reg] = "object identifier alias (reg*) — names a database object, not data";
}

/**
 * Listed by the server, deliberately not in the catalogue. Every entry needs
 * its reason; "not a column type" ones were measured (the suite tries them).
 */
export const LEFT_OUT = {
  clickhouse: {
    // Each measured on 26.11 as a column of its own.
    aggregatefunction: "holds the state of an aggregation, written by -State functions, not a value from a flow",
    simpleaggregatefunction:
      "SimpleAggregateFunction(f, T) holds T: declare the parameter as T — a declaration cannot name the function",
    nested: "flattened into one Array column per field (n.a, n.b) when the table is created: bind those",
    object: "Object('json'), the deprecated first JSON type — listed by older servers, refused as a column; use JSON",
    nothing: "refused as a column: 'cannot be used in tables' (the type of a bare NULL)",
    dynamic:
      "a {name:Type} parameter in VALUES is stored as its own text, '{p1:Nullable(String)}' — no value can be bound",
  },
  duckdb: {
    // Measured on 2.0 as a column of its own.
    list: "declared as T[] (INTEGER[]), which names the element type, not a type of its own; an auto parameter binds an array",
    array: "declared as T[n] (INTEGER[3]) — as list",
    null: "the type of a bare NULL; refused as a column",
    type: "a type as a value; refused as a column ('A table cannot be created with a TYPE column')",
    parquet_variant: "the Parquet reader's internal variant encoding — the column type is VARIANT",
  },
  firebird: {
    quad: "storage of a BLOB or ARRAY id — not declarable as a column (the manual's 'QUAD' is internal)",
    cstring: "null-terminated text for external functions (UDF) only, not a column type",
    blob_id: "id of a BLOB, used by the engine internally — not a column type",
  },
  postgres: PG_LEFT_OUT,
  cockroachdb: {
    ...Object.fromEntries(['"char"', "aclitem", "name", "oid", "refcursor"].map((n) => [n, PG_LEFT_OUT[n]])),
    ...Object.fromEntries(
      ["regclass", "regnamespace", "regproc", "regprocedure", "regrole", "regtype"].map((n) => [n, PG_LEFT_OUT[n]]),
    ),
    jsonpath: "listed for PostgreSQL compatibility, refused as a column type (measured)",
    unknown: "the type of an untyped literal, not a column type",
  },
  mysql: {
    auto_increment: "a column attribute, not a type",
  },
  vitess: {
    auto_increment: "a column attribute, not a type",
  },
  mariadb: {
    auto_increment: "a column attribute, not a type",
    serial: "shorthand for BIGINT UNSIGNED NOT NULL AUTO_INCREMENT UNIQUE — declare bigint",
    // Oracle compatibility: types only under sql_mode=ORACLE, refused in the
    // default mode a connection runs in (measured).
    clob: "sql_mode=ORACLE only",
    number: "sql_mode=ORACLE only",
    raw: "sql_mode=ORACLE only",
    varchar2: "sql_mode=ORACLE only",
    row: "a PL/SQL variable type (sql_mode=ORACLE), not a column type",
    "row type of": "a stored-procedure variable declaration, not a column type",
    "type of": "a stored-procedure variable declaration, not a column type",
    // HELP topics that name no type at all.
    "character set and collation overview": "help topic, not a type",
    "character sets and collations": "help topic, not a type",
    "coordinated universal time": "help topic, not a type",
    "internationalization and localization": "help topic, not a type",
    "locales plugin": "help topic, not a type",
    "long and long varchar": "help topic, not a type",
    "null values": "help topic, not a type",
    "server locale": "help topic, not a type",
    "set character set": "help topic, not a type",
    "set names": "help topic, not a type",
    "setting character sets and collations": "help topic, not a type",
    "setting the language for error messages": "help topic, not a type",
    "supported character sets and collations": "help topic, not a type",
    "time zones": "help topic, not a type",
    unicode: "help topic, not a type",
  },
  yugabytedb: PG_LEFT_OUT,
  timescaledb: PG_LEFT_OUT,
  cratedb: {
    ...Object.fromEntries(["regclass", "regproc", "regtype"].map((n) => [n, PG_LEFT_OUT[n]])),
    interval: "refused as a column: 'Type `interval` does not support storage' (measured)",
    "time with time zone": "refused as a column: 'does not support storage' (measured)",
    geo_point:
      "a column type, but no bound value reaches it over the PostgreSQL protocol — WKT text, an array and a cast all fail with 'illegal syntax' (measured); only a literal in the SQL does",
  },
  mssql: {},
  oracle: {
    // Dictionary spellings of catalogued types, which SQL never accepts as written.
    "time with tz": "dictionary name of TIME WITH TIME ZONE, which is not a column type (measured)",
    "timestamp with tz": "dictionary name of TIMESTAMP WITH TIME ZONE (catalogued)",
    "timestamp with local tz": "dictionary name of TIMESTAMP WITH LOCAL TIME ZONE (catalogued)",
    time: "internal; refused as a column type (ORA-03060, measured)",
    // Internal and PL/SQL-only types: refused in a column definition (measured).
    "binary rowid": "internal",
    canonical: "internal",
    cfile: "internal",
    "contiguous array": "internal",
    "lob pointer": "internal",
    "named collection": "user-defined collection types, not one built-in type",
    "named object": "user-defined object types, not one built-in type",
    octet: "internal",
    oid: "internal",
    pointer: "internal",
    ref: "REF to a user-defined object type — needs that type",
    table: "nested-table collections — needs a user-defined type",
    "varying array": "VARRAY collections — needs a user-defined type",
    "pl/sql binary integer": "PL/SQL only",
    "pl/sql collection": "PL/SQL only",
    "pl/sql long": "PL/SQL only",
    "pl/sql long raw": "PL/SQL only",
    "pl/sql natural": "PL/SQL only",
    "pl/sql naturaln": "PL/SQL only",
    "pl/sql pls integer": "PL/SQL only",
    "pl/sql positive": "PL/SQL only",
    "pl/sql positiven": "PL/SQL only",
    "pl/sql record": "PL/SQL only",
    "pl/sql ref cursor": "PL/SQL only",
    "pl/sql rowid": "PL/SQL only",
    "pl/sql string": "PL/SQL only",
    "signed binary integer(8)": "internal",
    "signed binary integer(16)": "internal",
    "signed binary integer(32)": "internal",
    "unsigned binary integer(8)": "internal",
    "unsigned binary integer(16)": "internal",
    "unsigned binary integer(32)": "internal",
  },
};
