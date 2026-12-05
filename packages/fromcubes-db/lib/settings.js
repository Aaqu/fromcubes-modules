"use strict";

const { resolveDatabase } = require("./sqlite-files");
const { ParameterError } = require("./errors");
const { byDatabase } = require("./sql/dialect");

/**
 * Per-dialect connection settings.
 *
 * Every database wants different things — a Postgres SSL mode, a SQL Server
 * instance name, an Oracle connect descriptor. Hiding them all behind one
 * "advanced JSON" box means the user has to know each driver's config shape by
 * heart. Here each dialect declares its own fields, the editor shows only the
 * ones that apply, and this module turns them into driver configuration.
 *
 * FIELDS describes the same fields the dialog in nodes/connection.html shows,
 * keyed by engine. Products that share an engine share its fields until one of
 * them declares its own.
 */

const FIELDS = {
  postgres: [
    {
      key: "pgSsl",
      label: "SSL",
      type: "select",
      default: "disable",
      options: [
        ["disable", "off"],
        ["require", "require (no certificate check)"],
        ["verify-ca", "verify CA"],
        ["verify-full", "verify CA and hostname"],
      ],
    },
    { key: "pgCa", label: "CA certificate", type: "text", default: "", dependsOn: "pgSsl" },
    { key: "pgSchema", label: "Schema", type: "text", default: "", placeholder: "public" },
    {
      key: "appName",
      label: "Application name",
      type: "text",
      default: "",
      placeholder: "node-red",
    },
  ],
  mysql: [
    { key: "mySsl", label: "SSL", type: "checkbox", default: false },
    {
      key: "mySslVerify",
      label: "Verify certificate",
      type: "checkbox",
      default: true,
      dependsOn: "mySsl",
    },
    { key: "myPublicKey", label: "Allow public key retrieval", type: "checkbox", default: false },
    { key: "myCharset", label: "Charset", type: "text", default: "", placeholder: "utf8mb4" },
    { key: "myTimezone", label: "Timezone", type: "text", default: "", placeholder: "Z (UTC)" },
  ],
  mssql: [
    { key: "msEncrypt", label: "Encrypt", type: "checkbox", default: true },
    { key: "msTrustCert", label: "Trust server certificate", type: "checkbox", default: false },
    {
      key: "msInstance",
      label: "Instance name",
      type: "text",
      default: "",
      placeholder: "SQLEXPRESS",
    },
    { key: "msDomain", label: "Domain (NTLM)", type: "text", default: "" },
    {
      key: "appName",
      label: "Application name",
      type: "text",
      default: "",
      placeholder: "node-red",
    },
  ],
  sqlite: [
    {
      key: "sqliteFile",
      label: "Database file",
      type: "text",
      default: "",
      placeholder: "sensors or :memory:",
    },
    { key: "sqliteReadOnly", label: "Read only", type: "checkbox", default: false },
    { key: "sqliteWal", label: "WAL journal", type: "checkbox", default: true },
    { key: "sqliteForeignKeys", label: "Enforce foreign keys", type: "checkbox", default: true },
    { key: "sqliteBusyTimeoutMs", label: "Busy timeout", type: "text", default: 5000 },
  ],
  firebird: [{ key: "fbRole", label: "Role", type: "text", default: "", placeholder: "none" }],
  clickhouse: [{ key: "chTls", label: "HTTPS", type: "checkbox", default: false }],
  duckdb: [
    {
      key: "duckdbFile",
      label: "Database file",
      type: "text",
      default: "",
      placeholder: "analytics or :memory:",
    },
    { key: "duckdbReadOnly", label: "Read only", type: "checkbox", default: false },
  ],
  spanner: [
    { key: "spannerProject", label: "Project", type: "text", default: "", placeholder: "my-project" },
    { key: "spannerInstance", label: "Instance", type: "text", default: "", placeholder: "my-instance" },
    { key: "spannerDatabase", label: "Database", type: "text", default: "", placeholder: "my-database" },
    {
      key: "spannerEmulatorHost",
      label: "Emulator host",
      type: "text",
      default: "",
      placeholder: "localhost:9010 — empty for Google Cloud",
    },
  ],
  oracle: [
    {
      key: "oraMode",
      label: "Connect using",
      type: "select",
      default: "easy",
      options: [
        ["easy", "host, port and service name"],
        ["descriptor", "full connect string / TNS alias"],
      ],
    },
    {
      key: "oraConnectString",
      label: "Connect string",
      type: "text",
      default: "",
      placeholder: "host:1521/FREEPDB1",
      dependsOn: "oraMode",
    },
    {
      key: "oraIdentifier",
      label: "Identifier is",
      type: "select",
      default: "service",
      options: [
        ["service", "service name"],
        ["sid", "SID"],
      ],
    },
  ],
};

const APP_NAME = "fromcubes-db";

function truthy(value) {
  return value === true || value === "true";
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function postgres(config) {
  const driver = {};
  const options = {};

  const mode = config.pgSsl || "disable";
  if (mode !== "disable") {
    const ca = text(config.pgCa);
    options.ssl = {
      rejectUnauthorized: mode !== "require",
      // verify-full is the default once a CA is checked; pg only skips the
      // hostname check when explicitly told to.
      ...(mode === "verify-ca" ? { checkServerIdentity: () => undefined } : {}),
      ...(ca ? { ca } : {}),
    };
  }

  const schema = text(config.pgSchema);
  // libpq-style startup options; the driver forwards them verbatim.
  if (schema) options.options = `-c search_path=${schema}`;

  options.application_name = text(config.appName) || APP_NAME;

  driver.options = options;
  return driver;
}

function mysql(config) {
  const options = {};

  if (truthy(config.mySsl)) {
    options.ssl = { rejectUnauthorized: config.mySslVerify !== false };
  }
  // MySQL 8+ logs in with caching_sha2_password; without TLS the driver needs
  // the server's RSA key, and mysql2 3.26 no longer fetches it unless told to —
  // a key fetched in clear text can be swapped by anyone on the path.
  if (truthy(config.myPublicKey)) options.allowPublicKeyRetrieval = true;
  const charset = text(config.myCharset);
  if (charset) options.charset = charset;

  const timezone = text(config.myTimezone);
  if (timezone) options.timezone = timezone;

  return { options };
}

function mssql(config) {
  const nested = {
    encrypt: config.msEncrypt !== false,
    trustServerCertificate: truthy(config.msTrustCert),
    appName: text(config.appName) || APP_NAME,
  };

  const instance = text(config.msInstance);
  if (instance) nested.instanceName = instance;

  const options = { options: nested };

  const domain = text(config.msDomain);
  if (domain) options.domain = domain;

  return { options };
}

function oracle(config) {
  if (config.oraMode === "descriptor") {
    const connectString = text(config.oraConnectString);
    if (!connectString) {
      throw new ParameterError("Oracle connect string is required in descriptor mode", {
        dialect: "oracle",
      });
    }
    return { connectString };
  }

  const host = text(config.host);
  const port = config.port || 1521;
  const identifier = text(config.database);
  if (!host || !identifier) {
    throw new ParameterError("Oracle needs a host and a service name (or SID)", {
      dialect: "oracle",
    });
  }

  // Easy Connect uses "/" for a service name and ":" for a SID.
  const separator = config.oraIdentifier === "sid" ? ":" : "/";
  return { connectString: `${host}:${port}${separator}${identifier}` };
}

/**
 * The dialog names a database, not a file: `sensors` is
 * `<userDir>/fromcubes-db/sensors.db` (see lib/sqlite-files.js).
 */
function sqlite(config, context = {}) {
  const name = text(config.sqliteFile) || text(config.database);
  if (!name) {
    throw new ParameterError("SQLite needs a database name (or :memory:)", { dialect: "sqlite" });
  }
  const { file, directory } = resolveDatabase(name, context.userDir);

  const busy = Number(config.sqliteBusyTimeoutMs);

  return {
    file,
    directory,
    readOnly: truthy(config.sqliteReadOnly),
    // The checkboxes default to on, so only an explicit false turns them off.
    wal: config.sqliteWal !== false && config.sqliteWal !== "false",
    foreignKeys: config.sqliteForeignKeys !== false && config.sqliteForeignKeys !== "false",
    busyTimeoutMs: Number.isFinite(busy) && busy >= 0 ? busy : 5000,
    options: {},
  };
}

// Keyed by engine and read through byDatabase, so MariaDB or CockroachDB can
// take over its own builder later without every caller learning about it.
/** The database is a path or an alias on the server, as Firebird's own tools take it. */
function firebird(config) {
  const role = text(config.fbRole);
  return role ? { role } : {};
}

/** HTTP interface; HTTPS when asked (port 8443 by convention). */
function clickhouse(config) {
  return config.chTls ? { tls: true } : {};
}

/**
 * A name in <userDir>/fromcubes-db, like SQLite: `analytics` is
 * `analytics.duckdb` (see lib/sqlite-files.js).
 */
function duckdb(config, context = {}) {
  const name = text(config.duckdbFile) || text(config.database);
  if (!name) {
    throw new ParameterError("DuckDB needs a database name (or :memory:)", { dialect: "duckdb" });
  }
  const { file, directory } = resolveDatabase(name, context.userDir, "duckdb");
  return { file, directory, readOnly: truthy(config.duckdbReadOnly), options: {} };
}

/**
 * Project, instance and database name a Spanner database; the emulator's
 * address replaces Google Cloud's (and its credentials) when it is set. The
 * service-account key is a credential, added by the connection node.
 */
function spanner(config) {
  const need = (key, label) => {
    const value = text(config[key]);
    if (!value) throw new ParameterError(`Spanner needs a ${label}`, { dialect: "spanner" });
    return value;
  };
  return {
    projectId: need("spannerProject", "project id"),
    instance: need("spannerInstance", "instance id"),
    database: text(config.spannerDatabase) || need("database", "database id"),
    emulatorHost: text(config.spannerEmulatorHost) || undefined,
    options: {},
  };
}

const BUILDERS = { postgres, mysql, mssql, oracle, sqlite, firebird, clickhouse, duckdb, spanner };

/**
 * Turns the dialect-specific dialog fields into driver configuration.
 * Anything the user typed into Advanced JSON is merged last and wins, so the
 * escape hatch stays open for options no field covers.
 *
 * @param {string} dialect
 * @param {Record<string, unknown>} config  the node's configuration
 * @param {Record<string, unknown>} [advanced]  parsed Advanced JSON
 * @param {{ userDir?: string }} [context]  where Node-RED keeps its files (SQLite)
 */
function driverConfigFor(dialect, config, advanced, context = {}) {
  const build = byDatabase(BUILDERS, dialect);
  if (!build) throw new ParameterError(`Unknown dialect: ${dialect}`);

  const base = build(config, context);
  if (!advanced || Object.keys(advanced).length === 0) return base;

  // Advanced JSON *is* driver configuration — the same shape each driver's own
  // documentation uses. It merges key by key, so adding one option does not
  // discard what the dialog set.
  return { ...base, options: mergeOptions(base.options, advanced) };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Merges one level deep, but only where both sides are plain objects.
 * `options.options` is a libpq string on Postgres and a settings object on SQL
 * Server — spreading the string would turn it into a map of characters.
 */
function mergeOptions(base, extra) {
  if (!isPlainObject(base)) return extra;
  if (!isPlainObject(extra)) return extra === undefined ? base : extra;

  const out = { ...base };
  for (const key of Object.keys(extra)) {
    const left = base[key];
    const right = extra[key];
    out[key] = isPlainObject(left) && isPlainObject(right) ? { ...left, ...right } : right;
  }
  return out;
}

module.exports = { driverConfigFor, FIELDS, APP_NAME };
