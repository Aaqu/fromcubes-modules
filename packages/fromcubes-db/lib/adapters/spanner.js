"use strict";

const {
  DbError,
  ConnectionError,
  QueryError,
  TimeoutError,
  ParameterError,
  UniqueViolationError,
  ForeignKeyViolationError,
  NotNullViolationError,
  CheckViolationError,
} = require("../errors");

const { Bound } = require("../bound");
const { exactNumber, column } = require("./read");
const { utcWallClock } = require("./time");

const DIALECT = "spanner";

// The client library loads a few hundred protobuf definitions; nobody without
// a Spanner connection should pay for that at Node-RED start.
let driver = null;
function loadDriver() {
  if (!driver) {
    const { Spanner } = require("@google-cloud/spanner");
    // google-gax is the client's own dependency, not ours: resolved from where
    // the client lives, so it is the very copy the client uses.
    const from = require("node:path").dirname(require.resolve("@google-cloud/spanner"));
    const { grpc, googleAuthLibrary } = require(require.resolve("google-gax", { paths: [from] }));
    driver = { Spanner, grpc, googleAuthLibrary };
  }
  return driver;
}

/**
 * The service-account key from the connection's credentials: the JSON the
 * Google Cloud console downloads. Its contents never reach a message, a log
 * line or an error — only whether it parsed.
 */
function serviceAccount(text) {
  if (text === undefined || text === null || String(text).trim() === "") return null;
  let key;
  try {
    key = typeof text === "object" ? text : JSON.parse(String(text));
  } catch {
    throw new ConnectionError("The Spanner service-account key is not valid JSON", { dialect: DIALECT });
  }
  if (!key || typeof key.client_email !== "string" || typeof key.private_key !== "string") {
    throw new ConnectionError("The Spanner service-account key has no client_email or private_key", {
      dialect: DIALECT,
    });
  }
  return key;
}

/** `localhost:9010` → { host, port }; a scheme is refused, as the client itself refuses it. */
function emulatorAddress(value) {
  const text = String(value).trim();
  const m = /^(\[[^\]]+\]|[^:/\s]+)(?::(\d{1,5}))?$/.exec(text);
  if (!m) {
    throw new ConnectionError(`Spanner emulator host must be host:port, without http:// (got ${text})`, {
      dialect: DIALECT,
    });
  }
  return { host: m[1].replace(/^\[|\]$/g, ""), port: m[2] ? Number(m[2]) : 9010 };
}

/**
 * The client options for one pool. Each pool configures its own client:
 * SPANNER_EMULATOR_HOST is read by the library from process.env, which would
 * point every Spanner connection in Node-RED at the emulator — so the
 * emulator's address goes into the options instead.
 */
function clientOptions(config, lib) {
  const projectId = config.projectId || config.project;
  if (!projectId) throw new ConnectionError("Spanner needs a project id", { dialect: DIALECT });
  const options = {
    projectId,
    disableBuiltInMetrics: true,
    // gax's own streaming retries, which follow the per-method retry codes
    // (none for ExecuteStreamingSql). The older path retried every stream that
    // failed before its first row twice more with seconds of backoff — a
    // syntax error took seven seconds to arrive (measured).
    gaxServerStreamingRetries: true,
    ...(config.options || {}),
  };
  if (config.emulatorHost) {
    const { host, port } = emulatorAddress(config.emulatorHost);
    Object.assign(options, {
      servicePath: host,
      port,
      sslCreds: lib.grpc.credentials.createInsecure(),
      // The emulator takes no credentials. Without an auth client of its own
      // the library goes looking for Google's metadata server first — three
      // seconds and a warning on every machine outside Google Cloud.
      auth: new lib.googleAuthLibrary.GoogleAuth({ authClient: new lib.googleAuthLibrary.OAuth2Client(), projectId }),
    });
    return options;
  }
  const key = serviceAccount(config.serviceAccount);
  // Without a key: Application Default Credentials (GOOGLE_APPLICATION_CREDENTIALS,
  // gcloud's login, or the service account of the machine on Google Cloud).
  if (key) options.credentials = { client_email: key.client_email, private_key: key.private_key };
  return options;
}

async function createPool(config) {
  const instanceId = config.instance || config.instanceId;
  const databaseId = config.database;
  if (!instanceId) throw new ConnectionError("Spanner needs an instance id", { dialect: DIALECT });
  if (!databaseId) throw new ConnectionError("Spanner needs a database id", { dialect: DIALECT });
  const lib = loadDriver();
  const client = new lib.Spanner(clientOptions(config, lib));
  const database = client.instance(instanceId).database(databaseId);
  const pool = { client, database, timeoutMs: Number(config.queryTimeoutMs) || 0 };
  try {
    try {
      await database.run({ sql: "SELECT 1", gaxOptions: gax(pool) });
    } catch (err) {
      // The emulator starts empty and holds nothing worth keeping, so there a
      // missing instance or database is created, as `gcloud` would; on Google
      // Cloud a missing one stays an error — creating one costs money.
      if (!config.emulatorHost || err.code !== NOT_FOUND) throw err;
      await createOnEmulator(client, instanceId, databaseId);
      await database.run({ sql: "SELECT 1", gaxOptions: gax(pool) });
    }
  } catch (err) {
    await closePool(pool);
    throw err;
  }
  return pool;
}

const NOT_FOUND = 5;
const ALREADY_EXISTS = 6;

async function createOnEmulator(client, instanceId, databaseId) {
  const ignoreExisting = (err) => {
    if (err.code !== ALREADY_EXISTS) throw err;
    return [];
  };
  const [, makeInstance] = await client
    .createInstance(instanceId, { config: "emulator-config", nodes: 1, displayName: instanceId })
    .catch(ignoreExisting);
  if (makeInstance) await makeInstance.promise();
  const [, makeDatabase] = await client.instance(instanceId).createDatabase(databaseId).catch(ignoreExisting);
  if (makeDatabase) await makeDatabase.promise();
}

async function closePool(pool) {
  try {
    await pool.database.close();
  } finally {
    pool.client.close();
  }
}

function gax(pool, opts = {}) {
  const ms = Number(opts.timeoutMs) || pool.timeoutMs;
  return ms > 0 ? { timeout: ms } : undefined;
}

// --- what kind of statement ------------------------------------------------

const DML = new Set(["INSERT", "UPDATE", "DELETE"]);
const DDL = new Set(["CREATE", "ALTER", "DROP", "ANALYZE", "GRANT", "REVOKE", "RENAME"]);

/**
 * The statement's first keyword, past comments, hints (`@{…}`) and opening
 * parentheses. Read from the SQL text alone: a query runs in a read-only
 * snapshot, DML in a read-write transaction, DDL as a schema update.
 */
function statementKind(sql) {
  let i = 0;
  const s = String(sql);
  for (;;) {
    while (i < s.length && /[\s(]/.test(s[i])) i++;
    if (s.startsWith("--", i) || s[i] === "#") {
      const end = s.indexOf("\n", i);
      i = end === -1 ? s.length : end + 1;
    } else if (s.startsWith("/*", i)) {
      const end = s.indexOf("*/", i + 2);
      i = end === -1 ? s.length : end + 2;
    } else if (s.startsWith("@{", i)) {
      const end = s.indexOf("}", i + 2);
      i = end === -1 ? s.length : end + 1;
    } else break;
  }
  const word = (/^[A-Za-z]+/.exec(s.slice(i)) || [""])[0].toUpperCase();
  if (DML.has(word)) return "dml";
  if (DDL.has(word)) return "ddl";
  return "query";
}

// --- binding ---------------------------------------------------------------

/** The client's name for a catalogued type. */
const PARAM_TYPE = {
  bool: "bool",
  int64: "int64",
  float32: "float32",
  float64: "float64",
  numeric: "numeric",
  string: "string",
  bytes: "bytes",
  date: "date",
  timestamp: "timestamp",
  json: "json",
  uuid: "uuid",
  interval: "interval",
};

/** A declared type outside the catalogue (the generic ones), by what it holds. */
const BY_CATEGORY = {
  integer: "int64",
  boolean: "bool",
  date: "timestamp",
  json: "json",
  binary: "bytes",
  string: "string",
};

/** RFC 3339 in UTC with every fractional digit the value carried. */
function rfc3339(value) {
  return `${utcWallClock(value, { separator: "T" })}Z`;
}

/** A DATE's YYYY-MM-DD, of the UTC day for a Date. */
function dateText(value) {
  if (value instanceof Date) return utcWallClock(value).slice(0, 10);
  const text = String(value).trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : utcWallClock(text).slice(0, 10);
}

/** The Spanner type a JS value would be sent as when nothing was declared. */
function inferType(v) {
  if (v === null || v === undefined) return "string";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "bigint") return "int64";
  // A whole double past INT64's range is still a double (1e30), never an int64.
  if (typeof v === "number") return Number.isInteger(v) && v >= -(2 ** 63) && v < 2 ** 63 ? "int64" : "float64";
  if (v instanceof Date) return "timestamp";
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return "bytes";
  if (Array.isArray(v)) {
    const first = v.find((x) => x !== null && x !== undefined);
    return { type: "array", child: inferType(first) };
  }
  if (typeof v === "object") return "json";
  return "string";
}

/** A value in the form the client encodes for `type`. */
function encodeAs(type, v) {
  if (v === null || v === undefined) return null;
  const name = typeof type === "string" ? type : type.type;
  switch (name) {
    case "int64":
    case "numeric":
      return typeof v === "number" || typeof v === "bigint" ? String(v) : v;
    case "float32":
    case "float64": {
      // The client sends a whole number (7, 5e12) as text, which a FLOAT
      // parameter refuses; wrapped, it goes as a number.
      const n = typeof v === "string" ? Number(v) : v;
      if (typeof n !== "number") return n;
      const { Spanner } = loadDriver();
      return name === "float32" ? Spanner.float32(n) : Spanner.float(n);
    }
    case "timestamp":
      return rfc3339(v);
    case "date":
      return dateText(v);
    case "bytes":
      return Buffer.isBuffer(v) ? v : Buffer.from(v);
    case "json":
      // Text is JSON already; anything else becomes JSON text here.
      return typeof v === "string" ? v : JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? String(x) : x));
    case "array":
      return v.map((x) => encodeAs(type.child, x));
    default:
      return typeof v === "bigint" ? String(v) : v;
  }
}

/**
 * Every value goes into `params`, its type into `types`: the declared type
 * when there is one, the JS value's own otherwise. Spanner coerces a STRING
 * parameter to DATE and TIMESTAMP, nothing else — and a NULL needs a type of
 * its own (the emulator refuses an untyped one), so an undeclared null is a
 * STRING and declaring the column's type is what makes it fit any column.
 */
function bindAll(values) {
  const params = {};
  const types = {};
  for (const [key, raw] of Object.entries(values)) {
    const bound = raw instanceof Bound ? raw : null;
    const v = bound ? raw.value : raw;
    const type = (bound && (PARAM_TYPE[bound.type] || BY_CATEGORY[bound.spec.category])) || inferType(v);
    params[key] = encodeAs(type, v);
    types[key] = type;
  }
  return { params, types };
}

// --- reading ---------------------------------------------------------------

/** A JS value from one the client decoded: see lib/adapters/read.js for the rules. */
function fromSpanner(value) {
  if (value === null || value === undefined) return null;
  const name = value.constructor && value.constructor.name;
  switch (name) {
    case "Int":
    case "Numeric":
    case "PGNumeric":
      return exactNumber(value.value);
    case "Float":
    case "Float32":
      return Number(value.value);
    case "SpannerDate": {
      // Built from local fields by the client; the day it names, at UTC midnight.
      const d = new Date(Date.UTC(2000, value.getMonth(), value.getDate()));
      d.setUTCFullYear(value.getFullYear());
      return d;
    }
    case "PreciseDate":
      // A Date holds milliseconds; a TIMESTAMP keeps nanoseconds. Past the
      // millisecond the value stays text, all nine digits, in UTC.
      return value.getMicroseconds() || value.getNanoseconds() ? value.toISOString() : new Date(value.getTime());
    case "Struct": {
      const out = {};
      value.forEach((field, i) => {
        out[field.name || String(i)] = fromSpanner(field.value);
      });
      return out;
    }
    case "Array":
      return value.map(fromSpanner);
    case "Buffer":
      return value;
    case "Interval":
      return value.toISO8601();
    case "ProtoMessage":
    case "ProtoEnum":
    case "PGJsonb":
      return value.toString();
    default:
      return value;
  }
}

/** GoogleSQL's name for a type from the result metadata: INT64, STRING, ARRAY<INT64> … */
function spannerTypeName(type) {
  if (!type || typeof type.code !== "string") return null;
  if (type.code === "ARRAY") {
    const inner = spannerTypeName(type.arrayElementType);
    return inner ? `ARRAY<${inner}>` : "ARRAY";
  }
  return type.code;
}

function spannerColumns(metadata) {
  const fields = (metadata && metadata.rowType && metadata.rowType.fields) || [];
  return fields.map((f) => column(f.name, spannerTypeName(f.type)));
}

function rowObject(row) {
  const out = {};
  for (const field of row) out[field.name] = fromSpanner(field.value);
  return out;
}

async function execute(pool, compiled, opts = {}) {
  const kind = statementKind(compiled.text);
  const values = compiled.values || {};
  if (kind === "ddl") {
    if (Object.keys(values).length > 0) {
      throw new ParameterError("Spanner schema statements (CREATE, ALTER, DROP …) take no parameters", {
        dialect: DIALECT,
      });
    }
    const [operation] = await pool.database.updateSchema([compiled.text]);
    await operation.promise();
    return { rows: [], rowCount: null, columns: [] };
  }
  const request = { sql: compiled.text, ...bindAll(values), gaxOptions: gax(pool, opts) };
  if (kind === "dml") {
    // DML runs in a read-write transaction, committed before the node answers
    // (retried by the client if Spanner aborts it). THEN RETURN rows come back
    // like a SELECT's; the count is the server's exact one.
    return pool.database.runTransactionAsync(async (tx) => {
      const [rows, stats, metadata] = await tx.run(request);
      await tx.commit();
      const count = stats && stats.rowCountExact !== undefined ? Number(stats.rowCountExact) : null;
      return { rows: rows.map(rowObject), rowCount: count, columns: spannerColumns(metadata) };
    });
  }
  // Everything else is a read in a single-use, strongly consistent snapshot.
  const [rows, , metadata] = await pool.database.run(request);
  const out = rows.map(rowObject);
  return { rows: out, rowCount: out.length, columns: spannerColumns(metadata) };
}

// gRPC status codes (google.rpc.Code).
const CODE = {
  INVALID_ARGUMENT: 3,
  DEADLINE_EXCEEDED: 4,
  NOT_FOUND: 5,
  ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7,
  FAILED_PRECONDITION: 9,
  OUT_OF_RANGE: 11,
  UNAVAILABLE: 14,
  UNAUTHENTICATED: 16,
};

function translateError(err) {
  if (err instanceof DbError) return err;
  if (!err || typeof err !== "object") return new QueryError(String(err), { dialect: DIALECT });
  const message = err.details || err.message || String(err);
  const options = { dialect: DIALECT, cause: err, code: err.code };
  switch (err.code) {
    case CODE.ALREADY_EXISTS:
      // A duplicate primary key or a UNIQUE index (measured on the emulator).
      if (/UNIQUE violation|previously existing row/i.test(message)) return new UniqueViolationError(message, options);
      break;
    case CODE.FAILED_PRECONDITION:
    case CODE.OUT_OF_RANGE:
      if (/null value for column/i.test(message)) return new NotNullViolationError(message, options);
      if (/Foreign key/i.test(message)) return new ForeignKeyViolationError(message, options);
      if (/Check constraint/i.test(message)) return new CheckViolationError(message, options);
      break;
    case CODE.DEADLINE_EXCEEDED:
      return new TimeoutError(message, options);
    case CODE.UNAVAILABLE:
    case CODE.UNAUTHENTICATED:
    case CODE.PERMISSION_DENIED:
      return new ConnectionError(message, options);
    case CODE.NOT_FOUND:
      // A missing instance or database is a connection that cannot work;
      // a missing table is the statement's.
      if (/^(?:Instance|Database) not found/i.test(message)) return new ConnectionError(message, options);
      break;
    default:
      if (/ECONNREFUSED|No connection established|Could not load the default credentials/i.test(message)) {
        return new ConnectionError(message, options);
      }
  }
  return new QueryError(message, options);
}

module.exports = {
  dialect: DIALECT,
  createPool,
  execute,
  closePool,
  translateError,
  statementKind,
  bindAll,
  fromSpanner,
  clientOptions,
};
