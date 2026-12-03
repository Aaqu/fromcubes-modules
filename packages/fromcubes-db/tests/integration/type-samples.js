/**
 * One value per catalogued column type, per product — what a flow would send
 * for a parameter declared with that type. contract.js runs each one the way
 * the query node does: `coerceParam` with the declared type, then an INSERT into
 * a column of that very type, then a SELECT. A type with no sample here fails
 * the suite, so nothing can be added to lib/sql/types.js without proving that a
 * value checked against it really binds on the server.
 *
 * Fields of a sample:
 *   value   what arrives from the flow
 *   decl    the column declaration (default: as contract.js derives it)
 *   as      the declared parameter type (default: `decl`)
 *   expr    the VALUES expression (default `:v`) — the SQL a user would write
 *           for a type that needs a constructor, such as ST_GeomFromText(:v)
 *   read    the SELECT expression (default `c`), usually a cast to the
 *           server's own text form, so what is compared is what was stored
 *   back    expected result of `read`, after `normalise()` in contract.js
 */

const UUID = "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11";
const BYTES = Buffer.from([0, 1, 127, 128, 255]);
const DAY = "2026-11-28";
const STAMP = "2026-11-28T10:20:30.123Z";

// PostgreSQL and CockroachDB share most of their spellings.
const PG_COMMON = {
  varchar: [{ value: "żółw", decl: "varchar(10)", back: "żółw" }],
  char: [{ value: "ab", decl: "char(4)", read: "c::text", back: "ab" }],
  text: [{ value: "żółć 🙈", back: "żółć 🙈" }],
  real: [{ value: 1.5, read: "c::text", back: "1.5" }],
  "double precision": [{ value: 0.1, read: "c::text", back: "0.1" }],
  boolean: [{ value: true, read: "c::text", back: "true" }],
  date: [
    { value: DAY, read: "c::text", back: DAY },
    { value: new Date("2026-11-28T00:00:00.000Z"), read: "c::text", back: DAY },
  ],
  time: [{ value: "10:20:30.123456", decl: "time(6)", read: "c::text", back: "10:20:30.123456" }],
  "time with time zone": [{ value: "10:20:30+02:00", read: "c::text" }],
  timestamp: [
    { value: STAMP, read: "c::text", back: "2026-11-28 10:20:30.123" },
    // Six fractional digits are what the column keeps; a Date would drop three.
    { value: "2026-11-28T10:20:30.123456", read: "c::text", back: "2026-11-28 10:20:30.123456" },
  ],
  "timestamp with time zone": [
    { value: STAMP, read: "(c AT TIME ZONE 'UTC')::text", back: "2026-11-28 10:20:30.123" },
    { value: "2026-11-28T10:20:30.123456Z", read: "(c AT TIME ZONE 'UTC')::text", back: "2026-11-28 10:20:30.123456" },
    {
      value: "2026-11-28T12:20:30.123456+02:00",
      read: "(c AT TIME ZONE 'UTC')::text",
      back: "2026-11-28 10:20:30.123456",
    },
  ],
  interval: [{ value: "P1DT2H", read: "c::text" }],
  jsonb: [
    { value: { a: 1 }, read: "c::text", back: '{"a": 1}' },
    { value: [1, 2], read: "c::text", back: "[1, 2]" },
  ],
  uuid: [
    { value: UUID, read: "c::text", back: UUID },
    { value: `{${UUID.toUpperCase()}}`, read: "c::text", back: UUID },
  ],
  inet: [{ value: "192.168.0.1/24", read: "c::text", back: "192.168.0.1/24" }],
  bit: [{ value: "101", decl: "bit(3)", read: "c::text", back: "101" }],
  "bit varying": [{ value: "10101", decl: "bit varying(8)", read: "c::text", back: "10101" }],
};

export const SAMPLES = {
  postgres: {
    ...PG_COMMON,
    // json keeps the text it was given, byte for byte.
    json: [
      { value: { a: 1, b: [1, 2] }, read: "c::text", back: '{"a":1,"b":[1,2]}' },
      // An array is the value of a json column, never a list of values.
      { value: [1, "two"], read: "c::text", back: '[1,"two"]' },
    ],
    smallint: [{ value: 42 }],
    integer: [{ value: 42 }],
    bigint: [{ value: "9007199254740993", read: "c::text", back: "9007199254740993" }],
    smallserial: [{ value: 1 }],
    serial: [{ value: 1 }],
    bigserial: [{ value: 9007199254740993n, read: "c::text", back: "9007199254740993" }],
    numeric: [
      {
        value: "123456789012345678901234567890.0123456789",
        decl: "numeric(40,10)",
        read: "c::text",
        back: "123456789012345678901234567890.0123456789",
      },
      { value: "NaN", decl: "numeric", read: "c::text", back: "NaN" },
    ],
    bytea: [{ value: BYTES, read: "encode(c, 'hex')", back: "00017f80ff" }],
    xml: [{ value: "<a>1</a>", read: "c::text", back: "<a>1</a>" }],
    money: [{ value: "1234.56", read: "c::numeric::text", back: "1234.56" }],
    cidr: [{ value: "10.0.0.0/8", read: "c::text", back: "10.0.0.0/8" }],
    macaddr: [{ value: "08:00:2b:01:02:03", read: "c::text", back: "08:00:2b:01:02:03" }],
    macaddr8: [{ value: "08:00:2b:01:02:03:04:05", read: "c::text", back: "08:00:2b:01:02:03:04:05" }],
    tsvector: [{ value: "a fat cat", read: "c::text", back: "'a' 'cat' 'fat'" }],
    tsquery: [{ value: "fat & cat", read: "c::text", back: "'fat' & 'cat'" }],
    point: [{ value: "(1,2)", read: "c::text", back: "(1,2)" }],
    line: [{ value: "{1,-1,0}", read: "c::text", back: "{1,-1,0}" }],
    lseg: [{ value: "[(0,0),(1,1)]", read: "c::text", back: "[(0,0),(1,1)]" }],
    box: [{ value: "(1,1),(0,0)", read: "c::text", back: "(1,1),(0,0)" }],
    path: [{ value: "[(0,0),(1,1)]", read: "c::text", back: "[(0,0),(1,1)]" }],
    polygon: [{ value: "((0,0),(1,1),(1,0))", read: "c::text", back: "((0,0),(1,1),(1,0))" }],
    circle: [{ value: "<(0,0),1>", read: "c::text", back: "<(0,0),1>" }],
    pg_lsn: [{ value: "16/B374D848", read: "c::text", back: "16/B374D848" }],
    jsonpath: [{ value: "$.a[*] ? (@ > 1)", read: "c::text", back: '$."a"[*]?(@ > 1)' }],
    int4range: [{ value: "[1,10)", read: "c::text", back: "[1,10)" }],
    int8range: [{ value: "[1,9007199254740993)", read: "c::text", back: "[1,9007199254740993)" }],
    numrange: [{ value: "[1.5,2.5]", read: "c::text", back: "[1.5,2.5]" }],
    tsrange: [
      { value: "[2026-01-01,2026-02-01)", read: "c::text", back: '["2026-01-01 00:00:00","2026-02-01 00:00:00")' },
    ],
    tstzrange: [
      { value: "[2026-01-01 00:00Z,2026-02-01 00:00Z)", read: "(upper(c) - lower(c))::text", back: "31 days" },
    ],
    daterange: [{ value: "[2026-01-01,2026-02-01)", read: "c::text", back: "[2026-01-01,2026-02-01)" }],
    int4multirange: [{ value: "{[1,3),[5,7)}", read: "c::text", back: "{[1,3),[5,7)}" }],
    int8multirange: [{ value: "{[1,3)}", read: "c::text", back: "{[1,3)}" }],
    nummultirange: [{ value: "{[1.5,2.5]}", read: "c::text", back: "{[1.5,2.5]}" }],
    tsmultirange: [{ value: "{[2026-01-01,2026-01-02)}", read: "c::text" }],
    tstzmultirange: [{ value: "{[2026-01-01 00:00Z,2026-01-02 00:00Z)}", read: "c::text" }],
    datemultirange: [{ value: "{[2026-01-01,2026-01-03)}", read: "c::text", back: "{[2026-01-01,2026-01-03)}" }],
  },

  cockroachdb: {
    ...PG_COMMON,
    // CockroachDB's json is jsonb under another name.
    json: [
      { value: { a: 1, b: [1, 2] }, read: "c::text", back: '{"a": 1, "b": [1, 2]}' },
      { value: [1, "two"], read: "c::text", back: '[1, "two"]' },
    ],
    string: [{ value: "żółw", decl: "string(10)", back: "żółw" }],
    smallserial: [{ value: 1 }],
    serial: [{ value: 9007199254740993n, read: "c::text", back: "9007199254740993" }],
    serial4: [{ value: 1 }],
    bigserial: [{ value: 1 }],
    int: [{ value: "9007199254740993", read: "c::text", back: "9007199254740993" }],
    int2: [{ value: 42 }],
    int4: [{ value: 42 }],
    int8: [{ value: 42 }],
    decimal: [
      {
        value: "123456789012345678901234567890.0123456789",
        decl: "decimal(40,10)",
        read: "c::text",
        back: "123456789012345678901234567890.0123456789",
      },
    ],
    bytes: [{ value: BYTES, read: "encode(c, 'hex')", back: "00017f80ff" }],
    geometry: [{ value: "POINT(1 2)", read: "st_astext(c)", back: "POINT (1 2)" }],
    geography: [{ value: "POINT(1 2)", read: "st_astext(c)", back: "POINT (1 2)" }],
    box2d: [{ value: "BOX(1 2,3 4)", read: "c::text", back: "BOX(1 2,3 4)" }],
    citext: [{ value: "MiXeD", read: "c::text", back: "MiXeD" }],
    ltree: [{ value: "top.science.astronomy", read: "c::text", back: "top.science.astronomy" }],
    pg_lsn: [{ value: "16/B374D848", read: "c::text", back: "16/B374D848" }],
    tsvector: [{ value: "a fat cat", read: "c::text", back: "'a' 'cat' 'fat'" }],
    tsquery: [{ value: "fat & cat", read: "c::text", back: "'fat' & 'cat'" }],
    vector: [{ value: [1, 2.5, -3], decl: "vector(3)", read: "c::text", back: "[1,2.5,-3]" }],
  },

  mysql: mysqlFamily({
    // MySQL normalises JSON on the way in.
    json: [
      { value: { a: 1 }, read: "CAST(c AS CHAR)", back: '{"a": 1}' },
      { value: [1, "two"], read: "CAST(c AS CHAR)", back: '[1, "two"]' },
    ],
    // Bound as its float32 bytes, so no STRING_TO_VECTOR() is needed.
    vector: [
      {
        value: [1, 2.5, -3],
        decl: "vector(3)",
        read: "VECTOR_TO_STRING(c)",
        back: "[1.00000e+00,2.50000e+00,-3.00000e+00]",
      },
    ],
  }),

  // TiDB: MySQL's list; the differences are set where the run showed them.
  tidb: mysqlFamily({
    json: [
      { value: { a: 1 }, read: "CAST(c AS CHAR)", back: '{"a": 1}' },
      { value: [1, "two"], read: "CAST(c AS CHAR)", back: '[1, "two"]' },
    ],
    vector: [{ value: [1, 2.5, -3], decl: "vector(3)", read: "CAST(c AS CHAR)", back: "[1,2.5,-3]" }],
  }),

  mariadb: mysqlFamily({
    // JSON is LONGTEXT here: stored as sent.
    json: [
      { value: { a: 1 }, read: "CAST(c AS CHAR)", back: '{"a":1}' },
      { value: [1, "two"], read: "CAST(c AS CHAR)", back: '[1,"two"]' },
    ],
    uuid: [
      { value: UUID, read: "CAST(c AS CHAR)", back: UUID },
      { value: UUID.replace(/-/g, ""), read: "CAST(c AS CHAR)", back: UUID },
    ],
    inet4: [{ value: "192.168.0.1", read: "CAST(c AS CHAR)", back: "192.168.0.1" }],
    inet6: [{ value: "2001:db8::1", read: "CAST(c AS CHAR)", back: "2001:db8::1" }],
    vector: [{ value: [1, 2.5, -3], decl: "vector(3)", read: "VEC_ToText(c)", back: "[1,2.5,-3]" }],
    xmltype: [{ value: '<a b="1">żółw</a>', read: "CAST(c AS CHAR)", back: '<a b="1">żółw</a>' }],
  }),

  mssql: {
    bit: [{ value: true, read: "CAST(c AS int)", back: "1" }],
    tinyint: [{ value: 255 }],
    smallint: [{ value: 42 }],
    int: [{ value: 42 }],
    bigint: [
      { value: "9007199254740993", read: "CAST(c AS varchar(30))", back: "9007199254740993" },
      { value: 9007199254740993n, read: "CAST(c AS varchar(30))", back: "9007199254740993" },
    ],
    decimal: [
      {
        value: "1234567890123456789012345678.0123456789",
        decl: "decimal(38,10)",
        read: "CAST(c AS varchar(50))",
        back: "1234567890123456789012345678.0123456789",
      },
      // Without arguments decimal is decimal(18,0).
      { value: "123456789012345678", decl: "decimal", read: "CAST(c AS varchar(50))", back: "123456789012345678" },
    ],
    numeric: [
      {
        value: "1234567890123456789012345678.0123456789",
        decl: "numeric(38,10)",
        read: "CAST(c AS varchar(50))",
        back: "1234567890123456789012345678.0123456789",
      },
    ],
    money: [{ value: "922337203685477.5807", read: "CONVERT(varchar(30), c, 2)", back: "922337203685477.5807" }],
    smallmoney: [{ value: "-214748.3648", read: "CONVERT(varchar(30), c, 2)", back: "-214748.3648" }],
    float: [{ value: 0.1, decl: "float(53)", read: "CONVERT(varchar(30), c, 3)", back: "1.0000000000000001e-001" }],
    real: [{ value: 1.5, read: "CAST(c AS varchar(30))", back: "1.5" }],
    date: [
      { value: DAY, read: "CONVERT(varchar(30), c, 23)", back: DAY },
      { value: "0001-01-01", read: "CONVERT(varchar(30), c, 23)", back: "0001-01-01" },
    ],
    time: [{ value: "10:20:30.1234567", decl: "time(7)", read: "CONVERT(varchar(30), c)", back: "10:20:30.1234567" }],
    datetime2: [
      { value: STAMP, decl: "datetime2(7)", read: "CONVERT(varchar(40), c, 126)", back: "2026-11-28T10:20:30.1230000" },
      {
        value: "2026-11-28T10:20:30.1234567",
        decl: "datetime2(7)",
        read: "CONVERT(varchar(40), c, 126)",
        back: "2026-11-28T10:20:30.1234567",
      },
    ],
    datetimeoffset: [
      {
        value: "2026-11-28T10:20:30.1234567+02:00",
        decl: "datetimeoffset(7)",
        read: "CAST(c AS varchar(40))",
        back: "2026-11-28 10:20:30.1234567 +02:00",
      },
    ],
    datetime: [{ value: STAMP, read: "CONVERT(varchar(40), c, 126)", back: "2026-11-28T10:20:30.123" }],
    smalldatetime: [
      { value: "2026-11-28T10:20:00Z", read: "CONVERT(varchar(40), c, 126)", back: "2026-11-28T10:20:00" },
    ],
    char: [{ value: "ab", decl: "char(4)", back: "ab" }],
    varchar: [{ value: "abc", decl: "varchar(10)", back: "abc" }],
    text: [{ value: "abc", read: "CAST(c AS varchar(max))", back: "abc" }],
    nchar: [{ value: "żó", decl: "nchar(4)", back: "żó" }],
    nvarchar: [
      { value: "żółć 🙈", decl: "nvarchar(10)", back: "żółć 🙈" },
      { value: "x".repeat(5000), decl: "nvarchar(max)", read: "CAST(LEN(c) AS varchar(10))", back: "5000" },
    ],
    ntext: [{ value: "żółć", read: "CAST(c AS nvarchar(max))", back: "żółć" }],
    sysname: [{ value: "name", back: "name" }],
    binary: [{ value: BYTES, decl: "binary(5)", read: "CONVERT(varchar(20), c, 2)", back: "00017F80FF" }],
    varbinary: [{ value: BYTES, decl: "varbinary(max)", read: "CONVERT(varchar(20), c, 2)", back: "00017F80FF" }],
    image: [{ value: BYTES, read: "CONVERT(varchar(20), CAST(c AS varbinary(max)), 2)", back: "00017F80FF" }],
    uniqueidentifier: [{ value: UUID, read: "LOWER(CAST(c AS char(36)))", back: UUID }],
    xml: [{ value: "<a>1</a>", read: "CAST(c AS nvarchar(max))", back: "<a>1</a>" }],
    json: [
      { value: { a: 1 }, read: "CAST(c AS nvarchar(max))", back: '{"a":1}' },
      { value: [1, 2], read: "CAST(c AS nvarchar(max))", back: "[1,2]" },
    ],
    sql_variant: [{ value: "abc", read: "CAST(c AS nvarchar(10))", back: "abc" }],
    // rowversion is written by the server; a flow only ever reads or compares it.
    rowversion: [{ value: null, expr: "DEFAULT", read: "CAST(DATALENGTH(c) AS varchar(5))", back: "8" }],
    hierarchyid: [{ value: "/1/2/", read: "c.ToString()", back: "/1/2/" }],
    geography: [
      { value: "POINT(1 2)", expr: "geography::STGeomFromText(:v, 4326)", read: "c.STAsText()", back: "POINT (1 2)" },
    ],
    geometry: [
      { value: "POINT(1 2)", expr: "geometry::STGeomFromText(:v, 0)", read: "c.STAsText()", back: "POINT (1 2)" },
    ],
    vector: [
      {
        value: [1, 2.5, -3],
        decl: "vector(3)",
        read: "CAST(c AS nvarchar(max))",
        back: "[1.0000000e+000,2.5000000e+000,-3.0000000e+000]",
      },
    ],
  },

  oracle: {
    varchar2: [{ value: "żółw", decl: "varchar2(20)", back: "żółw" }],
    nvarchar2: [{ value: "żółw", decl: "nvarchar2(10)", back: "żółw" }],
    char: [{ value: "ab", decl: "char(4)", read: "RTRIM(c)", back: "ab" }],
    nchar: [{ value: "żó", decl: "nchar(4)", read: "RTRIM(c)", back: "żó" }],
    number: [
      {
        value: "99999999999999999999999999999999999999",
        decl: "number(38,0)",
        read: "TO_CHAR(c, 'FM99999999999999999999999999999999999999')",
        back: "99999999999999999999999999999999999999",
      },
      { value: "1234.5678", decl: "number(10,4)", read: "TO_CHAR(c, 'FM999999.0000')", back: "1234.5678" },
    ],
    float: [{ value: 0.5, decl: "float(126)", read: "TO_CHAR(c, 'FM0.0')", back: "0.5" }],
    binary_float: [{ value: 1.5, read: "TO_CHAR(c, 'FM0.0')", back: "1.5" }],
    binary_double: [{ value: 0.25, read: "TO_CHAR(c, 'FM0.00')", back: "0.25" }],
    integer: [{ value: 42 }],
    date: [{ value: "2026-11-28T10:20:30Z", read: "TO_CHAR(c, 'YYYY-MM-DD HH24:MI:SS')", back: "2026-11-28 10:20:30" }],
    timestamp: [
      {
        value: "2026-11-28T10:20:30.123456789",
        decl: "timestamp(9)",
        read: "TO_CHAR(c, 'YYYY-MM-DD HH24:MI:SS.FF9')",
        back: "2026-11-28 10:20:30.123456789",
      },
      { value: STAMP, read: "TO_CHAR(c, 'YYYY-MM-DD HH24:MI:SS.FF3')", back: "2026-11-28 10:20:30.123" },
    ],
    "timestamp with time zone": [
      {
        value: "2026-11-28T10:20:30.123456+02:00",
        read: "TO_CHAR(c, 'YYYY-MM-DD HH24:MI:SS.FF6 TZH:TZM')",
        back: "2026-11-28 10:20:30.123456 +02:00",
      },
    ],
    "timestamp with local time zone": [
      {
        value: STAMP,
        read: "TO_CHAR(SYS_EXTRACT_UTC(CAST(c AS TIMESTAMP WITH TIME ZONE)), 'YYYY-MM-DD HH24:MI:SS.FF3')",
        back: "2026-11-28 10:20:30.123",
      },
    ],
    "interval year to month": [{ value: "4-2", read: "TO_CHAR(c)", back: "+04-02" }],
    "interval day to second": [{ value: "4 5:12:10.222", read: "TO_CHAR(c)", back: "+04 05:12:10.222000" }],
    raw: [{ value: BYTES, decl: "raw(10)", read: "RAWTOHEX(c)", back: "00017F80FF" }],
    "long raw": [{ value: BYTES }],
    long: [{ value: "abc" }],
    blob: [{ value: BYTES, read: "RAWTOHEX(DBMS_LOB.SUBSTR(c))", back: "00017F80FF" }],
    clob: [{ value: "żółć", read: "TO_CHAR(c)", back: "żółć" }],
    nclob: [{ value: "żółć", read: "TO_CHAR(c)", back: "żółć" }],
    // A locator to a file that need not exist: only that it is stored is asked.
    bfile: [{ value: "x.txt", expr: "BFILENAME('DATA_PUMP_DIR', :v)", read: "NVL2(c, 'set', 'null')", back: "set" }],
    rowid: [{ value: "AAAR3sAAEAAAACXAAA", read: "ROWIDTOCHAR(c)", back: "AAAR3sAAEAAAACXAAA" }],
    urowid: [{ value: "AAAR3sAAEAAAACXAAA", decl: "urowid(100)", read: "ROWIDTOCHAR(c)", back: "AAAR3sAAEAAAACXAAA" }],
    json: [
      { value: { a: 1 }, read: "JSON_SERIALIZE(c)", back: '{"a":1}' },
      { value: [1, 2], read: "JSON_SERIALIZE(c)", back: "[1,2]" },
    ],
    boolean: [
      { value: true, read: "CASE WHEN c THEN 'y' ELSE 'n' END", back: "y" },
      { value: "false", read: "CASE WHEN c THEN 'y' ELSE 'n' END", back: "n" },
    ],
    xmltype: [{ value: "<a>1</a>", read: "XMLSERIALIZE(CONTENT c AS VARCHAR2(100))", back: "<a>1</a>" }],
    vector: [
      {
        value: [1, 2.5, -3],
        decl: "vector(3, float32)",
        read: "VECTOR_SERIALIZE(c RETURNING VARCHAR2(200))",
        back: "[1.0E+000,2.5E+000,-3.0E+000]",
      },
    ],
  },

  sqlite: {
    integer: [{ value: "9007199254740993", read: "CAST(c AS TEXT)", back: "9007199254740993" }],
    real: [{ value: 1.5, back: "1.5" }],
    text: [{ value: "żółć 🙈", decl: "text", back: "żółć 🙈" }],
    blob: [{ value: BYTES, read: "hex(c)", back: "00017F80FF" }],
    numeric: [{ value: "1.25", back: "1.25" }],
    varchar: [{ value: "abc", decl: "varchar(10)", back: "abc" }],
    char: [{ value: "a", decl: "char(1)", back: "a" }],
    boolean: [{ value: true, back: "1" }],
    date: [{ value: DAY, back: "2026-11-28T00:00:00.000Z" }],
    datetime: [{ value: STAMP, back: STAMP }],
    json: [
      { value: { a: 1 }, back: '{"a":1}' },
      { value: [1, 2], back: "[1,2]" },
    ],
  },
};

// YugabyteDB: PostgreSQL's list; the differences are set where the run showed them.
SAMPLES.yugabytedb = {
  ...SAMPLES.postgres,
  numeric: SAMPLES.postgres.numeric.filter((s) => s.value !== "NaN"),
};

// Vitess: MySQL's list, stored by MySQL behind it.
SAMPLES.vitess = SAMPLES.mysql;

// OceanBase: MySQL's list; the differences are set where the run showed them.
SAMPLES.oceanbase = {
  ...SAMPLES.mysql,
  // No ST_NumGeometries; ST_AsText spells each point in brackets.
  multipoint: [
    {
      value: "MULTIPOINT(0 0,1 1)",
      expr: "ST_GeomFromText(:v)",
      read: "ST_AsText(c)",
      back: "MULTIPOINT((0 0),(1 1))",
    },
  ],
};

// TimescaleDB: PostgreSQL's list, on PostgreSQL itself.
SAMPLES.timescaledb = SAMPLES.postgres;

// CrateDB: its own list. A timestamp's text form is epoch milliseconds, so
// those are read as values (a Date) rather than as text.
SAMPLES.cratedb = {
  boolean: [{ value: true, back: "true" }],
  text: [{ value: "żółć 🙈", back: "żółć 🙈" }],
  varchar: [{ value: "żółw", decl: "varchar(10)", back: "żółw" }],
  char: [{ value: "ab", decl: "char(4)", back: "ab" }],
  byte: [{ value: -7 }],
  smallint: [{ value: 42 }],
  integer: [{ value: 42 }],
  bigint: [{ value: "9007199254740993", read: "c::text", back: "9007199254740993" }],
  real: [{ value: 1.5, read: "c::text", back: "1.5" }],
  "double precision": [{ value: 0.1, read: "c::text", back: "0.1" }],
  numeric: [
    {
      value: "1234567890123456789012345678.0123456789",
      decl: "numeric(38,10)",
      read: "c::text",
      back: "1234567890123456789012345678.0123456789",
    },
  ],
  date: [
    { value: DAY, back: "2026-11-28T00:00:00.000Z" },
    { value: new Date("2026-11-28T00:00:00.000Z"), back: "2026-11-28T00:00:00.000Z" },
  ],
  timestamp: [{ value: STAMP, back: STAMP }],
  "timestamp with time zone": [
    { value: STAMP, back: STAMP },
    { value: "2026-11-28T12:20:30.123+02:00", back: STAMP },
  ],
  bit: [{ value: "101", decl: "bit(3)", back: "101" }],
  ip: [
    { value: "192.168.0.1", back: "192.168.0.1" },
    { value: "::1", back: "::1" },
  ],
  uuid: [{ value: UUID, back: UUID }],
  object: [{ value: { a: 1, b: [1, 2] }, back: '{"a":1,"b":[1,2]}' }],
  geo_shape: [{ value: { type: "Point", coordinates: [1, 2] }, back: '{"coordinates":[1,2],"type":"Point"}' }],
  float_vector: [{ value: [1, 2.5, -3], decl: "float_vector(3)", back: "[1,2.5,-3]" }],
};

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
  delete SAMPLES.tidb[spatial];

/** MySQL and MariaDB: the same list, plus what each has on its own. */
function mysqlFamily(extra) {
  return {
    tinyint: [{ value: 7 }],
    bool: [{ value: true, read: "CAST(c AS CHAR)", back: "1" }],
    smallint: [{ value: 42 }],
    mediumint: [{ value: 42 }],
    int: [{ value: 42 }],
    bigint: [
      { value: "9007199254740993", read: "CAST(c AS CHAR)", back: "9007199254740993" },
      { value: "18446744073709551615", decl: "bigint unsigned", read: "CAST(c AS CHAR)", back: "18446744073709551615" },
    ],
    decimal: [
      {
        value: "12345678901234567890123456789012345.123456789012345678901234567890",
        decl: "decimal(65,30)",
        read: "CAST(c AS CHAR)",
        back: "12345678901234567890123456789012345.123456789012345678901234567890",
      },
    ],
    float: [{ value: 1.5, read: "CAST(c AS CHAR)", back: "1.5" }],
    double: [{ value: 0.1, read: "CAST(c AS CHAR)", back: "0.1" }],
    bit: [
      { value: "101", decl: "bit(3)", read: "CAST(c + 0 AS CHAR)", back: "5" },
      { value: 5, decl: "bit(3)", read: "CAST(c + 0 AS CHAR)", back: "5" },
    ],
    char: [{ value: "żó", decl: "char(4)", back: "żó" }],
    varchar: [{ value: "żółw", decl: "varchar(10)", back: "żółw" }],
    tinytext: [{ value: "abc", back: "abc" }],
    text: [{ value: "żółć 🙈", back: "żółć 🙈" }],
    mediumtext: [{ value: "abc", back: "abc" }],
    longtext: [{ value: "abc", back: "abc" }],
    binary: [{ value: BYTES, decl: "binary(5)", read: "HEX(c)", back: "00017F80FF" }],
    varbinary: [{ value: BYTES, decl: "varbinary(10)", read: "HEX(c)", back: "00017F80FF" }],
    tinyblob: [{ value: BYTES, read: "HEX(c)", back: "00017F80FF" }],
    blob: [{ value: BYTES, read: "HEX(c)", back: "00017F80FF" }],
    mediumblob: [{ value: BYTES, read: "HEX(c)", back: "00017F80FF" }],
    longblob: [{ value: BYTES, read: "HEX(c)", back: "00017F80FF" }],
    enum: [{ value: "b", decl: "ENUM('a','b')", as: "enum", back: "b" }],
    set: [
      { value: ["a", "b"], decl: "SET('a','b')", as: "set", back: "a,b" },
      { value: "b", decl: "SET('a','b')", as: "set", back: "b" },
    ],
    date: [{ value: DAY, read: "CAST(c AS CHAR)", back: DAY }],
    datetime: [
      { value: STAMP, decl: "datetime(3)", read: "CAST(c AS CHAR)", back: "2026-11-28 10:20:30.123" },
      {
        value: "2026-11-28T10:20:30.123456",
        decl: "datetime(6)",
        read: "CAST(c AS CHAR)",
        back: "2026-11-28 10:20:30.123456",
      },
    ],
    timestamp: [
      { value: STAMP, decl: "timestamp(3)", read: "CAST(UNIX_TIMESTAMP(c) AS CHAR)", back: "1795861230.123" },
    ],
    time: [{ value: "-838:59:59", read: "CAST(c AS CHAR)", back: "-838:59:59" }],
    year: [{ value: 2026, read: "CAST(c AS CHAR)", back: "2026" }],
    geometry: [{ value: "POINT(1 2)", expr: "ST_GeomFromText(:v)", read: "ST_AsText(c)", back: "POINT(1 2)" }],
    point: [{ value: "POINT(1 2)", expr: "ST_GeomFromText(:v)", read: "ST_AsText(c)", back: "POINT(1 2)" }],
    linestring: [
      { value: "LINESTRING(0 0,1 1)", expr: "ST_GeomFromText(:v)", read: "ST_AsText(c)", back: "LINESTRING(0 0,1 1)" },
    ],
    polygon: [
      {
        value: "POLYGON((0 0,1 0,1 1,0 0))",
        expr: "ST_GeomFromText(:v)",
        read: "ST_AsText(c)",
        back: "POLYGON((0 0,1 0,1 1,0 0))",
      },
    ],
    multipoint: [{ value: "MULTIPOINT(0 0,1 1)", expr: "ST_GeomFromText(:v)", read: "ST_NumGeometries(c)", back: "2" }],
    multilinestring: [{ value: "MULTILINESTRING((0 0,1 1))", expr: "ST_GeomFromText(:v)", read: "ST_AsText(c)" }],
    multipolygon: [{ value: "MULTIPOLYGON(((0 0,1 0,1 1,0 0)))", expr: "ST_GeomFromText(:v)", read: "ST_AsText(c)" }],
    geometrycollection: [
      { value: "GEOMETRYCOLLECTION(POINT(1 2))", expr: "ST_GeomFromText(:v)", read: "ST_AsText(c)" },
    ],
    ...extra,
  };
}

// Firebird: CAST(… AS VARCHAR) is its own text form; HEX_ENCODE (4.0+) shows the bytes.
const FB_TEXT = "CAST(c AS VARCHAR(80))";
const FB_HEX = "HEX_ENCODE(c)";
SAMPLES.firebird = {
  smallint: [{ value: 42 }],
  integer: [{ value: 42 }],
  bigint: [{ value: "9223372036854775807", read: FB_TEXT, back: "9223372036854775807" }],
  int128: [
    {
      value: "170141183460469231731687303715884105727",
      read: FB_TEXT,
      back: "170141183460469231731687303715884105727",
    },
  ],
  numeric: [
    { value: "1234.5678", decl: "numeric(10,4)", read: FB_TEXT, back: "1234.5678" },
    {
      value: "12345678901234567890123456789012345678",
      decl: "numeric(38,0)",
      read: FB_TEXT,
      back: "12345678901234567890123456789012345678",
    },
  ],
  decimal: [{ value: "1234.5678", decl: "decimal(10,4)", read: FB_TEXT, back: "1234.5678" }],
  decfloat: [
    {
      value: "1234567890123456789012345678901234",
      decl: "decfloat(34)",
      read: FB_TEXT,
      back: "1234567890123456789012345678901234",
    },
  ],
  float: [{ value: 1.5, decl: "float(24)", read: FB_TEXT, back: "1.5000000" }],
  "double precision": [{ value: 0.25, read: FB_TEXT, back: "0.2500000000000000" }],
  date: [
    { value: DAY, read: FB_TEXT, back: DAY },
    { value: new Date("2026-11-28T00:00:00.000Z"), read: FB_TEXT, back: DAY },
  ],
  timestamp: [
    { value: STAMP, read: FB_TEXT, back: "2026-11-28 10:20:30.1230" },
    // Four fractional digits are what the column keeps; a Date would drop one.
    { value: "2026-11-28T10:20:30.1234", read: FB_TEXT, back: "2026-11-28 10:20:30.1234" },
  ],
  "timestamp with time zone": [
    { value: STAMP, read: "CAST(c AT TIME ZONE 'UTC' AS VARCHAR(80))", back: "2026-11-28 10:20:30.1230 UTC" },
    {
      value: "2026-11-28T12:20:30.1234+02:00",
      read: "CAST(c AS VARCHAR(80))",
      back: "2026-11-28 12:20:30.1234 +02:00",
    },
  ],
  time: [{ value: "10:20:30.1234", read: FB_TEXT, back: "10:20:30.1234" }],
  "time with time zone": [{ value: "10:20:30+02:00", read: FB_TEXT }],
  char: [{ value: "ab", decl: "char(4)", read: "TRIM(c)", back: "ab" }],
  varchar: [{ value: "żółw", decl: "varchar(10)", back: "żółw" }],
  nchar: [{ value: "àé", decl: "nchar(4)", read: "TRIM(c)", back: "àé" }],
  "nchar varying": [{ value: "àé", decl: "nchar varying(10)", back: "àé" }],
  binary: [{ value: BYTES, decl: "binary(5)", read: FB_HEX, back: "00017F80FF" }],
  varbinary: [{ value: BYTES, decl: "varbinary(10)", read: FB_HEX, back: "00017F80FF" }],
  boolean: [
    { value: true, read: "CASE WHEN c THEN 'y' ELSE 'n' END", back: "y" },
    { value: "false", read: "CASE WHEN c THEN 'y' ELSE 'n' END", back: "n" },
  ],
  blob: [{ value: BYTES, back: "00017F80FF" }],
  "blob sub_type text": [{ value: "żółć 🙈", back: "żółć 🙈" }],
};

// ClickHouse: toString(c) is its own text form. Every value travels as a
// Nullable(String) parameter and the server converts it to the column's type.
const CH = "toString(c)";
const CH_BIG = "170141183460469231731687303715884105727";
SAMPLES.clickhouse = {
  Int8: [{ value: 42, read: CH, back: "42" }],
  Int16: [{ value: 42, read: CH, back: "42" }],
  Int32: [{ value: 42, read: CH, back: "42" }],
  Int64: [{ value: "9223372036854775807", read: CH, back: "9223372036854775807" }],
  Int128: [{ value: CH_BIG, read: CH, back: CH_BIG }],
  Int256: [{ value: `-${CH_BIG}${CH_BIG.slice(0, 30)}`, read: CH, back: `-${CH_BIG}${CH_BIG.slice(0, 30)}` }],
  UInt8: [{ value: 255, read: CH, back: "255" }],
  UInt16: [{ value: 2026, read: CH, back: "2026" }],
  UInt32: [{ value: "4294967295", read: CH, back: "4294967295" }],
  UInt64: [{ value: "18446744073709551615", read: CH, back: "18446744073709551615" }],
  UInt128: [{ value: CH_BIG, read: CH, back: CH_BIG }],
  UInt256: [{ value: `${CH_BIG}${CH_BIG.slice(0, 30)}`, read: CH, back: `${CH_BIG}${CH_BIG.slice(0, 30)}` }],
  Float32: [{ value: 1.5, read: CH, back: "1.5" }],
  Float64: [{ value: 0.1, read: CH, back: "0.1" }],
  BFloat16: [{ value: 1.5, read: CH, back: "1.5" }],
  Decimal: [
    { value: "1234.5678", decl: "Decimal(10,4)", read: CH, back: "1234.5678" },
    {
      value: "1234567890123456789012345678.0123456789",
      decl: "Decimal(38,10)",
      read: CH,
      back: "1234567890123456789012345678.0123456789",
    },
  ],
  Decimal32: [{ value: "1234.56", decl: "Decimal32(2)", read: CH, back: "1234.56" }],
  Decimal64: [{ value: "1234.56", decl: "Decimal64(2)", read: CH, back: "1234.56" }],
  Decimal128: [{ value: "1234.56", decl: "Decimal128(2)", read: CH, back: "1234.56" }],
  Decimal256: [{ value: "1234.56", decl: "Decimal256(2)", read: CH, back: "1234.56" }],
  Bool: [
    { value: true, read: CH, back: "true" },
    { value: "false", read: CH, back: "false" },
  ],
  String: [{ value: "żółć 🙈 \\ ' \n", back: "żółć 🙈 \\ '" }],
  FixedString: [{ value: "ab", decl: "FixedString(4)", read: "replaceAll(toString(c), '\\0', '')", back: "ab" }],
  UUID: [{ value: UUID, read: CH, back: UUID }],
  IPv4: [{ value: "10.0.0.1", read: CH, back: "10.0.0.1" }],
  IPv6: [{ value: "2001:db8::1", read: CH, back: "2001:db8::1" }],
  Date: [
    { value: DAY, read: CH, back: DAY },
    { value: new Date("2026-11-28T00:00:00.000Z"), read: CH, back: DAY },
  ],
  Date32: [{ value: "1900-01-01", read: CH, back: "1900-01-01" }],
  DateTime: [
    { value: "2026-11-28T10:20:30Z", read: CH, back: "2026-11-28 10:20:30" },
    { value: "2026-11-28T12:20:30+02:00", read: CH, back: "2026-11-28 10:20:30" },
  ],
  DateTime64: [
    { value: STAMP, decl: "DateTime64(3)", read: CH, back: "2026-11-28 10:20:30.123" },
    // Nine digits are what the column keeps; a Date would drop six.
    {
      value: "2026-11-28T10:20:30.123456789",
      decl: "DateTime64(9)",
      read: CH,
      back: "2026-11-28 10:20:30.123456789",
    },
  ],
  Time: [{ value: "10:20:30", read: CH, back: "10:20:30" }],
  Time64: [{ value: "10:20:30.123", decl: "Time64(3)", read: CH, back: "10:20:30.123" }],
  Enum8: [{ value: "b", decl: "Enum8('a' = 1, 'b' = 2)", read: CH, back: "b" }],
  Enum16: [{ value: "b", decl: "Enum16('a' = 1, 'b' = 2)", read: CH, back: "b" }],
  Enum: [{ value: "a", decl: "Enum('a' = 1, 'b' = 2)", read: CH, back: "a" }],
  JSON: [{ value: { a: "x" }, read: CH, back: '{"a":"x"}' }],
  Array: [{ value: [1, 2], decl: "Array(Int32)", read: CH, back: "[1,2]" }],
  Tuple: [{ value: [1, "a"], decl: "Tuple(Int32, String)", read: CH, back: "(1,'a')" }],
  Map: [{ value: { a: 1 }, decl: "Map(String, Int32)", read: CH, back: "{'a':1}" }],
  Variant: [{ value: "5", decl: "Variant(Int32, String)", read: CH }],
  Nullable: [
    { value: 42, decl: "Nullable(Int32)", read: CH, back: "42" },
    { value: null, decl: "Nullable(Int32)", back: null },
  ],
  LowCardinality: [{ value: "x", decl: "LowCardinality(String)", back: "x" }],
  QBit: [{ value: [1, 2.5, -3], decl: "QBit(Float32, 3)", read: CH }],
  ...Object.fromEntries(
    [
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
    ].map((unit) => [`Interval${unit}`, [{ value: 3, read: CH, back: "3" }]]),
  ),
  Point: [{ value: "(1,2)", read: CH, back: "(1,2)" }],
  Ring: [{ value: "[(0,0),(1,0),(1,1)]", read: CH, back: "[(0,0),(1,0),(1,1)]" }],
  LineString: [{ value: "[(0,0),(1,1)]", read: CH, back: "[(0,0),(1,1)]" }],
  MultiPoint: [{ value: "[(0,0),(1,1)]", read: CH, back: "[(0,0),(1,1)]" }],
  MultiLineString: [{ value: "[[(0,0),(1,1)]]", read: CH, back: "[[(0,0),(1,1)]]" }],
  Polygon: [{ value: "[[(0,0),(1,0),(1,1),(0,0)]]", read: CH, back: "[[(0,0),(1,0),(1,1),(0,0)]]" }],
  MultiPolygon: [{ value: "[[[(0,0),(1,0),(1,1),(0,0)]]]", read: CH, back: "[[[(0,0),(1,0),(1,1),(0,0)]]]" }],
  Geometry: [{ value: "(1,2)", read: CH }],
};

// DuckDB: CAST(c AS VARCHAR) is its own text form.
const DK = "CAST(c AS VARCHAR)";
SAMPLES.duckdb = {
  tinyint: [{ value: 42, read: DK, back: "42" }],
  smallint: [{ value: 42, read: DK, back: "42" }],
  integer: [{ value: 42, read: DK, back: "42" }],
  bigint: [{ value: "9223372036854775807", read: DK, back: "9223372036854775807" }],
  hugeint: [{ value: CH_BIG, read: DK, back: CH_BIG }],
  utinyint: [{ value: 255, read: DK, back: "255" }],
  usmallint: [{ value: 65535, read: DK, back: "65535" }],
  uinteger: [{ value: "4294967295", read: DK, back: "4294967295" }],
  ubigint: [{ value: "18446744073709551615", read: DK, back: "18446744073709551615" }],
  uhugeint: [
    { value: "340282366920938463463374607431768211455", read: DK, back: "340282366920938463463374607431768211455" },
  ],
  bignum: [{ value: `${CH_BIG}${CH_BIG}`, read: DK, back: `${CH_BIG}${CH_BIG}` }],
  decimal: [
    {
      value: "1234567890123456789012345678.0123456789",
      decl: "decimal(38,10)",
      read: DK,
      back: "1234567890123456789012345678.0123456789",
    },
    // A number goes as its own digits, never through a double's rounding.
    { value: 0.1, decl: "decimal(10,2)", read: DK, back: "0.10" },
  ],
  float: [
    { value: 1.5, read: DK, back: "1.5" },
    { value: "NaN", read: DK },
  ],
  double: [{ value: 0.1, read: DK, back: "0.1" }],
  boolean: [{ value: true, read: DK, back: "true" }],
  varchar: [{ value: "żółć 🙈 ' \\ $1", decl: "varchar", back: "żółć 🙈 ' \\ $1" }],
  blob: [{ value: BYTES, read: "hex(c)", back: "00017F80FF" }],
  bit: [{ value: "101", read: DK, back: "101" }],
  uuid: [{ value: `{${UUID.toUpperCase()}}`, read: DK, back: UUID }],
  json: [
    { value: { a: 1, b: [1, 2] }, read: DK, back: '{"a":1,"b":[1,2]}' },
    { value: [1, "two"], read: DK, back: '[1,"two"]' },
  ],
  date: [
    { value: DAY, read: DK, back: DAY },
    { value: new Date("2026-11-28T00:00:00.000Z"), read: DK, back: DAY },
  ],
  time: [{ value: "10:20:30.123456", read: DK, back: "10:20:30.123456" }],
  time_ns: [{ value: "10:20:30.123456789", read: DK, back: "10:20:30.123456789" }],
  "time with time zone": [{ value: "10:20:30+02:00", read: DK, back: "10:20:30+02" }],
  interval: [{ value: "1 day 2 hours", read: DK, back: "1 day 02:00:00" }],
  timestamp: [
    { value: STAMP, read: DK, back: "2026-11-28 10:20:30.123" },
    // Six fractional digits are what the column keeps; a Date would drop three.
    { value: "2026-11-28T10:20:30.123456", read: DK, back: "2026-11-28 10:20:30.123456" },
    // DuckDB's own cast would drop the offset unapplied; the adapter applies it.
    { value: "2026-11-28T12:20:30.123456+02:00", read: DK, back: "2026-11-28 10:20:30.123456" },
  ],
  timestamp_s: [{ value: "2026-11-28T10:20:30Z", read: DK, back: "2026-11-28 10:20:30" }],
  timestamp_ms: [{ value: STAMP, read: DK, back: "2026-11-28 10:20:30.123" }],
  timestamp_ns: [{ value: "2026-11-28T10:20:30.123456789", read: DK, back: "2026-11-28 10:20:30.123456789" }],
  "timestamp with time zone": [
    { value: STAMP, read: DK, back: "2026-11-28 10:20:30.123+00" },
    { value: "2026-11-28T12:20:30.123456+02:00", read: DK, back: "2026-11-28 10:20:30.123456+00" },
  ],
  timestamptz_ns: [
    { value: "2026-11-28T12:20:30.123456789+02:00", read: DK, back: "2026-11-28 10:20:30.123456789+00" },
  ],
  struct: [{ value: { a: 1, b: "x" }, decl: "STRUCT(a INTEGER, b VARCHAR)", read: DK, back: "{'a': 1, 'b': x}" }],
  map: [{ value: { a: 1 }, decl: "MAP(VARCHAR, INTEGER)", read: DK, back: "{a=1}" }],
  union: [{ value: 5, decl: "UNION(i INTEGER, s VARCHAR)", read: DK, back: "5" }],
  enum: [{ value: "b", decl: "ENUM('a', 'b')", read: DK, back: "b" }],
  tuple: [{ value: [1, "x"], decl: "TUPLE(INTEGER, VARCHAR)", read: DK }],
  variant: [{ value: "x", read: DK, back: "x" }],
  geometry: [{ value: "POINT (1 2)", read: DK, back: "POINT (1 2)" }],
};

// Spanner (GoogleSQL): CAST(c AS STRING) is its own text form.
const SP = "CAST(c AS STRING)";
// CAST of a TIMESTAMP prints it in America/Los_Angeles; this prints UTC, every digit kept.
const SPT = "FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E*SZ', c, 'UTC')";
SAMPLES.spanner = {
  bool: [{ value: true, read: SP, back: "true" }],
  int64: [{ value: "9223372036854775807", read: SP, back: "9223372036854775807" }],
  float32: [{ value: 1.5, read: SP, back: "1.5" }],
  float64: [
    { value: 0.1, read: SP, back: "0.1" },
    { value: "NaN", read: SP, back: "nan" },
  ],
  numeric: [
    {
      value: "12345678901234567890123456789.123456789",
      read: SP,
      back: "12345678901234567890123456789.123456789",
    },
    // A number goes as its own digits, never through a double's rounding.
    { value: 0.1, read: SP, back: "0.1" },
  ],
  string: [{ value: "żółć 🙈 ' \\ @p1", decl: "string(max)", back: "żółć 🙈 ' \\ @p1" }],
  bytes: [{ value: BYTES, decl: "bytes(max)", read: "TO_HEX(c)", back: "00017f80ff" }],
  json: [
    { value: { a: 1, b: [1, 2] }, read: "TO_JSON_STRING(c)", back: '{"a":1,"b":[1,2]}' },
    { value: [1, "two"], read: "TO_JSON_STRING(c)", back: '[1,"two"]' },
  ],
  date: [
    { value: DAY, read: SP, back: DAY },
    { value: new Date("2026-11-28T00:00:00.000Z"), read: SP, back: DAY },
  ],
  timestamp: [
    { value: STAMP, read: SPT, back: "2026-11-28T10:20:30.123Z" },
    // Nine fractional digits are what the column keeps; a Date would drop six.
    { value: "2026-11-28T12:20:30.123456789+02:00", read: SPT, back: "2026-11-28T10:20:30.123456789Z" },
  ],
  uuid: [{ value: `{${UUID.toUpperCase()}}`, read: SP, back: UUID }],
};
