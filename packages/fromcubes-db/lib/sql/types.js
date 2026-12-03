"use strict";

const { byDatabase } = require("./dialect");

/**
 * The column types each database offers, with the limits its own reference
 * gives. `docs/column-types.md` is the source material: every number here can
 * be traced back to a row in that file, and the page it came from is named
 * there rather than repeated in a comment on each line.
 *
 * This is what turns "expected a string" into "expected at most 50 characters",
 * and what lets a typo like `varchar2` on PostgreSQL fail in the editor's own
 * error rather than as a driver error about a column nobody mentioned.
 *
 * Read it through `byDatabase`, never by indexing directly: that is what lets
 * MariaDB carry its own limits while still living on the MySQL engine.
 *
 * @typedef {Object} ColumnType
 * @property {string} category    which JS value the parameter has to be —
 *                                string|integer|number|boolean|date|binary|json|other
 * @property {'none'|'length'|'precision'|'type'} args  what the parentheses hold ('type': a type or list the server reads, ClickHouse's Array(Int32))
 * @property {number} [maxLength] largest n the database accepts in `type(n)`
 * @property {'chars'|'bytes'|'utf16units'} [lengthIn]  what n counts
 * @property {boolean} [allowsMax] `type(max)` is legal (SQL Server only)
 * @property {bigint} [min]       smallest value, for integers
 * @property {bigint} [max]       largest value, for integers
 * @property {number} [maxPrecision]
 * @property {number} [minScale]
 * @property {number} [maxScale]
 * @property {string[]} [aliases] other spellings of the same type
 */

const CATEGORIES = [
  "string",
  "integer",
  "number",
  "boolean",
  "date",
  "binary",
  "json",
  // A list of numbers for a VECTOR column: an array is the value itself.
  "vector",
  // Text the database parses itself — a time of day, an interval, a bit string.
  // Checked for shape and handed to the driver exactly as it arrived.
  "literal",
  "other",
];

/**
 * Integer bounds are BigInt because the 64-bit ones are not representable as a
 * double: `2**63 - 1` rounds up to 2^63 and would wave through the one value
 * the check exists to catch.
 */
const int = (min, max, aliases) => ({ category: "integer", args: "none", min, max, aliases });
/** MySQL and MariaDB only: the same type name means a different range with the
 *  `unsigned` modifier, so both ranges have to travel together. */
const uint = (min, max, unsignedMax, aliases) => ({
  category: "integer",
  args: "none",
  min,
  max,
  unsignedMin: 0n,
  unsignedMax,
  aliases,
});
const dec = (maxPrecision, maxScale, minScale, aliases, extra) => ({
  category: "number",
  args: "precision",
  maxPrecision,
  maxScale,
  minScale,
  aliases,
  scaleAtMostPrecision: true,
  exact: true,
  ...extra,
});
const text = (maxLength, lengthIn, aliases, extra) => ({
  category: "string",
  args: maxLength === undefined ? "none" : "length",
  maxLength,
  lengthIn,
  aliases,
  ...extra,
});
const bin = (maxLength, aliases, extra) => ({
  category: "binary",
  args: maxLength === undefined ? "none" : "length",
  maxLength,
  lengthIn: "bytes",
  aliases,
  ...extra,
});
const plain = (category, aliases) => ({ category, args: "none", aliases });
/** A type whose length is part of the type: `uuid` is 36 characters, always. */
const fixed = (category, maxLength, lengthIn, aliases) => ({
  category,
  args: "none",
  maxLength,
  lengthIn,
  aliases,
});
// A timestamp that keeps more than milliseconds keeps a value written with more
// as text: a JS Date would silently drop the digits the column was asked for.
const stamp = (maxPrecision, aliases, extra) => ({
  category: "date",
  args: "precision",
  maxPrecision,
  aliases,
  keepsText: maxPrecision > 3,
  ...extra,
});
/** A vector of n numbers. The JS value is an array; how it binds is the adapter's business. */
const vec = (maxLength, extra) => ({
  category: "vector",
  args: "length",
  lengthIn: "elements",
  maxLength,
  minLength: 1,
  ...extra,
});
/** Range and multirange types: text the server parses, checked for its brackets only. */
const RANGE = /^\s*(?:empty|[[(][^,]*,[^,]*[\])])\s*$/i;
const MULTIRANGE = /^\s*\{[\s\S]*\}\s*$/;
const range = () => ({ category: "other", args: "none", pattern: RANGE, patternName: "a range such as [1,10)" });
const multirange = () => ({
  category: "other",
  args: "none",
  pattern: MULTIRANGE,
  patternName: "a multirange such as {[1,3),[5,7)}",
});
const FLOAT32_MAX = 3.4028234663852886e38;
/** A value the database reads as text and we only check the shape of: a time of
 *  day, an interval, a bit string. Passed to the driver exactly as it arrived. */
const literal = (pattern, patternName, extra) => ({
  category: "literal",
  args: "none",
  pattern,
  patternName,
  ...extra,
});

// Shapes shared by more than one product. Each is sourced in docs/column-types.md.
const UUID_HEX = /^[0-9a-f]{32}$/i;
const BITS = /^[01]*$/;
const MACADDR6 = /^(?:[0-9a-f]{2}([:.-]?)){5}[0-9a-f]{2}$|^[0-9a-f]{12}$/i;
const MACADDR8 =
  /^(?:[0-9a-f]{2}([:.-]?)){7}[0-9a-f]{2}$|^[0-9a-f]{16}$|^(?:[0-9a-f]{2}([:.-]?)){5}[0-9a-f]{2}$|^[0-9a-f]{12}$/i;
// 24:00:00 is a real time of day on PostgreSQL and CockroachDB.
const TIME_OF_DAY = /^(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?|24:00(?::00(?:\.0+)?)?)$/;
const TIME_OF_DAY_TZ =
  /^(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?|24:00(?::00(?:\.0+)?)?)(?:[+-]\d{2}(?::?\d{2})?|Z)?$/;
// ISO 8601 duration, or the "1 day 2 hours" form, or a bare clock interval.
const PG_INTERVAL =
  /^[-+]?(?:P(?!$)(?:\d+(?:\.\d+)?[YMWD])*(?:T(?!$)(?:\d+(?:\.\d+)?[HMS])*)?|(?:\s*[-+]?\d+(?:\.\d+)?\s*(?:microsecond|millisecond|second|minute|hour|day|week|month|year|decade|century|centuries|millennium|millennia)s?)+(?:\s+[-+]?\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)?(?:\s+ago)?|\d{1,9}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)$/i;
// numeric and the float types accept these spellings as values in their own right.
const NUMERIC_SPECIALS = ["NaN", "Infinity", "-Infinity", "inf", "-inf"];
// The manual's table says 4713 BC, but the server takes everything from Julian
// day zero, 4714-11-24 BC (astronomical -4713) — measured by the contract
// suite, which also checks that the day before is refused.
const PG_EPOCH_START = "-004713-11-24T00:00:00.000Z";
// SQL Server's date, datetime2 and datetimeoffset all run 0001 to 9999.
// Oracle: January 1, 4712 BC to December 31, 9999 AD (Table 2-1). 4712 BC is
// astronomical year -4711 — there is no year zero — which the probe of the
// real server confirmed by refusing -4712.
const ORACLE_START = "-004711-01-01T00:00:00.000Z";
const ORACLE_END = "9999-12-31T23:59:59.999Z";
// CockroachDB's own reference: 4714-11-24 BC (Julian day zero) for both DATE
// and TIMESTAMP — astronomical year -4713; the server refuses a day earlier.
const CRDB_EPOCH_START = "-004713-11-24T00:00:00.000Z";
// The SQL standard form '1-2 3 4:5:6' as well as the two PostgreSQL ones.
const CRDB_INTERVAL =
  /^[-+]?(?:P(?!$)(?:\d+(?:\.\d+)?[YMWD])*(?:T(?!$)(?:\d+(?:\.\d+)?[HMS])*)?|\d+-\d+(?:\s+\d+)?(?:\s+\d{1,2}:\d{1,2}(?::\d{1,2}(?:\.\d+)?)?)?|(?:\s*[-+]?\d+(?:\.\d+)?\s*(?:microsecond|us|millisecond|ms|second|sec|s|minute|min|m|hour|hr|h|day|d|week|w|month|mon|year|yr)s?)+(?:\s+\d{1,2}:\d{1,2}(?::\d{1,2}(?:\.\d+)?)?)?|\d{1,9}:\d{1,2}(?::\d{1,2}(?:\.\d+)?)?)$/i;
const MSSQL_YEAR_ONE = "0001-01-01T00:00:00.000Z";
const MSSQL_YEAR_END = "9999-12-31T23:59:59.999Z";
// Unlike a uuid, SQL Server writes the hyphens or not at all.
const MSSQL_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,7})?)?$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// MySQL and MariaDB share these; TIMESTAMP is narrower and lives per product.
const MYSQL_DATE_START = "1000-01-01T00:00:00.000Z";
const MYSQL_DATE_END = "9999-12-31T23:59:59.999Z";
const MYSQL_TIME = /^[-+]?\d{1,3}:[0-5]\d:[0-5]\d(?:\.\d{1,6})?$/;

const INT16 = [-32768n, 32767n];
const INT32 = [-2147483648n, 2147483647n];
const INT64 = [-9223372036854775808n, 9223372036854775807n];

/** @type {Record<string, Record<string, ColumnType>>} */
const TYPES = {
  postgres: {
    // n counts characters here, not bytes — the one thing most length checks
    // get wrong, and the reason `lengthIn` exists at all.
    varchar: text(10485760, "chars", ["character varying"], { unboundedWhenBare: true }),
    // Bare `char` is `char(1)`; bare `varchar` is unlimited. The two bare forms
    // mean opposite things, which is why the default is a field of its own and
    // not the type's ceiling reused.
    char: text(10485760, "chars", ["character", "bpchar"], { defaultLength: 1 }),
    text: text(),
    smallint: int(...INT16, ["int2"]),
    integer: int(...INT32, ["int", "int4"]),
    bigint: int(...INT64, ["int8"]),
    // A serial column is an int with a sequence attached to its default. The
    // sequence starts at 1; the column itself takes the whole signed range.
    smallserial: int(...INT16, ["serial2"]),
    serial: int(...INT32, ["serial4"]),
    bigserial: int(...INT64, ["serial8"]),
    numeric: dec(1000, 1000, -1000, ["decimal"], { exact: true, special: NUMERIC_SPECIALS }),
    real: { ...plain("number", ["float4"]), maxAbs: 3.4028235e38, special: NUMERIC_SPECIALS },
    "double precision": {
      ...plain("number", ["float8"]),
      maxAbs: 1.7976931348623157e308,
      special: NUMERIC_SPECIALS,
    },
    boolean: plain("boolean", ["bool"]),
    date: { ...plain("date"), minDate: PG_EPOCH_START },
    // A time of day and an interval are not points in time: `new Date('10:30')`
    // is either invalid or, worse, silently a different value. They are read as
    // literals and handed to the driver untouched.
    time: literal(TIME_OF_DAY, "a time of day", {
      args: "precision",
      maxPrecision: 6,
      aliases: ["time without time zone"],
    }),
    "time with time zone": literal(TIME_OF_DAY_TZ, "a time of day", {
      args: "precision",
      maxPrecision: 6,
      aliases: ["timetz"],
    }),
    timestamp: stamp(6, ["timestamp without time zone"], { minDate: PG_EPOCH_START }),
    "timestamp with time zone": stamp(6, ["timestamptz"], { minDate: PG_EPOCH_START }),
    interval: literal(PG_INTERVAL, "an interval", { args: "precision", maxPrecision: 6 }),
    bytea: bin(),
    json: plain("json"),
    jsonb: plain("json"),
    uuid: {
      category: "string",
      args: "none",
      normalise: "uuid",
      pattern: UUID_HEX,
      patternName: "a uuid",
    },
    xml: text(),
    money: {
      category: "other",
      args: "none",
      check: "money",
      min: "-92233720368547758.08",
      max: "92233720368547758.07",
    },
    inet: { category: "other", args: "none", check: "inet" },
    cidr: { category: "other", args: "none", check: "cidr" },
    macaddr: { category: "other", args: "none", pattern: MACADDR6, patternName: "a MAC address" },
    macaddr8: {
      category: "other",
      args: "none",
      pattern: MACADDR8,
      patternName: "an 8-byte MAC address",
    },
    // VARBITMAXLEN in PostgreSQL's own source; the manual states no maximum.
    bit: {
      category: "other",
      args: "length",
      maxLength: 83886080,
      lengthIn: "chars",
      defaultLength: 1,
      exactLength: true,
      pattern: BITS,
      patternName: "a bit string",
    },
    "bit varying": {
      category: "other",
      args: "length",
      maxLength: 83886080,
      lengthIn: "chars",
      aliases: ["varbit"],
      pattern: BITS,
      patternName: "a bit string",
    },
    tsvector: plain("other"),
    tsquery: plain("other"),
    point: plain("other"),
    line: plain("other"),
    lseg: plain("other"),
    box: plain("other"),
    path: plain("other"),
    polygon: plain("other"),
    circle: plain("other"),
    pg_lsn: plain("other"),
    jsonpath: plain("other"),
    int4range: range(),
    int8range: range(),
    numrange: range(),
    tsrange: range(),
    tstzrange: range(),
    daterange: range(),
    int4multirange: multirange(),
    int8multirange: multirange(),
    nummultirange: multirange(),
    tsmultirange: multirange(),
    tstzmultirange: multirange(),
    datemultirange: multirange(),
  },

  mysql: {
    tinyint: { ...uint(-128n, 127n, 255n), displayWidth: true },
    bool: plain("boolean", ["boolean"]), // BOOL is TINYINT(1), but a flow sends true/false
    smallint: { ...uint(...INT16, 65535n), displayWidth: true },
    mediumint: { ...uint(-8388608n, 8388607n, 16777215n), displayWidth: true },
    int: { ...uint(...INT32, 4294967295n, ["integer"]), displayWidth: true },
    bigint: { ...uint(...INT64, 18446744073709551615n), displayWidth: true },
    decimal: dec(65, 30, 0, ["numeric", "dec", "fixed"]),
    float: { ...plain("number"), maxAbs: 3.402823466e38 },
    double: { ...plain("number", ["real", "double precision"]), maxAbs: 1.7976931348623157e308 },
    bit: {
      category: "other",
      args: "length",
      maxLength: 64,
      minLength: 1,
      lengthIn: "chars",
      defaultLength: 1,
      pattern: BITS,
      patternName: "a bit string",
      allowsNumber: true,
    },
    char: text(255, "chars", undefined, { defaultLength: 1 }),
    varchar: text(65535, "chars"),
    // The TEXT and BLOB families each have a documented ceiling; leaving them
    // open let a 300 KB value pass as a TINYTEXT.
    // Only TEXT and BLOB take an (M); the server rejects `tinytext(10)`
    // outright, which the integration probe is what caught.
    tinytext: fixed("string", 255, "chars"),
    text: text(65535, "chars"),
    mediumtext: fixed("string", 16777215, "chars"),
    longtext: fixed("string", 4294967295, "chars"),
    binary: bin(255, ["char byte"], { defaultLength: 1 }),
    varbinary: bin(65535),
    tinyblob: fixed("binary", 255, "bytes"),
    blob: bin(65535),
    mediumblob: fixed("binary", 16777215, "bytes"),
    longblob: fixed("binary", 4294967295, "bytes"),
    enum: { ...plain("string"), maxLength: 255, lengthIn: "chars" },
    // A SET value is a comma-separated list, so an array is the value itself
    // rather than a spread list — the same exception the json types make.
    set: {
      ...plain("string"),
      maxLength: 255,
      lengthIn: "chars",
      joinsArrays: ",",
      maxMembers: 64,
    },
    date: { ...plain("date"), minDate: MYSQL_DATE_START, maxDate: MYSQL_DATE_END },
    // Both round a fraction they have no room for (precision 0 unless declared).
    datetime: stamp(6, undefined, {
      minDate: MYSQL_DATE_START,
      maxDate: MYSQL_DATE_END,
      roundsFraction: true,
      defaultPrecision: 0,
    }),
    // A fifth of DATETIME's range, and the gap most likely to reach production.
    timestamp: stamp(6, undefined, {
      minDate: "1970-01-01T00:00:01.000Z",
      maxDate: "2038-01-19T03:14:07.999Z",
      roundsFraction: true,
      defaultPrecision: 0,
    }),
    // TIME is a signed duration of up to ±838 hours, not a point in time.
    time: literal(MYSQL_TIME, "a time of ±838 hours", {
      args: "precision",
      maxPrecision: 6,
      maxSeconds: 3020399,
    }),
    year: { ...int(1901n, 2155n), alsoAllowed: [0n] },
    json: plain("json"),
    geometry: plain("other"),
    point: plain("other"),
    linestring: plain("other"),
    polygon: plain("other"),
    multipoint: plain("other"),
    multilinestring: plain("other"),
    multipolygon: plain("other"),
    geometrycollection: plain("other", ["geomcollection"]),
    // MySQL 9.0. Up to 16383 single-precision numbers.
    vector: vec(16383, { maxAbs: FLOAT32_MAX, since: "9.0" }),
  },

  mssql: {
    bit: plain("boolean"),
    // Unsigned, unlike MySQL's TINYINT. Two products, one type name, different
    // range — which is exactly why this table is per database.
    tinyint: int(0n, 255n),
    smallint: int(...INT16),
    int: int(...INT32, ["integer"]),
    bigint: int(...INT64),
    decimal: dec(38, 38, 0, ["dec"], { defaultPrecision: 18, defaultScale: 0 }),
    // Functionally identical to decimal, but a type of its own in sys.types
    // (measured: a numeric column is stored as numeric), so not an alias.
    numeric: dec(38, 38, 0, undefined, { defaultPrecision: 18, defaultScale: 0 }),
    // The whole definition of these two is a fixed range, and neither end fits
    // a double — so the bounds are text and the comparison is on the digits.
    money: {
      category: "other",
      args: "none",
      check: "money",
      min: "-922337203685477.5808",
      max: "922337203685477.5807",
    },
    smallmoney: {
      category: "other",
      args: "none",
      check: "money",
      min: "-214748.3648",
      max: "214748.3647",
    },
    // n is a mantissa bit width, not a digit budget: read as digits, float(1)
    // rejected 123.5 with a message about digits nobody had asked for.
    float: {
      category: "number",
      args: "precision",
      maxPrecision: 53,
      precisionIn: "binary",
      maxAbs: 1.79e308,
    },
    real: { ...plain("number"), maxAbs: 3.4e38 },
    date: { ...plain("date"), minDate: MSSQL_YEAR_ONE, maxDate: MSSQL_YEAR_END },
    // A time of day, not a point in time — the same reasoning as PostgreSQL's,
    // with the seven fractional digits SQL Server keeps.
    time: literal(MSSQL_TIME, "a time of day", { args: "precision", maxPrecision: 7 }),
    datetime2: stamp(7, undefined, { minDate: MSSQL_YEAR_ONE, maxDate: MSSQL_YEAR_END }),
    // Stores the offset it was given; a Date would keep only the instant.
    datetimeoffset: stamp(7, undefined, { minDate: MSSQL_YEAR_ONE, maxDate: MSSQL_YEAR_END, keepsOffset: true }),
    // Two ranges that catch real flows: datetime cannot hold 1752, and
    // smalldatetime stops in 2079.
    datetime: {
      ...plain("date"),
      minDate: "1753-01-01T00:00:00.000Z",
      maxDate: "9999-12-31T23:59:59.997Z",
    },
    // Minutes only, rounded: 23:59:29.998 is the last value that stays on 6 June
    // 2079, and the server refuses anything that rounds past it.
    smalldatetime: {
      ...plain("date"),
      minDate: "1900-01-01T00:00:00.000Z",
      maxDate: "2079-06-06T23:59:29.998Z",
    },
    // n is bytes here, and byte-pairs for the n-prefixed types. Microsoft's own
    // reference says it outright: "n never defines numbers of characters".
    char: text(8000, "bytes", ["character"]),
    varchar: text(8000, "bytes", ["char varying", "character varying"], { allowsMax: true }),
    text: text(),
    nchar: text(4000, "utf16units", ["national char", "national character"]),
    nvarchar: text(4000, "utf16units", ["national char varying", "national character varying"], {
      allowsMax: true,
    }),
    ntext: text(),
    sysname: fixed("string", 128, "utf16units"),
    binary: bin(8000),
    varbinary: bin(8000, undefined, { allowsMax: true }),
    image: bin(),
    uniqueidentifier: {
      category: "string",
      args: "none",
      pattern: GUID,
      patternName: "a uniqueidentifier",
    },
    xml: text(),
    // SQL Server 2025 (17.x) added the native json and vector types.
    json: { ...plain("json"), since: "17.0", sinceName: "2025" },
    sql_variant: plain("other"),
    rowversion: plain("other", ["timestamp"]),
    hierarchyid: plain("other"),
    geography: plain("other"),
    geometry: plain("other"),
    // SQL Server 2025: VECTOR(n) of float32 (float16 in preview), n up to 1998.
    vector: vec(1998, { formats: ["float32", "float16"], maxAbs: FLOAT32_MAX, since: "17.0", sinceName: "2025" }),
  },

  oracle: {
    // 4000 bytes on a standard database, 32767 with MAX_STRING_SIZE=EXTENDED.
    // The looser bound is the right one to hold: it only bounds what the user
    // may declare, and rejecting a legal extended column would be worse than
    // letting the server give the error.
    varchar2: text(32767, "bytes", ["varchar"], { defaultLength: 1 }),
    // The same EXTENDED ceiling varchar2 and raw already hold, rather than the
    // 4000 a standard database stops at.
    nvarchar2: text(32767, "chars"),
    char: text(2000, "bytes", undefined, { defaultLength: 1 }),
    nchar: text(2000, "chars", undefined, { defaultLength: 1 }),
    // Scale runs -84 to 127, and it may exceed the precision — the one product
    // where a scale larger than the precision is legal.
    number: dec(38, 127, -84, ["dec", "decimal", "numeric"], {
      scaleAtMostPrecision: false,
      maxAbs: 1e126,
      magnitudeExclusive: true,
    }),
    // REAL is FLOAT(63) and DOUBLE PRECISION FLOAT(126): stored as FLOAT (measured).
    float: {
      category: "number",
      args: "precision",
      maxPrecision: 126,
      precisionIn: "binary",
      aliases: ["real", "double precision"],
    },
    binary_float: { ...plain("number"), maxAbs: 3.40282e38 },
    binary_double: { ...plain("number"), maxAbs: 1.79769313486231e308 },
    // INTEGER, INT and SMALLINT are all NUMBER(38) here — 38 digits wide, not
    // 64 bits. SMALLINT being wider than a JS number is the cross-product trap.
    integer: {
      category: "integer",
      args: "none",
      aliases: ["int", "smallint"],
      min: -99999999999999999999999999999999999999n,
      max: 99999999999999999999999999999999999999n,
    },
    date: { ...plain("date"), minDate: ORACLE_START, maxDate: ORACLE_END },
    timestamp: stamp(9, undefined, { minDate: ORACLE_START, maxDate: ORACLE_END, keepsText: true }),
    "timestamp with time zone": stamp(9, undefined, {
      minDate: ORACLE_START,
      maxDate: ORACLE_END,
      keepsText: true,
      keepsOffset: true,
    }),
    "timestamp with local time zone": stamp(9, undefined, {
      minDate: ORACLE_START,
      maxDate: ORACLE_END,
      keepsText: true,
    }),
    "interval year to month": literal(/^[+-]?\d{1,9}(-\d{1,2})?$/, "an interval such as '4-2'"),
    "interval day to second": literal(
      /^[+-]?\d{1,9}( \d{1,2}(:\d{1,2}(:\d{1,2}(\.\d{1,9})?)?)?)?$/,
      "an interval such as '4 5:12:10.222'",
    ),
    raw: bin(32767),
    "long raw": bin(),
    long: text(),
    blob: bin(),
    clob: text(),
    nclob: text(),
    bfile: plain("other"),
    rowid: {
      category: "string",
      args: "none",
      pattern: /^[A-Za-z0-9+/]{18}$/,
      patternName: "an 18-character rowid",
    },
    urowid: {
      category: "string",
      args: "length",
      maxLength: 4000,
      lengthIn: "bytes",
      pattern: /^\*?[A-Za-z0-9+/]{1,4000}$/,
      patternName: "a base-64 rowid",
    },
    json: { ...plain("json"), since: "21.0", sinceName: "21c" },
    boolean: { ...plain("boolean"), since: "23.0", sinceName: "23ai" },
    xmltype: text(),
    // 23ai and later: VECTOR(n, format), n up to 65535, format INT8, FLOAT32,
    // FLOAT64 or BINARY — `*` or no argument leaves either open.
    vector: vec(65535, { formats: ["int8", "float32", "float64", "binary"], since: "23.4", sinceName: "23ai" }),
  },

  sqlite: {
    // SQLite ignores every one of these limits — see docs/column-types.md. The
    // types are still worth declaring: the check they give a flow is ours, and
    // it is the same check the same flow would get on PostgreSQL.
    integer: int(...INT64, ["int", "bigint", "smallint", "tinyint", "mediumint", "int2", "int8", "unsigned big int"]),
    real: { ...plain("number", ["double", "double precision", "float"]), maxAbs: Number.MAX_VALUE },
    // SQLITE_MAX_LENGTH — the one limit the engine really has, and it is in
    // bytes. Our varchar(n) counts characters because that is what the same
    // declaration means on every other product; the two units are deliberate.
    text: text(1000000000, "bytes", ["clob"]),
    blob: bin(1000000000),
    // SQLite has no exact decimal — NUMERIC affinity is a double — so there is
    // no text to preserve here the way there is on the other six.
    numeric: dec(undefined, undefined, undefined, ["decimal"], { exact: false }),
    varchar: text(1000000000, "chars", ["varying character", "nvarchar", "nchar", "character", "native character"]),
    char: text(1000000000, "chars", undefined, { defaultLength: 1 }),
    boolean: plain("boolean", ["bool"]),
    date: plain("date"),
    datetime: plain("date"),
    json: plain("json"),
  },
};

/**
 * CockroachDB and MariaDB run on the postgres and mysql engines, but each has
 * limits its engine does not. A product-keyed entry is the escape hatch
 * `byDatabase` was built for, so they take one rather than silently inheriting
 * a number that is wrong for them.
 */
TYPES.cockroachdb = {
  ...TYPES.postgres,
  // No documented maximum for either. Left unbounded rather than guessed at;
  // tests/integration/contract.js measures the real ceiling against a server.
  // No documented maximum for n, and the contract suite measured that a
  // declaration of 2^31-1 is accepted — so the length is checked, the
  // declaration is not.
  string: { category: "string", args: "length", lengthIn: "chars" },
  varchar: {
    category: "string",
    args: "length",
    lengthIn: "chars",
    aliases: ["character varying"],
  },
  char: {
    category: "string",
    args: "length",
    lengthIn: "chars",
    aliases: ["character", "bpchar"],
    defaultLength: 1,
  },
  decimal: dec(undefined, undefined, undefined, ["dec", "numeric"]),
  bytes: bin(undefined, ["bytea", "blob"]),
  // The INT page gives a symmetric range stopping at -9223372036854775807, but
  // the server takes -9223372036854775808 — measured, not read, and the
  // contract suite asks again on every run.
  int: int(...INT64, ["integer", "int64", "bigint"]),
  int2: int(...INT16, ["smallint"]),
  int4: int(...INT32),
  int8: int(...INT64),
  // SERIAL is INT8 here, not PostgreSQL's INT4, so a unique_rowid() value fits.
  serial: int(...INT64, ["serial8"]),
  // With the default serial_normalization (rowid) every serial is INT8 — the
  // server accepted 32768 into SMALLSERIAL and read it back unchanged.
  serial4: int(...INT64),
  smallserial: int(...INT64, ["serial2"]),
  bigserial: int(...INT64),
  // Every float type is stored as a 64-bit IEEE754 here, so REAL is not the
  // narrower thing it is on PostgreSQL. Left deliberately unbounded.
  real: { ...plain("number", ["float4"]), special: NUMERIC_SPECIALS },
  date: { ...plain("date"), minDate: CRDB_EPOCH_START },
  timestamp: stamp(6, ["timestamp without time zone"], { minDate: CRDB_EPOCH_START }),
  "timestamp with time zone": stamp(6, ["timestamptz"], { minDate: CRDB_EPOCH_START }),
  interval: literal(CRDB_INTERVAL, "an interval", { args: "precision", maxPrecision: 6 }),
  // CockroachDB documents no maximum for either, and the contract suite
  // measured that a declaration of 2^31-1 is accepted.
  bit: {
    category: "other",
    args: "length",
    lengthIn: "chars",
    defaultLength: 1,
    exactLength: true,
    pattern: BITS,
    patternName: "a bit string",
  },
  "bit varying": {
    category: "other",
    args: "length",
    lengthIn: "chars",
    aliases: ["varbit"],
    pattern: BITS,
    patternName: "a bit string",
  },
  geometry: plain("other"),
  geography: plain("other"),
  box2d: plain("other"),
  // Case-insensitive text (24.3) and label trees (25.2).
  citext: text(),
  ltree: {
    category: "other",
    args: "none",
    pattern: /^(?:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)?$/,
    patternName: "a label path such as top.science",
  },
  // VECTOR(n), n up to 16000 (24.2) — the pgvector type, built in.
  vector: vec(16000, { maxAbs: FLOAT32_MAX }),
};
delete TYPES.cockroachdb.bigserial.aliases;
// CockroachDB names its integers and decimals after their width, so
// PostgreSQL's spellings become aliases of them rather than entries of their
// own. The rest of the list is types PostgreSQL has and CockroachDB does not.
for (const gone of [
  "numeric",
  "smallint",
  "integer",
  "bigint",
  "bytea",
  "money",
  // A path expression for the jsonb functions, but not a column type here.
  "jsonpath",
  "int4range",
  "int8range",
  "numrange",
  "tsrange",
  "tstzrange",
  "daterange",
  "int4multirange",
  "int8multirange",
  "nummultirange",
  "tsmultirange",
  "tstzmultirange",
  "datemultirange",
  "xml",
  "cidr",
  "macaddr",
  "macaddr8",
  "point",
  "line",
  "lseg",
  "box",
  "path",
  "polygon",
  "circle",
]) {
  delete TYPES.cockroachdb[gone];
}

TYPES.mariadb = {
  ...TYPES.mysql,
  // MariaDB truncates the fraction it has no room for; MySQL rounds it.
  datetime: { ...TYPES.mysql.datetime, roundsFraction: false },
  varchar: text(65532, "chars"), // MySQL allows 65535
  decimal: dec(65, 38, 0, ["numeric", "dec", "fixed"]), // MySQL stops at scale 30
  // 11.5 moved the ceiling from 2038 to 2106. Holding the later one: refusing a
  // row a modern server would take is worse than letting the server say no.
  timestamp: stamp(6, undefined, {
    minDate: "1970-01-01T00:00:01.000Z",
    maxDate: "2106-02-07T06:28:15.999Z",
    // Before 11.5 the old ceiling holds (measured on 10.11 and 11.4).
    maxDateBefore: { 11.5: "2038-01-19T03:14:07.999Z" },
  }),
  // Hyphens are optional and may fall after any pair of digits, so the shape is
  // 32 hex digits once they are stripped — never a count of characters.
  uuid: {
    category: "string",
    args: "none",
    normalise: "hyphens",
    pattern: UUID_HEX,
    patternName: "a uuid",
    since: "10.7",
  },
  inet4: { category: "other", args: "none", check: "ipv4", since: "10.10" },
  inet6: { category: "other", args: "none", check: "ipv6", since: "10.5" },
  // 11.7. Up to 16383 single-precision numbers.
  vector: vec(16383, { maxAbs: FLOAT32_MAX, since: "11.7" }),
  // 12.3. XML text, no length and (so far) no validation.
  xmltype: { category: "string", args: "none", since: "12.3" },
};

// MariaDB's synonyms, each one measured: declared with the synonym, the column
// is stored as the type it is filed under (tests/integration/type-inventory.js).
for (const [type, synonyms] of Object.entries({
  tinyint: ["int1"],
  smallint: ["int2"],
  mediumint: ["int3", "middleint"],
  int: ["int4"],
  bigint: ["int8"],
  float: ["float4"],
  double: ["float8"],
  char: ["character", "national char", "national character", "nchar"],
  varchar: [
    "char varying",
    "varcharacter",
    "national varchar",
    "national char varying",
    "national character varying",
    "national varcharacter",
    "nchar varchar",
    "nchar varcharacter",
    "nchar varying",
  ],
  mediumtext: ["long varchar", "long char varying", "long character varying", "long varcharacter"],
  mediumblob: ["long varbinary"],
  year: ["sql_tsi_year"],
})) {
  const entry = TYPES.mariadb[type];
  TYPES.mariadb[type] = { ...entry, aliases: [...(entry.aliases || []), ...synonyms] };
}
// MySQL's GEOMCOLLECTION spelling is refused by MariaDB (measured).
TYPES.mariadb.geometrycollection = { ...TYPES.mariadb.geometrycollection, aliases: [] };

// TiDB speaks MySQL and documents MySQL's types; what it lacks or bounds
// differently is set below from its own reference and the contract's run.
TYPES.tidb = {
  ...TYPES.mysql,
  // MySQL's BINARY synonym CHAR BYTE is a syntax error here (measured).
  binary: { ...TYPES.mysql.binary, aliases: [] },
  // 8.4+: up to 16383 float32 elements. Takes "[1,2.5]" text, not float32
  // bytes ("Invalid vector text" — measured).
  vector: { ...TYPES.mysql.vector, since: "8.4", bindAs: "text" },
};
// "TiDB supports all the data types in MySQL except the Spatial type."
for (const spatial of [
  "geometry",
  "point",
  "linestring",
  "polygon",
  "multipoint",
  "multilinestring",
  "multipolygon",
  "geometrycollection",
])
  delete TYPES.tidb[spatial];

// Vitess routes MySQL's protocol to MySQL servers behind it: MySQL's own
// catalogue, on the MySQL version the tablets run (8.0 or 8.4).
TYPES.vitess = { ...TYPES.mysql };

// OceanBase CE runs in MySQL mode only (Oracle mode is the enterprise
// edition's). Its reference documents MySQL's types; the differences are set
// below from that reference and the contract's run.
TYPES.oceanbase = {
  ...TYPES.mysql,
  // MySQL's BINARY synonym CHAR BYTE is a syntax error here (measured).
  binary: { ...TYPES.mysql.binary, aliases: [] },
  // TIMESTAMP is not MySQL's 1970 … 2038: it holds DATETIME's range (measured:
  // 9999-12-31 23:59:59.999999 stored, year 10000 refused, 1969 and 2039 stored).
  timestamp: { ...TYPES.mysql.timestamp, minDate: MYSQL_DATE_START, maxDate: MYSQL_DATE_END },
};

// YugabyteDB's YSQL is PostgreSQL's query layer; the same, minus what it lacks.
TYPES.yugabytedb = {
  ...TYPES.postgres,
  // "DECIMAL does not support NaN yet" / "… Infinity yet" (measured on 2026.1):
  // refused here, with the parameter's name, rather than by the server.
  numeric: { ...TYPES.postgres.numeric, special: [] },
  // 2025.2 takes the column but not a value: "unsupported XML feature" (built
  // without libxml). 2026.1 stores it (measured on both).
  xml: { ...TYPES.postgres.xml, since: "2026.1" },
};

// TimescaleDB is PostgreSQL with an extension loaded: every PostgreSQL type,
// nothing added as a column type (a hypertable is an ordinary table to a
// statement). The contract runs the PostgreSQL list on its image.
TYPES.timescaledb = { ...TYPES.postgres };

// CrateDB speaks PostgreSQL's wire protocol but is its own database: its own
// type list ("Data types" in its reference), checked column by column and
// against its pg_type by the contract (tests/integration/cratedb.test.js).
const CRATE_START = "0001-01-01T00:00:00.000Z";
TYPES.cratedb = {
  // `bool` is not a name here ("Cannot find data type: bool").
  boolean: plain("boolean"),
  text: text(undefined, "chars", ["string"]),
  // A length is enforced ("'abcd' is too long for the text type of length: 3")
  // and is a Java int: 2147483647 is taken, one more is "integer overflow".
  // The dictionary reports varchar(n) as text.
  varchar: text(2147483647, "chars", ["character varying"], { unboundedWhenBare: true }),
  char: text(2147483647, "chars", ["character"], { defaultLength: 1 }),
  byte: int(-128n, 127n),
  smallint: int(...INT16, ["short", "int2"]),
  integer: int(...INT32, ["int", "int4"]),
  // One short of int64 at both ends: 9223372036854775807 and
  // -9223372036854775808 are refused ("exceeds allowed range for column of
  // type bigint", measured on 6.5).
  bigint: int(INT64[0] + 1n, INT64[1] - 1n, ["long", "int8"]),
  real: { ...plain("number", ["float", "float4"]), maxAbs: 3.4028235e38 },
  "double precision": { ...plain("number", ["double", "float8"]), maxAbs: 1.7976931348623157e308 },
  // "Only up to 38 can be stored"; a bare NUMERIC column is refused.
  numeric: dec(38, 38, 0, ["decimal"], { exact: true }),
  // Milliseconds; the range is far wider than a Date's, but a year before 1 goes
  // out in PostgreSQL's "BC" spelling, which CrateDB cannot parse (measured).
  // DATE reads only YYYY-MM-DD, not pg's timestamp text (bindAs).
  date: { ...plain("date"), minDate: CRATE_START, bindAs: "day" },
  timestamp: { ...plain("date", ["timestamp without time zone"]), minDate: CRATE_START },
  "timestamp with time zone": { ...plain("date", ["timestamptz"]), minDate: CRATE_START },
  bit: TYPES.postgres.bit,
  ip: literal(/^[0-9A-Fa-f:.]+$/, "an IPv4 or IPv6 address"),
  uuid: TYPES.postgres.uuid,
  // A JSON object; GeoJSON for a shape.
  object: plain("json"),
  geo_shape: plain("json"),
  // Up to 2048 float32 elements, sent as an array (it refuses "[1,2]" text).
  float_vector: vec(2048, { maxAbs: FLOAT32_MAX, bindAs: "array" }),
};

// Firebird 5.0 Language Reference, chapter 3 "Data Types and Subtypes" (see
// docs/column-types.md). Firebird 4.0 is the floor: INT128, DECFLOAT, the
// time-zone types, BINARY/VARBINARY and 38-digit NUMERIC all arrived in 4.0.
const FB_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,4})?)?$/;
// A displacement, Z or UTC. Region names (Europe/Warsaw) are left out: the
// adapter encodes the zone itself and carries no region table.
const FB_TIME_TZ = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,4})?)?\s*(?:[+-]\d{2}:?\d{2}|Z|UTC)?$/i;
const FB_START = "0001-01-01T00:00:00.000Z";
const FB_END = "9999-12-31T23:59:59.999Z";
TYPES.firebird = {
  smallint: int(-32768n, 32767n),
  integer: int(-2147483648n, 2147483647n, ["int"]),
  bigint: int(-9223372036854775808n, 9223372036854775807n),
  int128: int(-(2n ** 127n), 2n ** 127n - 1n),
  // NUMERIC and DECIMAL are stored apart (field sub-type 1 and 2), so neither
  // is the other's alias. Precision 1..38, scale 0..precision.
  numeric: dec(38, 38, 0, undefined, { defaultPrecision: 9, defaultScale: 0 }),
  decimal: dec(38, 38, 0, ["dec"], { defaultPrecision: 9, defaultScale: 0 }),
  // DECFLOAT(16) or DECFLOAT(34); bare is 34. Decimal floating point: exact digits.
  decfloat: {
    category: "number",
    args: "precision",
    maxPrecision: 34,
    precisions: [16, 34],
    defaultPrecision: 34,
    exact: true,
  },
  // FLOAT(p): p is binary, 1..24 single, 25..53 double. REAL is single.
  float: { category: "number", args: "precision", maxPrecision: 53, precisionIn: "binary", aliases: ["real"] },
  "double precision": { ...plain("number"), maxAbs: 1.7976931348623157e308 },
  date: { ...plain("date"), minDate: FB_START, maxDate: FB_END },
  // Four fractional digits — one more than a Date carries, so text keeps them.
  timestamp: {
    ...plain("date", ["timestamp without time zone"]),
    minDate: FB_START,
    maxDate: FB_END,
    keepsText: true,
  },
  "timestamp with time zone": {
    ...plain("date"),
    minDate: FB_START,
    maxDate: FB_END,
    keepsText: true,
    keepsOffset: true,
  },
  time: literal(FB_TIME, "a time of day", { aliases: ["time without time zone"] }),
  "time with time zone": literal(FB_TIME_TZ, "a time of day with a zone"),
  // n counts characters; the byte limit (32767 / 32765) holds for a one-byte
  // character set, so UTF8 columns stop at a quarter of it.
  char: text(32767, "chars", ["character"]),
  varchar: text(32765, "chars", ["character varying", "char varying"]),
  // ISO8859_1, a different character set from the database's, so its own type.
  nchar: text(32767, "chars", ["national char", "national character"]),
  "nchar varying": text(32765, "chars", ["national char varying", "national character varying"]),
  binary: bin(32767),
  varbinary: bin(32765, ["binary varying"]),
  boolean: plain("boolean"),
  blob: bin(undefined, ["blob sub_type binary", "blob sub_type 0"]),
  "blob sub_type text": text(undefined, undefined, ["blob sub_type 1"]),
};

// ClickHouse 26.11 reference, "Data types" (see docs/column-types.md). Names are
// case-sensitive on the server (Int32, not int32); the catalogue keeps the
// server's spelling and is looked up case-insensitively like every other one.
// The MySQL-style aliases are system.data_type_families' own `alias_to`.
const CH_DATE_END = "2149-06-06T00:00:00.000Z";
const CH_TIME = /^-?\d{1,3}:[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?$/;
const chType = (category, extra) => ({ category, args: "type", ...extra });
TYPES.clickhouse = {
  // Int8 … Int64 also carry the unsigned range: `TINYINT UNSIGNED` is UInt8.
  Int8: uint(-128n, 127n, 255n, ["byte", "int1", "tinyint"]),
  Int16: uint(-32768n, 32767n, 65535n, ["smallint"]),
  Int32: uint(-2147483648n, 2147483647n, 4294967295n, ["int", "integer", "mediumint"]),
  Int64: uint(-9223372036854775808n, 9223372036854775807n, 18446744073709551615n, ["bigint", "signed"]),
  Int128: int(-(2n ** 127n), 2n ** 127n - 1n),
  Int256: int(-(2n ** 255n), 2n ** 255n - 1n),
  UInt8: int(0n, 255n),
  UInt16: int(0n, 65535n, ["year"]),
  UInt32: int(0n, 4294967295n),
  UInt64: int(0n, 18446744073709551615n, ["unsigned", "bit", "set"]),
  UInt128: int(0n, 2n ** 128n - 1n),
  UInt256: int(0n, 2n ** 256n - 1n),
  Float32: { ...plain("number", ["float", "real", "single"]), maxAbs: FLOAT32_MAX },
  Float64: { ...plain("number", ["double", "double precision"]), maxAbs: 1.7976931348623157e308 },
  BFloat16: { ...plain("number"), maxAbs: 3.3895313892515355e38 },
  // Decimal(P, S): P 1 … 76. Decimal32(S) … Decimal256(S) fix P and take S.
  Decimal: dec(76, 76, 0, ["dec", "fixed", "numeric"], { defaultPrecision: 10, defaultScale: 0 }),
  Decimal32: chType("number", { exact: true, defaultPrecision: 9 }),
  Decimal64: chType("number", { exact: true, defaultPrecision: 18 }),
  Decimal128: chType("number", { exact: true, defaultPrecision: 38 }),
  Decimal256: chType("number", { exact: true, defaultPrecision: 76 }),
  Bool: plain("boolean", ["bool", "boolean"]),
  // Bytes of any length. The SQL aliases take a length and ignore it, as here.
  String: {
    ...text(undefined, undefined, [
      "text",
      "tinytext",
      "mediumtext",
      "longtext",
      "char",
      "character",
      "varchar",
      "varchar2",
      "nvarchar",
      "nchar",
      "national char",
      "national character",
      "char varying",
      "character varying",
      "national char varying",
      "national character varying",
      "nchar varying",
      "char large object",
      "character large object",
      "national character large object",
      "nchar large object",
      "clob",
      "blob",
      "tinyblob",
      "mediumblob",
      "longblob",
      "bytea",
      "varbinary",
      "binary varying",
      "binary large object",
    ]),
    displayWidth: true,
  },
  FixedString: text(undefined, "bytes", ["binary"], { args: "length", minLength: 1 }),
  UUID: {
    category: "string",
    args: "none",
    pattern: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    patternName: "a UUID",
  },
  IPv4: plain("other", ["inet4"]),
  IPv6: plain("other", ["inet6"]),
  Date: { ...plain("date"), minDate: "1970-01-01T00:00:00.000Z", maxDate: CH_DATE_END },
  Date32: { ...plain("date"), minDate: "1900-01-01T00:00:00.000Z", maxDate: "2299-12-31T00:00:00.000Z" },
  // DateTime([zone]): whole seconds, 1970 … 2106. The zone changes display only.
  DateTime: chType("date", {
    aliases: ["timestamp", "datetime32"],
    minDate: "1970-01-01T00:00:00.000Z",
    maxDate: "2106-02-07T06:28:15.000Z",
  }),
  // DateTime64(p[, zone]): p 0 … 9, so text keeps what a Date would cut.
  DateTime64: chType("date", {
    minDate: "1900-01-01T00:00:00.000Z",
    maxDate: "2299-12-31T23:59:59.999Z",
    keepsText: true,
  }),
  // Time, Time64: on by default since 25.12 (experimental before, behind
  // enable_time_time64_type).
  Time: { ...literal(CH_TIME, "a time such as 10:20:30 (−999:59:59 … 999:59:59)"), since: "25.12" },
  Time64: literal(CH_TIME, "a time such as 10:20:30.123", { args: "type", since: "25.12" }),
  Enum8: chType("string"),
  Enum16: chType("string"),
  Enum: chType("string", { aliases: ["enum"] }),
  JSON: { ...chType("json"), aliases: ["json"] },
  Array: chType("other", { wholeValue: true }),
  Tuple: chType("other", { wholeValue: true, tuple: true }),
  Map: chType("other"),
  Variant: chType("other"),
  // Hold what the type inside holds; a declaration is checked as that type.
  Nullable: chType("other", { wraps: true }),
  LowCardinality: chType("other", { wraps: true }),
  // QBit(element, n): a vector stored bit-sliced for vector search.
  QBit: chType("vector", { since: "25.10" }),
  Point: plain("other"),
  Ring: plain("other"),
  LineString: plain("other"),
  MultiPoint: { ...plain("other"), since: "26.8" },
  MultiLineString: plain("other"),
  Polygon: plain("other"),
  MultiPolygon: plain("other"),
  // Spelled Geometry or GEOMETRY; `geometry` is refused (case-sensitive alias).
  Geometry: { ...plain("other"), since: "25.11" },
};
// IntervalDay … IntervalYear: a count of that unit, stored as an Int64
// (measured: '3' into IntervalDay is 3 days).
for (const unit of [
  "Nanosecond",
  "Microsecond",
  "Millisecond",
  "Second",
  "Minute",
  "Hour",
  "Day",
  "Week",
  "Month",
  "Quarter",
  "Year",
]) {
  TYPES.clickhouse[`Interval${unit}`] = int(-9223372036854775808n, 9223372036854775807n);
}

// DuckDB 2.0 reference, "Data Types" overview and the numeric, timestamp and
// nested pages (see docs/column-types.md); aliases from duckdb_types(). DuckDB
// is PostgreSQL-like in spelling, so most shapes are PostgreSQL's. Dates and
// TIMESTAMP run far past what a JS Date holds (5877642 BC … 294247 AD), so
// only the nanosecond types carry a range.
// TIMESTAMP_NS is an int64 count of nanoseconds, its ends reserved for ±infinity
// (measured: …145224194 is the first value that parses, …854775806 the last).
const DUCK_NS_START = "1677-09-21T00:12:43.146Z";
const DUCK_NS_END = "2262-04-11T23:47:16.854Z";
// DuckDB's interval text: `1 day 2 hours`, `01:02:03`, `2 days ago` — no ISO 8601 (measured).
const DUCK_INTERVAL =
  /^(?:(?:\s*[-+]?\d+(?:\.\d+)?\s*(?:microseconds?|us|milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|months?|mons?|years?|yrs?|y|decades?|centur(?:y|ies)|millenni(?:um|a)))+(?:\s+[-+]?\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)?(?:\s+ago)?|[-+]?\d{1,9}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)$/i;
const DUCK_TIME_NS = /^(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?|24:00(?::00(?:\.0+)?)?)$/;
// DuckDB accepts VARCHAR(10) and stores VARCHAR — the length is not enforced
// (measured). A declared length is still the flow's own check, in characters.
const duckText = (aliases) => ({ ...text(undefined, "chars", aliases), args: "length" });
TYPES.duckdb = {
  tinyint: int(-128n, 127n, ["int1"]),
  smallint: int(...INT16, ["int2", "short", "int16"]),
  integer: int(...INT32, ["int4", "int", "signed", "int32", "integral"]),
  bigint: int(...INT64, ["int8", "long", "int64", "oid"]),
  hugeint: int(-(2n ** 127n), 2n ** 127n - 1n, ["int128"]),
  utinyint: int(0n, 255n, ["uint8"]),
  usmallint: int(0n, 65535n, ["uint16"]),
  uinteger: int(0n, 4294967295n, ["uint32"]),
  ubigint: int(0n, 18446744073709551615n, ["uint64"]),
  uhugeint: int(0n, 2n ** 128n - 1n, ["uint128"]),
  // Variable length: about ±4.27e20201778. No range a flow can reach.
  bignum: { category: "integer", args: "none", aliases: ["varint"] },
  // Width 1..38, scale 0..width; bare DECIMAL is DECIMAL(18,3).
  decimal: dec(38, 38, 0, ["numeric", "dec"], { defaultPrecision: 18, defaultScale: 3 }),
  float: { ...plain("number", ["float4", "real"]), maxAbs: FLOAT32_MAX, special: NUMERIC_SPECIALS },
  double: { ...plain("number", ["float8"]), maxAbs: 1.7976931348623157e308, special: NUMERIC_SPECIALS },
  boolean: plain("boolean", ["bool", "logical"]),
  varchar: duckText(["char", "bpchar", "text", "string", "nvarchar"]),
  blob: bin(undefined, ["bytea", "binary", "varbinary"]),
  bit: { category: "other", args: "none", aliases: ["bitstring"], pattern: /^[01]+$/, patternName: "a bit string" },
  uuid: {
    category: "string",
    args: "none",
    aliases: ["guid"],
    normalise: "uuid",
    pattern: UUID_HEX,
    patternName: "a uuid",
  },
  json: plain("json"),
  date: plain("date"),
  time: literal(TIME_OF_DAY, "a time of day"),
  time_ns: literal(DUCK_TIME_NS, "a time of day"),
  "time with time zone": literal(TIME_OF_DAY_TZ, "a time of day", { aliases: ["timetz"] }),
  interval: literal(DUCK_INTERVAL, "an interval such as 1 day 2 hours"),
  // Microseconds: text keeps the three digits past a Date's milliseconds.
  timestamp: { ...plain("date", ["datetime", "timestamp_us"]), keepsText: true },
  timestamp_s: plain("date"),
  timestamp_ms: plain("date"),
  timestamp_ns: { ...plain("date"), keepsText: true, minDate: DUCK_NS_START, maxDate: DUCK_NS_END },
  "timestamp with time zone": { ...plain("date", ["timestamptz"]), keepsText: true, keepsOffset: true },
  timestamptz_ns: {
    ...plain("date"),
    keepsText: true,
    keepsOffset: true,
    minDate: DUCK_NS_START,
    maxDate: DUCK_NS_END,
  },
  // Nested types: what the brackets hold is DuckDB's to read. A list or an
  // array is declared the way DuckDB spells it, INTEGER[] — not a name this
  // catalogue can hold; an `auto` parameter binds an array as one.
  struct: chType("other", { aliases: ["row"], wholeValue: true }),
  map: chType("other", { wholeValue: true }),
  union: chType("other"),
  // TUPLE(INTEGER, VARCHAR): an array is the value, like ClickHouse's Tuple.
  tuple: chType("other", { wholeValue: true }),
  enum: chType("string"),
  variant: plain("other"),
  geometry: plain("other"),
};

// Spanner, GoogleSQL dialect: "Data types" in the reference (see
// docs/column-types.md). No aliases — INTEGER, DECIMAL, DATETIME are refused as
// column types (measured on the emulator). ARRAY<T> names its element type in
// angle brackets, which a declaration here cannot hold; an `auto` parameter
// binds a JS array as an ARRAY of what its elements are.
TYPES.spanner = {
  bool: plain("boolean"),
  int64: int(...INT64),
  float32: { ...plain("number"), maxAbs: FLOAT32_MAX, special: NUMERIC_SPECIALS },
  float64: { ...plain("number"), maxAbs: 1.7976931348623157e308, special: NUMERIC_SPECIALS },
  // Fixed at precision 38, scale 9: NUMERIC(p,s) is a syntax error. More than
  // nine fractional digits are refused by the server ("Could not parse").
  numeric: { category: "number", args: "none", exact: true, defaultPrecision: 38, defaultScale: 9 },
  // STRING(n) counts Unicode characters, n 1 … 2621440, or STRING(MAX); bare
  // STRING is refused as a column, so a bare declaration checks the maximum.
  string: text(2621440, "chars", undefined, { allowsMax: true }),
  bytes: bin(10485760, undefined, { allowsMax: true }),
  json: plain("json"),
  date: { ...plain("date"), minDate: "0001-01-01T00:00:00.000Z", maxDate: "9999-12-31T00:00:00.000Z" },
  // Nanoseconds: text keeps the six digits past a Date's milliseconds.
  timestamp: {
    ...plain("date"),
    keepsText: true,
    minDate: "0001-01-01T00:00:00.000Z",
    maxDate: "9999-12-31T23:59:59.999Z",
  },
  uuid: {
    category: "string",
    args: "none",
    normalise: "uuid",
    pattern: UUID_HEX,
    patternName: "a uuid",
  },
};

/** Every type a database offers, keyed by its canonical name. */
function typesFor(database) {
  const types = byDatabase(TYPES, database);
  if (!types) throw new Error(`Unknown database: ${database}`);
  return types;
}

// One flattened name -> canonical-name map per database, built on first use.
// Aliases are common enough in saved flows (`int` for `integer`, `dec` for
// `numeric`) that resolving them by scan on every message would be waste.
const lookups = new Map();

function lookupFor(database) {
  let lookup = lookups.get(database);
  if (lookup) return lookup;

  lookup = new Map();
  const types = typesFor(database);
  for (const [name, spec] of Object.entries(types)) {
    // Lower case: ClickHouse's names are mixed case, every other catalogue's are not.
    lookup.set(name.toLowerCase(), name);
    for (const alias of spec.aliases || []) if (!lookup.has(alias)) lookup.set(alias, name);
  }
  lookups.set(database, lookup);
  return lookup;
}

/**
 * Finds a type by any of its spellings, case- and whitespace-insensitively.
 *
 * @returns {{name: string, spec: ColumnType}|undefined}
 */
function resolveType(database, name) {
  if (typeof name !== "string") return undefined;
  const key = name.trim().toLowerCase().replace(/\s+/g, " ");
  const canonical = lookupFor(database).get(key);
  return canonical === undefined ? undefined : { name: canonical, spec: typesFor(database)[canonical] };
}

/** -1, 0 or 1 for two dotted versions, compared as numbers: 10.10 is past 10.9. */
function compareVersions(a, b) {
  const x = String(a).split(".").map(Number);
  const y = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** Whether a server of this version has the type at all. */
function availableIn(spec, version) {
  return !spec.since || !version || compareVersions(version, spec.since) >= 0;
}

/** The latest date the type holds on a server of this version. */
function maxDateIn(spec, version) {
  for (const [before, maxDate] of Object.entries(spec.maxDateBefore || {})) {
    if (version && compareVersions(version, before) < 0) return maxDate;
  }
  return spec.maxDate;
}

module.exports = {
  compareVersions,
  availableIn,
  maxDateIn,
  TYPES,
  CATEGORIES,
  typesFor,
  resolveType,
};
