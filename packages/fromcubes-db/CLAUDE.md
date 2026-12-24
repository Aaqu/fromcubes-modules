# @aaqu/fromcubes-db

Node-RED nodes for PostgreSQL, MySQL/MariaDB, SQL Server, Oracle, SQLite,
Firebird, ClickHouse, DuckDB, Spanner and CockroachDB, plus YugabyteDB, TimescaleDB and CrateDB
(postgres engine) and TiDB, Vitess and OceanBase (mysql engine). Published to npm under the scoped name `@aaqu/fromcubes-db`
(`publishConfig.access` is `public`, so `npm publish` needs no extra flag).

Lives in the `fromcubes-modules` monorepo (`packages/fromcubes-db`; history
imported from the old standalone `fromcubes-portal-db` repo). It is a
**standalone** package: it does not require, peer-depend on or get required by
`@aaqu/fromcubes-react` — `tests/addon-boundary.test.js` at the repo root
enforces that. Released by the root `publish.yml` like the others (tag
`fromcubes-db@x.y.z`). Code style is the repo's root Prettier/ESLint config
(double quotes, width 120); `npm run lint` / `format:check` cover this package.
In the palette the query node sits in the `fromcubes` category, teal `#5eead4`.

The **node type names** are `fromcubes-db-connection` and `fromcubes-db-query`.
They are independent of the package name and must not change — renaming them
breaks every deployed flow that uses them.

## The one rule

SQL comes from the query node's edit dialog and nowhere else. Values arrive as
`:name` placeholders and are always bound by the driver.

There must never be a code path that puts a value into SQL text — no "SQL from
`msg`" option, no string concatenation, no `sql + value`. `lib/sql/compile.js`
emits either literal text from the parsed statement or a placeholder, and the
tests in `tests/unit/injection.test.js` compare the emitted SQL byte for byte
against a benign baseline for every dialect. Any change that could break that
belongs in those tests first.

One statement text is not the user's: on PostgreSQL the "result sets" shape
reads each refcursor with `FETCH ALL FROM <name>`, and FETCH takes no bind
parameter. The name is the one the **server** just returned for a column whose
type is refcursor (decided from the column type, never a value), quoted with
`client.escapeIdentifier`. Nothing from `msg` ever reaches it; a unit test
feeds it a cursor name full of quotes and SQL.

Where a decision needs SQL-versus-values judgement, decide from the **SQL text**:
"does this statement return rows", "is this an INSERT". Those are properties of
what the user typed. Never branch on a value.

## Layout

```
lib/sql/parse.js     :name / :...name, dialect-aware lexis
lib/sql/compile.js   -> $1 / @p1 / :p1 / ?
lib/sql/types.js     column types per database, with their limits
lib/params.js        optional per-parameter type checking; bindParam wraps a
                     checked value in a Bound (lib/bound.js) for the adapter
lib/adapters/time.js UTC wall clock in, UTC wall clock out — shared by adapters
lib/pool.js          ManagedPool: lifetime, drain, backoff, timeouts,
                     admission control (poolMax slots + queueMax waiters)
lib/settings.js      per-dialect dialog fields -> driver config
lib/adapters/        one per driver
nodes/               connection + query, each .js with its .html
nodes/icons/         Node-RED looks for icons beside the node files,
                     NOT at the package root
docs/column-types.md where every limit in lib/sql/types.js comes from
tests/               unit/ (offline), nodes/ (Node-RED), integration/ (Docker)
(repo root) website/db/index.html   the user guide (see below)
```

## Invariants that are easy to break

**The pool belongs to the connection node, never to its query nodes.**
`release()` only drops `refs`; only the connection node's `close` handler
closes the pool. Closing on the last release broke a "modified nodes" deploy
that replaced every query node of a connection: the connection node was not
rebuilt, so the new query nodes got a CLOSED pool and every message failed with
`PoolClosedError` until a full deploy. Idle connections are returned by the
driver's `idleTimeoutMs`. A redeployed connection's pool (`key` = node id)
awaits its predecessor's close (`closingPools` in `lib/pool.js`) before
`createPool`, so one connection node never has two driver pools; the driver's
`closePool` is bounded by `closeTimeoutMs` so a hung driver cannot block the
next pool forever. `key` is never passed to an adapter.

**Admission control lives here, not in the drivers.** Only mysql2 and oracledb
take a queue limit; pg has none at all, and mssql and node:sqlite have none
either. `_acquireSlot` is what makes "bounded queue" true on every dialect, so
do not route a query around it. The query timeout wraps the wait as well as the
statement.

**Do not translate an error twice.** `query()` calls `adapter.translateError`
only for errors that are not already a `DbError`. A driver's translator does not
recognise our own TimeoutError or QueueOverflowError and downgrades them to
QueryError, silently losing the type the flow branches on.

**Error messages name parameters as the SQL does.** `compile()` records
`placeholders` (bind key `p3`, or position `3` → `:total`, a list item as
`:...ids[1]`); `query()` runs the translator's result — never an error already a
`DbError`, the rule above — through `nameParams` (`MENTIONS` in
`lib/sql/compile.js`, per engine), keeping the driver's text on
`err.driverMessage` (in a flow: `msg.error.cause.message`; Node-RED's Catch
copies only message/code/stack/cause). Rules match whole placeholders only
(`@p3` not in `@p30`, `$1` not in `$10`) and a bare `p3` only quoted after
`parameter`/`bind`/`placeholder`/`substitution` — a column may be called p3.
MySQL/TiDB/Firebird messages name no `?`, so they pass unchanged. The contract
pins real messages for PostgreSQL, CockroachDB, YugabyteDB, SQL Server, SQLite.

**The connection's query timeout is a ceiling.** On PostgreSQL and Oracle it is
applied to the connection (`statement_timeout`, `callTimeout`), so a per-node
timeout can lower it but never raise it. Do not document it as an override.

**`insertId` only for statements that insert.** MySQL reports `0` on
UPDATE/DELETE and SQLite's `lastInsertRowid` keeps a stale id from earlier on
that connection. Both are filtered in the adapter; leaving the field off beats
handing a flow a plausible wrong number.

**A declared column type is a check, never SQL.** `lib/sql/types.js` exists so
that `varchar(50)` on a parameter can be checked before binding. It is read in
`lib/params.js` and nowhere else — no CAST, no type name in the statement.
`lengthIn` is the field to be careful with: `varchar(50)` is 50 characters on
PostgreSQL, MySQL, MariaDB and CockroachDB, 50 bytes on SQL Server and Oracle,
and 50 UTF-16 units for `nvarchar`. A single length function for all of them is
wrong on four of the seven.

**Never put an exact number through `Number`.** A double carries fifteen
reliable digits; `bigint` has nineteen, Oracle's `NUMBER` thirty-eight,
`numeric` a thousand. `Number('9223372036854775807')` returns
9223372036854776000 and the row lands with an id nobody sent. So a BigInt stays
a BigInt, a numeric string stays a string, range checks compare in BigInt, and
digits are counted on the text — including text written with an exponent. The
approximate types (`real`, `double precision`, `float`) are doubles by
definition and are the only ones that may go through one.

**A declared type picks the bind type, still never SQL.** `bindParam` hands the
adapter a `Bound` (value + catalogue entry + parsed declaration), and each
adapter maps it to its driver: `toPg`, `toMysql`, `mssqlInput`, `toOracle`
(`tests/unit/binding.test.js` pins each). The drivers' own inference corrupts
data: tedious sends every Date as legacy DATETIME, pg turns a json array into an
array literal, mysql2 cannot put an object into JSON, mssql calls a whole double
an int or bigint (1e30 for a float column refused the row: float/real bind as
`sql.Float`, a plain whole number past int64 too; node-firebird threw outside
the request on one and hung the connection — sent as text; @google-cloud/spanner
sends a whole number as text a FLOAT refuses — wrapped in `Spanner.float(32)`).
The contract's approximate-number block sends 7, 7.5, 5e12, 1e30, -2e25, null to
every float type on every product. Unwrap a `Bound` before it
reaches a driver — every adapter does, SQLite included.

**oracledb reads any plain object as a bind definition** (`{val, dir, type}`).
`toOracle` wraps every object as `{ val, type: DB_TYPE_JSON }`, declared or not.
Never pass a value from a message to oracledb unwrapped — a payload with a `dir`
key would otherwise be obeyed.

**Dates are UTC on every product.** A Date's UTC wall clock is what a column
without a zone receives (`lib/adapters/time.js`), and on the way back DATE and
TIMESTAMP are read as UTC: a per-pool `types` parser on pg (never pg's global
one — other pg users share the process), `fetchTypeHandler` on Oracle. The
sessions are UTC too: MySQL `SET time_zone` (following the Timezone field;
`local` leaves it alone), Oracle `ALTER SESSION` with ISO `NLS_*` formats in a
`sessionCallback` that chains the user's own. Naive text (`2026-11-28 10:20`)
is UTC (`parseUtc`). Text keeps what a Date would lose: more than three
fractional digits (`keepsText`, default for precision > 3) or an offset
(`keepsOffset`). Run the integration suite with `TZ=America/New_York` after
touching any of this — the Docker host's zone hides a missing conversion.

**Firebird's driver is patched, on our connections only.** node-firebird
moves every date/time parameter through a local-time JS Date with
milliseconds, sent as a plain TIMESTAMP, and decodes DATE/TIMESTAMP/TIME in
the local zone. `patchDriver()` in `lib/adapters/firebird.js` wraps
`Connection.prototype.executeStatement` (the statement is prepared there, so
each parameter's real type is known), encode/calcBlr of `SQLParamDate`,
`SQLParamTimeTz` and `SQLParamTimeStampTz` (a class missed here is stored as
1970 without an error: 2.22+ split the zoned ones off), and the
date/time decoders — each wrapper acts only when the connection's options
carry `fromcubesUtc`, so another node-firebird user in the process keeps the
driver's behaviour. Encoding is exact: UTC, 1/10000 s, the zone as a
displacement id (1439 + minutes) or 65535 for UTC. Text for a non-date
parameter is never touched. The patch throws at pool creation if the
driver's internals moved — a node-firebird upgrade must rerun the Firebird
suite (5.0 and 4.0).

**ClickHouse binds every value as text.** Each placeholder compiles to
`{pN:Nullable(String)}` — text fixed by the SQL alone, never by a value — and
the server converts the text to the column's type. `SESSION_SETTINGS` in
`lib/adapters/clickhouse.js` closes the defaults that would lose data (NULL into
a non-Nullable column stored as 0, 64-bit integers as JSON numbers, DateTime in
the column's zone, async inserts); each has a reason there, keep them. Bytes go
in the URL as UTF-8, so a Buffer that is not UTF-8 is refused, not mangled.
`rowCount` is `null` for anything but INSERT: the server reports 0 for
UPDATE/DELETE whatever they changed. Out-of-range numbers wrap and dates clamp
on the server, silently — the declared type's range check is the only guard.
Type names are case-sensitive there; the catalogue keeps `Int32` and is looked
up in lower case (`lookupFor`).

**Oracle has no year zero; a Date does.** 4712 BC is astronomical -4711; the
Thin driver hands back Oracle's signed year as the JS year, so reads add one for
BC. Outside years 1..9999 a Date goes as SYYYY text — the driver would encode
year 10000 without complaint. PostgreSQL's real floor is Julian day zero,
4714-11-24 BC (ISO -4713), not the manual's 4713 BC.

**The server's dictionary checks the catalogue** (`tests/integration/type-inventory.js`,
development only, never shipped). Every type the server lists (`pg_type`,
`sys.types`, `dba_types`, MySQL/MariaDB HELP tables — those two read as root,
Oracle as `system`, via the suite's `inventoryLogin`) must be catalogued or sit
in `LEFT_OUT` with a reason; every alias must be stored as its type (a column
declared both ways, read back from the dictionary). A failure says what the
unknown name is — "a column type, stored as X = catalogue's Y — add as an
alias?" or "refused as a column". Decide from the documentation, then edit the
catalogue and `docs/column-types.md`. Never add an alias the server stores as
something else: SQL Server's `numeric` is its own type, not `decimal`.

Limits come from `docs/column-types.md`, and the
contract suite creates a column of every catalogued type on a real server —
which is what stops the picker from offering a type the database has not got.
It also binds a sample of each type (`tests/integration/type-samples.js`) and
reads it back, sends every catalogued limit (must land) and the value just past
it (must be refused). A server that takes more than its manual promises is
pinned in the suite's `acceptsBeyond`; one that wraps instead of refusing
(CockroachDB INT2/INT4) in `wrapsOutOfRange`. Every catalogued type needs a
sample — the suite fails on a type without one. Each case gets a fresh table
name: MySQL's prepared statements keep the parameter type of the column they
were first prepared against, so reusing one name across types gives false
failures.

**A SQLite connection names a database, never a path.** `lib/sqlite-files.js`
turns `sensors` into `<userDir>/fromcubes-db/sensors.db`, creates the folder
(0700) on first use, refuses anything that is not a plain name and a database
file that is a link. `sqliteFile` is still the saved field's key — renaming it
would break saved flows — but it holds a name. The adapter's `file` stays a
plain path for library use; only the node goes through the name. The dialog's
picker reads `GET fromcubes-db/sqlite/databases`; keep its name regex in step
with `NAME` in `lib/sqlite-files.js`.

**Values read back are lossless and alike** (`lib/adapters/read.js`):
`exactNumber` makes an exact number a JS number only when the double is that
number, else text — pg's INT8 parser, mysql2 `supportBigNumbers`, Oracle NUMBER
fetched as STRING, SQLite `setReadBigInts`, SQL Server's BIGINT columns. Vectors
become arrays, binary Buffers, Oracle CLOB/BLOB text/Buffer. Known unfixable,
pinned in the contract's "read back without loss" (`LOSSY`): SQL Server decimal
(tedious computes a double) and json/vector (arrive as varchar), MariaDB vector
(plain binary on the wire). Values only — column names stay untouched.

**What a product can do lives in one table, `lib/capabilities.js`
(`CAPABILITIES`).** Keyed by engine with product overrides (each capability
falls back on its own), values `true` or a reason string. `resultSets` and
`outputs` are opt-in; the statement capabilities (`transactions`, `delete`,
`update`, `returning`) default to `true` and are refused only where measured.
Whether a statement needs one is decided from the SQL text (`statementNeeds`,
over `parseSql(...).code` — comments, strings, quoted identifiers and
placeholders blanked), never from a value. Refused in four places with the same
words: the pool (`assertStatementSupported`, a `ParameterError` before
connecting), the node at start (`statementProblem` → red status "… not
supported on <Label>", every message refused), the SQL Editor preview
(`statement`) and the edit dialog (`#fcdb-caps-hint`, from
`GET fromcubes-db/products` → `capabilities`). Today only CrateDB refuses
one: transaction control. Add a product's gap there, never a parallel table.

**Result sets are decided per product (`resultSets` in `lib/capabilities.js`; `lib/result-sets.js` reads it).**
Measured on real servers: SQL Server `recordsets`; MySQL/MariaDB `CALL` (an
array per SELECT plus a trailing `ResultSetHeader`, dropped — `setsOf`);
Oracle `implicitResults` from `DBMS_SQL.RETURN_RESULT`; PostgreSQL, CockroachDB
and YugabyteDB refcursors (`SETOF refcursor` function or `INOUT` procedure),
read by `executeSets` between `BEGIN` and `COMMIT` on one client — a cursor dies
with its transaction. Not supported: TiDB and CrateDB (no stored procedures,
measured), Vitess (cannot prepare `CALL`, measured), SQLite, Firebird,
ClickHouse, DuckDB, Spanner. The pool refuses the option with a
`ParameterError` before parsing or connecting; the node refuses at start (red
status, short text) and refuses every message through `done()`. Every set goes
through the single result's reading (`readSet` on SQL Server, each recordset by
its own columns; the driver settings elsewhere) — the contract compares the
third set with the same SELECT run on its own. `rowCount`/`rowCounts` are
counted in the pool from the sets, never taken from a driver. With names, a
different number of sets is a `ResultSetCountError` (a `QueryError`, with
`expected`/`actual`). Names: `SET_NAME` + `RESERVED` in `lib/result-sets.js`,
mirrored in `nodes/query.html` (a test compares them). `node-red-node-test-helper`
0.3.6 does not start Catch nodes under Node-RED 5, so node tests check the
hand-off (`node.error(err, msg)`) instead.

**Output parameters (`outputs` in `lib/capabilities.js`, read by
`lib/output-params.js`), SQL Server and Oracle only.** A parameter row with source `out` is not evaluated: the node
binds an `Out` (`lib/bound.js`, the declared type and nothing else — a type is
required, refused at start without one). `compile()` records `outputs`
(name → bind key; named binding only, never a `:...` list), the adapter declares
it (`request.output` with the declared mssql type sized as declared —
`mssqlOutputType`; an oracledb `BIND_OUT` by category — `outBind`) and answers
`output` by bind key; the pool maps it back to names (`byParamName`, unset ⇒
`null`) and the node sets `msg.output` on every shape (after the set count
check, so a failed message is untouched). Values read as a row of that type:
BIGINT via `exactNumber`, Oracle NUMBER as text then `exactNumber`, DATE and
TIMESTAMP through `localFieldsAsUtc`. Refused like result sets: the pool before
compiling (any `Out` value on an unsupported product), the node at start. Why
not elsewhere: PostgreSQL/Firebird return them as the CALL's row (pinned on
PostgreSQL), MySQL keeps them in session variables a pool cannot promise.
Measured: SQL Server leaves an `@arg = @p` without `OUTPUT` NULL silently —
`withoutOutputKeyword` in `lib/editor-preview.js` flags it.

**INOUT is an input row with `inout: true`** (dialog: "out" checkbox beside the
typedInput; SQL Editor: ⇄ toggle beside the source; saved only when true, never
on an `out` row — `normalizeParams` — so older flows are unchanged). A flag, not
a source: where the value comes from and whether it returns are independent.
The node evaluates the row like any input and `inOutParam` runs the same
`bindParam`, then wraps the `Bound` in an `InOut` (a subclass of `Out`, so every
output rule — support, named binding, no `:...` list, `compiled.outputs` —
applies untouched; `plain()` gives its value). Type required, both directions.
Adapters: mssql `request.output(key, mssqlOutputType, mssqlInOutValue)` — the
value must fit the typed output, so dates become a Date read by UTC fields with
`nanosecondDelta` for digits past the ms and, for datetimeoffset, an own
`getTimezoneOffset` carrying the written offset (tedious otherwise stamps the
process's zone); `time` the same on 1970-01-01; decimal/numeric/money go
through tedious's `parseFloat`, so > 15 significant digits is refused
(`ParameterError` naming the placeholder), never rounded. Oracle `inOutBind`:
`BIND_INOUT` on the OUT bind's type with `val`; numbers as exact text, points in
time as NLS text both ways (a Date bind is local-time in the driver; text keeps
nine digits, the offset and years outside 1..9999), read back by `fromNlsText`;
text/RAW over 32767 bytes refused before a connection is taken. Measured: a
PL/SQL `TIMESTAMP` formal rounds to 6 digits (`TIMESTAMP_UNCONSTRAINED` keeps
9); an INOUT argument without `OUTPUT` on SQL Server returns what was sent.
PostgreSQL deliberately unsupported: CALL already returns INOUT/OUT values as
its row, named after the procedure's parameters — mapping them onto
placeholders would be a guess; send the value as a plain input (pinned).

**Every row-returning result carries `columns`** (`[{name, type}]`, `column()`
in `lib/adapters/read.js`), read from the driver's metadata so an empty SELECT
still has them; `[]` for a statement without rows. `type` is the database's own
spelling or `null` — never invented: pg names built-in OIDs (+ common arrays),
mysql2's protocol codes map to information_schema names (blob vs text by
charset 63), mssql's `declaration`, Oracle's `dbTypeName`, SQLite's declared
type, Firebird's wire type to SQL, ClickHouse/DuckDB/Spanner as reported. The
node sets `msg.columns` for every shape but count and result sets, only when
non-empty. Result sets carry no columns (yet).

**Rows are passed on exactly as the driver reported them.** No column renaming —
Oracle's upper case is Oracle's. This was a deliberate removal; do not add a
normalisation option back without asking.

**No native build step, ever.** Drivers are plain `dependencies`, Oracle runs in
Thin mode, and SQLite uses `node:sqlite` rather than better-sqlite3 precisely so
the package installs from the palette manager on a Raspberry Pi. The one native
driver, DuckDB, compiles nothing either: `@duckdb/node-api` pulls a prebuilt
binary as an optional package per platform, and it is required lazily (below).

**DuckDB is loaded on the first DuckDB connect, never at require time.**
`lib/adapters/duckdb.js` requires `@duckdb/node-api` inside `loadDriver()`;
where the binary is missing (32-bit ARM, `--omit=optional`) only that connection
fails, with `DuckDB is not available on this platform (<platform>-<arch>:
<reason>)` — the package, the palette and every other database keep working.
`setDriverLoader` is the test hook (`tests/unit/types/duckdb.test.js`). Never add
a top-level require of it anywhere. A database is a NAME like SQLite's
(`lib/sqlite-files.js`, kind `duckdb`, `.duckdb`); DuckDB lets one process hold a
file for writing, so the adapter keeps ONE `DuckDBInstance` per file in the
process (`shared`, refcounted, closed by the last pool) and every pool opens its
own connections from it — two pools on one file with different read-only
settings are refused. `poolMax` is the number of connections to that instance;
they run in parallel off the event loop. No statement timeout exists, so the
connection's query timeout calls `connection.interrupt()`. The instance runs
with `TimeZone=UTC`; `TIMESTAMP` drops an offset in text without applying it,
so a declared date string is rewritten with `utcWallClock` before binding.
Binding goes through the prepared statement: `parameterTypeId(i)` (fixed by the
SQL text) picks the bind call; a number into DECIMAL/HUGEINT/BIGNUM goes as its
digits (DuckDB's cast is strict and refuses what does not fit), a JSON array
into a TUPLE and anything into a MAP through `jsToDuckDBValue`, other objects as
JSON text. Results: `reader.returnType` decides rows vs `rowsChanged` — the
statement's kind, never a value; there is no `insertId` (use `RETURNING`).

**Spanner (GoogleSQL) runs by statement kind, read from the SQL text.**
`statementKind()` in `lib/adapters/spanner.js` reads the first keyword past
comments, `@{hints}` and parentheses: a query runs in a single-use snapshot,
INSERT/UPDATE/DELETE in `runTransactionAsync` (committed before the node
answers; `THEN RETURN` rows are rows, `rowCountExact` the count), DDL through
`updateSchema` and refused with parameters. Placeholders are `@pN` with values in
`params` and a type for every one in `types` — the declared type, else inferred
from the JS value; an undeclared NULL is a STRING because the emulator refuses an
untyped parameter (`nullNeedsType` in the contract). Lexis: `"double"` and
`'''triple'''` strings with backslash escapes (`googleSqlStrings`), backtick
identifiers, `#` comments. Each pool builds its own client; the emulator's
address goes into the client options, NEVER `process.env.SPANNER_EMULATOR_HOST`
(it would redirect every Spanner connection in the process), with a dummy auth
client so google-auth does not probe the GCE metadata server (3 s and a warning).
`gaxServerStreamingRetries: true` is required: the legacy stream path retried a
failed query twice with seconds of backoff (a syntax error took 7 s). On an
emulator only, a missing instance/database is created on connect. The
service-account key is the `serviceAccount` credential (JSON), passed by the
connection node to Spanner only; its content must never reach an error message
(a unit test checks). `INT64`/`NUMERIC` via `exactNumber`; `TIMESTAMP` with
micro/nanoseconds as ISO text, else a Date; the client's `SpannerDate` is
built from LOCAL fields, so it is re-read as UTC midnight.

## SQL Editor

`nodes/editor/` is a full-screen editor over every query node, built like the
React Editor in `@aaqu/fromcubes-react` but without depending on it (the
boundary test forbids it). `lib/editor-api.js` serves the editor files, the
node icon and Monaco (this package's own `monaco-editor`) twice — at
`/fromcubes-db/<name>` and `/fromcubes-db/<version>/<name>` — and the query
node exports that path as the setting `fromcubesDbQueryAssetBase`; the loader
at the top of `query.html` reads it. Never hardcode `fromcubes-db/editor|vs|icons`
in editor code (a test greps for it). Static mounts answer GET/HEAD only, so the
API lives under `/fromcubes-db/sql/…`, not under `editor/`.

- `POST /fromcubes-db/sql/preview` → `lib/editor-preview.js`: parse, `bindParam`,
  `compile` — the deployed node's own functions, never a database. Only
  `msg str num bool json bin date` are evaluated; `flow`/`global`/`env`/`jsonata`
  answer "runtime" so env never reaches the browser.
- Capture: `POST /fromcubes-db/sql/capture/:id` (write permission) arms one
  deployed node for 5 min; its next input is cloned (`offerMessage`, first line
  of the input handler, a Map lookup when unarmed), ≤ 256 KB or refused whole,
  read by `GET`. `forgetNode` on close.
- `nodes/editor/sql-model.js` is the pure part (UMD, unit-tested);
  `sql-editor.js` the overlay. Writes go to the node (`sql`, `params`,
  `connection` with `users` moved), `RED.history` edit entry, `nodes:change`,
  400 ms debounce; external changes resync unless the user has unflushed edits.
  Samples live in `localStorage` (`fcdbSqlEditorSamples`), never in the flow.
- Parameter rows use the editor's OWN controls, not Node-RED's typedInput (it
  clashed with the dark overlay and hid what was chosen behind a tiny icon):
  one CSS grid with headings (Placeholder · Source · Value · SQL type), a
  plain-word source select (`SOURCES` in `sql-editor.js`), the value shaped by
  source (`msg.`/`flow.`/`global.`/`$` prefix inside the field, true/false
  select, date format select), and the bound value on its own line under the
  row — never an ellipsis. Stored shape is unchanged (`type`/`value`), so the
  node dialog's typedInput reads the same params.
- Monaco: reuse `window.monaco` if the page has one (Node-RED's or the React
  Editor's), wait if another `vs/loader.js` is loading — one AMD loader per page.
- Header lockup = the React Editor's: `mark.svg`, `ark-pixel.woff2` and its
  OFL text are COPIES of `packages/fromcubes-react/nodes/editor/` (no shared
  dependency allowed); `tests/brand-assets.test.js` at the root keeps them
  byte-identical. Accent is the query node's teal, not React's orange.
- Status-bar icon is a CSS mask in `currentColor`, fed a data URL of the node
  icon — an `<img>` keeps the icon's dark ink and vanishes on a dark theme, and
  Chrome draws nothing for a mask-image fetched by URL here. Same in React.
- Settings are ONE localStorage object, `fcdbSqlEditorSettings` (`DEFAULT_SETTINGS`
  in `sql-editor.js`: splitter sizes, panel tab, `groupBy`, `convertPaste`) — add
  keys there, never a new storage key. Missing/malformed → default; a throwing
  localStorage only costs persistence. The gear beside the filter is the menu
  (modelled on the React Editor's, no code shared).
- Tree grouping: `groupQueries(queries, {groupBy, filter, productLabels})` in
  `sql-model.js` — `flow` (default, collectQueries' order), `product` (labels
  from `GET fromcubes-db/products`), `connection`, `none` (flat, no heading).
  The filter matches name, flow, connection label, product id and label in
  every grouping; equal group labels get ` #<id prefix>` (the React Editor's
  rule); `detailFor` picks the row's grey text by what the grouping hides.
- Paste conversion: `nodes/editor/sql-paste.js` (pure UMD, `window.__fcdbSqlPaste`)
  turns pasted `@name` / `$1` / `?` / `:1` into `:name`. Its lexer mirrors
  `lib/sql/parse.js` and reads the SAME lexis object, which `GET
  fromcubes-db/products` now carries (`lexis: lexisFor(id)`) — no second table
  in the browser; a test runs both over the same samples on every product.
  Which styles convert is per ENGINE (`STYLES`), because the same character
  means different things: `?` is a jsonb operator on PostgreSQL and the ternary
  on ClickHouse, `@x` a user variable on MySQL, `$1` money on SQL Server. T-SQL
  keeps `@@sys`, every DECLAREd name (whole text, case-insensitive), a CREATE
  PROC/FUNCTION's parameter list and `@arg =` inside EXEC. Only tokens inside
  the pasted range convert, but the whole model is lexed (a paste into a string
  stays text). Applied as one `executeEdits` between `pushUndoStop`s after
  Monaco's `onDidPaste`, so Ctrl+Z restores the pasted text; new rows are added
  to the node (undo does not remove them — they then show "not in the SQL").
  `attachPasteConversion(ed, ctx)` is exported on `window.__fcdbSqlEditor` and
  `query.html` attaches it to the dialog's editor too — Monaco only (Node-RED's
  default); on Ace nothing is attached. The setting is re-read on every paste.
  The overlay's textarea fallback (Monaco failed) does not convert.
- Header = the React Editor's measures (38 px bar, 26 px buttons, `.fcdb-kbd`),
  but **Done, not Deploy** (user's decision, 2026-12): Done/Esc flushes and
  closes, Ctrl/Cmd+S flushes only; deploying stays Node-RED's own button. The
  status shows "· not deployed" while `RED.nodes.dirty()`. **Cancel** (user's
  request, 2026-12) restores the nodes as they were when the overlay opened:
  pending flush timers dropped, then `RED.history.pop()` down to the depth
  saved in `open()` (`sessionDepth`) — Node-RED's own undo, so `users`,
  `changed` and the Deploy button come back as Ctrl+Z would; models retake
  the nodes (`takeNode`). Valid only because nothing else can push history
  while the overlay covers the canvas. Esc stays Done.
- A param whose field is absent from the sample (`status: "missing"` from the
  preview) shows NOTHING — no row text, no Monaco marker (user's decision,
  2026-12: samples are optional and partial). The server still reports it;
  the running node refuses such a message.
- No "Run" button, by the user's decision (2026-12): the SQL Editor never
  executes a statement against a database. Do not add one or propose it.

## Editor texts

`nodes/locales/{en-US,pl}/{connection,query}.json` hold every dialog and SQL Editor text (`query.json` → `editor.*`
for the overlay), `nodes/locales/pl/*.html` the Polish help; English help stays in `nodes/*.html`. Templates use
`data-i18n`, code `tr("key")` / `node._`. An element whose text JS sets must not carry `data-i18n` (Node-RED applies
it after `oneditprepare`). The pure modules keep English defaults and take `texts`. Statuses and errors are English
only. Changing the English help means changing the Polish one; `tests/locales.test.js` checks keys, use and structure.

## Deliberate non-features

Say so plainly when asked; none of these are oversights.

- No SQL from `msg` — see The one rule.
- No transactions across nodes. Each query node commits on its own.
- One statement per node, refused before it runs: mysql2 `multipleStatements:
  false`; PostgreSQL always `queryMode: "extended"` (the simple protocol pg
  picks for a query without values ran `a; b` whole and returned an array the
  adapter dropped); SQLite checks `statement.sourceSQL` (node:sqlite prepares
  the first statement and silently drops the rest); ClickHouse checks the
  lexed text (an INSERT reads everything after VALUES as data). Oracle,
  Firebird, DuckDB and Spanner refuse it themselves. SQL Server is the
  exception (`batches` in the contract): a T-SQL batch is one request. A stored
  procedure returning several SELECTs is one statement (the "result sets"
  shape); its OUTPUT parameters and RETURN value are output parameters.
- No streaming — a result set is fully materialised before the message is sent.
- SQLite is synchronous and blocks the event loop while it runs.

Mongo, Redis and the rest of the NoSQL family are out of scope: no SQL means
`lib/sql/` is unusable and the threat model differs (operator injection,
`$where`). If one is ever added it is a separate node, reusing only `lib/pool.js`
and `lib/errors.js`.

## Testing

All from the repo root: `npm test` runs the `unit` and `db-nodes` vitest
projects (no Docker); `npm run test:integration` is the `db-integration`
project (testcontainers, Docker must be running). One database:
`npx vitest run --project db-integration packages/fromcubes-db/tests/integration/mysql.test.js`.
Images are pinned in `tests/integration/images.js` (newest line of each product,
checked 2026-12-05); `FCDB_IMAGE_<PRODUCT>` overrides one. `db-integration.yml`
also runs the older supported lines (PG 15, CRDB 25.4, YugabyteDB 2025.2, MySQL 8.4/9.7,
MariaDB 10.11/11.4/11.8/12.3, TiDB 8.1, SQL Server 2022, Firebird 4.0, ClickHouse 26.8/26.3/25.8) —
keep README and website/db in step with `db-integration.yml`. A type a version lacks carries `since`
(`sinceName` for the picker: "2025" rather than "17.0") and a moved limit
`maxDateBefore`; the contract reads the server version (`VERSION_SQL`) and
skips there with `ctx.skip()` — which needs `it.for`, since `it.each` passes no
context. A new type from a recent release needs its `since`, or the older jobs
go red.
SQLite and DuckDB need no container; Spanner runs Google's emulator. All of them run the same contract suite in
`tests/integration/contract.js`.

`tests/integration/load.test.js` checks the pool against **`pg_stat_activity`**,
not against our own counters: connection cap under 200 concurrent queries, queue
shedding, a query timing out while queued, closing mid-storm, repeated cycles.
Assert against the server wherever the claim is about the server.

Give each test its own `finally { await pool.close() }` — a failed assertion that
leaks a pool makes the *next* test fail on connection counts, which sends you
looking in the wrong place.

**Node 24 and Node-RED 5 are the floor**, declared in `engines` and in the
`node-red` block. That is the only combination anything is run against; do not
add a lower one to a matrix without running it.

`tests/integration/flow.test.js` is the contract's counterpart for the nodes:
real `nodes/*.js` deployed through `node-red-node-test-helper` against a real
PostgreSQL, with `pg_stat_activity` again as the witness. It is where "a restart
gives the connections back" is proved, because our own counters cannot prove it.

`tests/nodes/examples.test.js` checks every file in `examples/` (wires and
links land, connections build, placeholders match params, declared types
exist) and runs the SQLite examples' statements on a real file.
`examples/Quick Start/` is GENERATED — edit `tools/build-examples.mjs` and
run it; the test fails when a file differs from what the script builds. Each
server suite deploys its own Quick Start file (the end of `contract.js`), so a
statement that does not run on a product fails there, not in a user's editor.
Their `docker run` lines take the images from `tests/integration/images.json`,
which is why that list is JSON: plain Node reads it. A node taken
off its tab for the helper must lose `x`/`y` with `z` — Node-RED silently
skips a node with a position and no tab.

`tests/nodes/redeploy.test.js` replaces nodes every way Node-RED does — modified
nodes, modified flows, full, "Restart flows" (`loadFlows(true)`), an imported
tab, deleted query nodes, the connection changed mid-query — on real nodes and
a real SQLite file, counting open driver pools through a wrapped adapter (never
two for one connection node, never a closed pool under a running node).

`tests/nodes/startup.test.js` deploys 222 nodes across all seventeen products with
nothing listening, and `tests/nodes/real-sqlite.test.js` runs the same nodes
against a real `node:sqlite` file. Both need no Docker on purpose: they run in
`npm test` on every push, where a fake-adapter-only suite would have let a
broken settings-to-driver seam through.

CI is the repo root's `.github/workflows/`, all on GitHub's own runners (free:
the repository is public): `ci.yml` (lint, format, every package's tests) and
`db-integration.yml` (one job per database line, plus `load` and `flow`) on every
push to develop and pull request that touches this package, and weekly for the
moving image tags. **On main neither runs by itself**: `publish.yml` (triggered by a change to a
`packages/*/package.json`, i.e. a version bump) calls both
(`workflow_call`) and its publish job `needs: [ci, db]`, so nothing reaches npm
unless every test passed on that exact commit. A suite nobody runs before merging is not a claim.

Each matrix job is its own VM (4 CPU / 16 GB on a public repo), so SQL Server
(3 GB) and Oracle (2 GB) never share memory; `max-parallel: 8` only keeps the
queue polite. **Nothing may hang**: job `timeout-minutes: 30`, the test step 25
(so logs still print), vitest 120 s per test and 600 s per hook (container
start, first image pull), `ci.yml` 15. A newer push cancels the older run of
the same branch (`concurrency`). A self-hosted runner was planned but never
registered — a job pinned to one only sat queued for a day and failed.

## TiDB and YugabyteDB

Both are products on existing engines; their catalogue entries start as
MySQL's / PostgreSQL's and differ only where the contract measured a
difference (`tests/unit/types/tidb.test.js`, `yugabytedb.test.js` pin it):
TiDB has no spatial types, refuses `CHAR BYTE`, takes a vector as `[1,2.5]`
text (`bindAs: "text"`, read in `toMysql`) and reports a vector column as
LONGTEXT, so it reads back as text (`LOSSY`). TiDB has no HELP tables, so no
dictionary inventory — its reference is the only list. YugabyteDB refuses
`NaN`/`Infinity` in `numeric` ("not supported yet"), so the catalogue refuses
them first. Images: `pingcap/tidb` (single node, embedded storage, root
without password, port 4000), `yugabytedb/yugabyte` run as `bin/yugabyted
start --background=false` (user/password `yugabyte`, port 5433).

## TimescaleDB, Vitess, OceanBase, CrateDB

TimescaleDB is PostgreSQL with an extension: PostgreSQL's catalogue, image
`timescale/timescaledb` (pg 18). Vitess (`vitess/vttestserver`, amd64 only,
MySQL port = PORT+3) is MySQL's catalogue through vtgate; it cannot prepare
`CALL`, so no result sets or outputs. OceanBase CE (`MODE=slim`, ~3.4 GB, user
`root@test`) is MySQL's catalogue with TIMESTAMP on DATETIME's range and no
`CHAR BYTE`; a session holds at most 50 open prepared statements
(`open_cursors`), so mysql2 keeps 32 there (`PREPARED_PER_CONNECTION` in
`lib/adapters/mysql.js`). CrateDB (`crate`, `-Cdiscovery.type=single-node`,
user `crate`, db `doc`) has its own catalogue (`TYPES.cratedb`): no binary,
bigint one short of int64 at both ends, `float_vector` bound as an array and
DATE as a bare day (`bindAs` in `toPg`). It has no transactions (ROLLBACK is a
syntax error), no UNIQUE, no auto-increment, and a write is visible only after
a refresh: the contract's `refreshAfterWrite` runs `REFRESH TABLE` after each
write (test-only — the package never adds a statement), and its Quick Start
carries a `refresh` node (`refresh` in `tools/build-examples.mjs`).

Tried and not added (2026-12): StarRocks 4.1 prepares only SELECT ("not
supported in the prepared statement protocol yet" for DML/DDL) and every value
here is bound server-side, so writes are impossible without putting values in
SQL text. Apache Doris 4.1 prepares DML but answers the prepare of DDL/BEGIN
with a reply mysql2 cannot read; its all-in-one image's backend did not come up
reliably on an 8 GB Docker VM. QuestDB 10.2 binds well but has no DELETE, no
RETURNING, no transactions, and stores NULL as the type's minimum (INT, LONG)
or not at all (BOOLEAN, BYTE, SHORT read back false/0) — the contract's null
and bounds claims cannot hold there.

## Products vs engines

`PRODUCTS` in `lib/sql/dialect.js` is the only list of databases the dialog
offers. Each product names one **engine** — the SQL behaviour actually
implemented. MariaDB and MySQL are separate products on one engine; so are
CockroachDB and PostgreSQL. Never merge two products into one picker entry: the
choice is stored in every saved flow, and merging it away cannot be undone
later.

Every per-database table (`LEXIS`, `BINDING`, `REUSABLE`, `PLACEHOLDER`,
`LOADERS`, `BUILDERS`) is read through `byDatabase`, which prefers an entry
keyed by the product over the one keyed by its engine. **That is the escape
hatch**: to give MariaDB its own driver or settings, add an entry under
`mariadb` — no call site changes.

The edit dialog builds its picker from `GET fromcubes-db/products`
(`nodes/connection.js`), so the product list is never copied into the browser
code. The field blocks in `nodes/connection.html` are keyed by **engine**.

Adding a product that reuses an engine: one entry in `PRODUCTS`, plus an
integration suite reusing the contract. Adding a new engine additionally means
`lib/sql/dialect.js` lexis, `BINDING` / `REUSABLE` / `PLACEHOLDER` in
`lib/sql/compile.js`, an adapter, a `lib/settings.js` builder and dialog fields
in `nodes/connection.html`.

Node-RED does not reload node modules on redeploy — restart it after changing
anything under `nodes/` or `lib/`, and hard-refresh the editor for dialog
changes. A container's log line is not readiness; wait for a real query
(`tests/integration/wait-for-query.js`).

## Documentation page — keep it current

`docs/column-types.md` is the source material behind `lib/sql/types.js`: where
each product documents its types, whether that page is complete, and every
limit collected from it. Change a number in the catalogue and change the row it
came from, or the next person has no way to tell which one is stale.

The user guide is `website/db/index.html` at the repo root, deployed by
`pages.yml` — on its own for a website-only push to main, from `publish.yml`
after a successful publish when the push carries a release, or by hand — at
https://aaqu.github.io/fromcubes-modules/db/. It wears the main site's dark
palette and header — keep it looking like `website/index.html` (the module index) and
`website/react/index.html`. Screenshots live in `website/db/img/` (1600x950 @2x,
light Node-RED theme, taken from the SQLite + portal demo flow); retake them when
the dialogs or the SQL Editor change. The
`<meta charset="utf-8">` must stay in the first kilobyte — without it the em
dashes break when the file is opened from disk.

It is written by hand, **not generated from the source**, so nothing warns you
when it goes stale. Update it in the same change as the code whenever any of
these move:

- a dialect or driver is added, removed or swapped
- placeholder syntax, parameter types, or result shapes change
- connection dialog fields change
- the error hierarchy changes
- test counts or the databases covered change
- the package name, licence or third-party attributions change

Keep the README, `nodes/*.html` help panes and this page saying the same thing;
they are three copies of the same claims.

## Licensing

Apache-2.0, with `NOTICE` as Apache expects. The node icon is a composite: the
fromcubes cube (ours) beside Lucide's **database** icon under ISC, whose licence
text must travel with every copy — hence `THIRD-PARTY-NOTICES.md`.

The cube is traced from `tools/fromcubes-mark.png` by `node tools/build-icon.mjs`,
which decodes the PNG with zlib, walks the contours and simplifies them — no
external tracer needed. Rerun it after changing the artwork rather than editing
the path data by hand; it also writes previews at full and palette size, because
an icon nobody looked at is an icon nobody checked.

Anything else bundled into the package needs the same treatment. npm
dependencies do not, since they are installed alongside rather than copied in.
