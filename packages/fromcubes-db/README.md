# @aaqu/fromcubes-portal-db

Node-RED nodes for **PostgreSQL, MySQL/MariaDB, Microsoft SQL Server, Oracle and SQLite** behind
one connection node and one query node.

Each database is its own entry in the picker, with its own name, port and saved value — even
where two of them currently run on the same engine and the same driver:

| Database             | Picked as     | Engine today | Driver today                   |
| -------------------- | ------------- | ------------ | ------------------------------ |
| PostgreSQL           | `postgres`    | `postgres`   | `pg`                           |
| CockroachDB          | `cockroachdb` | `postgres`   | `pg` — Postgres wire protocol  |
| MySQL                | `mysql`       | `mysql`      | `mysql2`                       |
| MariaDB              | `mariadb`     | `mysql`      | `mysql2`                       |
| Microsoft SQL Server | `mssql`       | `mssql`      | `mssql` / tedious              |
| Oracle               | `oracle`      | `oracle`     | `oracledb`, Thin mode          |
| SQLite               | `sqlite`      | `sqlite`     | `node:sqlite`, built into Node |

"Today" is the point: MariaDB is not MySQL and CockroachDB is not PostgreSQL, they merely
behave alike for now. Keeping them apart means the day one needs its own driver, settings or
binding rule, it gets one — without unpicking the choice from every saved flow first.

Every one of them has its own integration suite running the same contract against a real
server — CockroachDB and MariaDB included, so "it speaks the same protocol" is tested, not
assumed.

Two things this package is strict about:

1. **SQL injection has no way in.** The statement comes from the node's edit dialog and nothing
   else. Values arrive through a parameter list and are bound by the driver. No message content
   can change what a statement does.
2. **Connections do not leak.** One pool per connection node, shared by every query node that
   uses it, drained and closed on redeploy.

**[User guide](https://claude.ai/code/artifact/50885e2b-6ab6-40cc-93be-e4d69342a23b)** — install, first query, recipes, troubleshooting and what the package deliberately will not do. Source: `docs/index.html`.

## Install

Palette manager → install `@aaqu/fromcubes-portal-db`, or:

```bash
cd ~/.node-red
npm install @aaqu/fromcubes-portal-db
```

All drivers ship with the package, so nothing else needs installing. Oracle runs in Thin mode —
no Oracle Instant Client required — and SQLite uses `node:sqlite` from Node itself, so there is
no native build step anywhere.

**Node 24 or newer, Node-RED 5 or newer.** That is what CI runs and the only combination the
suites are executed against.

## Use

Drop a **db query** node, create a connection, type SQL with `:name` placeholders, and map each
placeholder to a value:

```sql
SELECT id, name, email
FROM users
WHERE tenant_id = :tenant
  AND status = :status
```

| Parameter | Source                         |
| --------- | ------------------------------ |
| `tenant`  | `msg.payload.tenantId`         |
| `status`  | `active` (string)              |

The parameter rows are normal Node-RED typedInputs — `msg`, `flow`, `global`, `env`, JSONata,
or a literal. The connection's user and password are not typedInputs, because a credential is
stored encrypted and outside the flow file; they take an environment variable through a source
picker of their own — see [User and password](#user-and-password).

Result lands on `msg.payload` (configurable), with `msg.rowCount` alongside.

The dialog is split in two: **Query** carries the statement and its parameters, **Connection**
carries what you set once — the connection itself, the result shape, the message property it
lands on, and the timeout.

### Placeholders

| Syntax      | Meaning                                                                |
| ----------- | ---------------------------------------------------------------------- |
| `:name`     | One value: string, number, boolean, date, buffer or null.              |
| `:...name`  | An array expanded into a value list, for `IN (:...ids)`.               |

Each database gets its own binding syntax automatically:

| Database   | What the driver receives                     |
| ---------- | -------------------------------------------- |
| PostgreSQL | `WHERE id = $1 AND name = $2`                |
| SQL Server | `WHERE id = @p1 AND name = @p2`              |
| Oracle     | `WHERE id = :p1 AND name = :p2`              |
| MySQL      | `WHERE id = ? AND name = ?`                  |
| SQLite     | `WHERE id = ? AND name = ?`                  |

An empty `:...list` renders as `IN (NULL)` — valid SQL that matches nothing.

### Parameter types

Each parameter row has a type select. With `auto` the value is bound as it arrives. Pick anything
else and the value is checked first, so a bad message fails naming the parameter instead of
surfacing as a driver error about a column you never mentioned.

| Type              | Accepts                                          | Rejects                        |
| ----------------- | ------------------------------------------------ | ------------------------------ |
| `string`          | strings, numbers, booleans, Dates (→ ISO)        | objects — use `json`           |
| `number`/`integer`| numbers, numeric strings                          | `"abc"`, NaN, Infinity, booleans |
| `boolean`         | `true`/`false`, `"yes"`/`"no"`, `1`/`0`          | `"maybe"`, `2`                 |
| `date`            | a Date, an ISO string, an epoch number            | unparseable dates              |
| `json`            | objects, arrays, JSON strings                     | invalid JSON                   |
| `buffer`          | Buffer, Uint8Array, base64 string                 | numbers                        |

`null` and `undefined` always pass through — whether a missing value is an error is decided by
**Bind missing parameters as NULL** on the connection.

For a spread parameter the check runs per element, so `IN (:...ids)` declared as `integer`
rejects the whole message when one id is junk, naming it: `Parameter :ids[1] — expected an
integer, got string "x"`.

### Column types

Below the generic types the select also offers the column types of the database the connection
points at — `varchar`, `numeric`, `tinyint`, `varchar2` — with a small field beside it for the
length or precision. Then the value is checked against that type as the product defines it, and
never reaches the SQL text: the declaration is read before binding and nowhere else.

Each product's own limits apply, which is the point of picking one:

| Declared         | On                          | Means                                             |
| ---------------- | --------------------------- | ------------------------------------------------- |
| `varchar(50)`    | PostgreSQL, MySQL, MariaDB, CockroachDB | 50 **characters**                     |
| `varchar(50)`    | SQL Server                  | 50 **bytes** — `'ółć'` is 6                       |
| `nvarchar(50)`   | SQL Server                  | 50 UTF-16 units                                   |
| `varchar2(50)`   | Oracle                      | 50 bytes; `varchar2(50 char)` for characters      |
| `tinyint`        | MySQL                       | −128…127, or 0…255 with `unsigned`                |
| `tinyint`        | SQL Server                  | 0…255                                             |

Beyond length, the check covers what each type actually holds: integer ranges, `decimal(p,s)`
digit budgets, date ranges (`datetime` on SQL Server starts in 1753, MySQL's `TIMESTAMP` stops in
2038), and the shapes of `uuid`, `inet`, `macaddr` and `bit`.

**Numbers a double cannot hold are kept exactly.** `bigint` is 19 digits, Oracle's `NUMBER` 38,
PostgreSQL's `numeric` a thousand — and `Number('9223372036854775807')` quietly returns
9223372036854776000. A BigInt stays a BigInt and a numeric string stays a string, both of which
every driver here binds, and range checks compare in BigInt rather than in doubles.

SQLite is the exception worth knowing: it accepts `VARCHAR(5)` and then stores anything at all
in it. The length check there is ours, not the database's — which is exactly why it is useful.

`docs/column-types.md` lists where each product documents its types and every limit collected
from it. The full catalogue is `lib/sql/types.js`, and the integration suite creates a column of
every type in it on a real server, so a name in the picker is a name the database has.

Placeholders inside string literals, comments and quoted identifiers are left alone, so
`created::text` on Postgres and `[a:b]` on SQL Server keep working.

### Result shapes

| Result             | `msg.payload`                     |
| ------------------ | --------------------------------- |
| all rows           | array of row objects              |
| first row only     | one row object, or `null`         |
| affected row count | number                            |
| one message per row| one message per row, each a clone |

### Column names

Rows come through exactly as the driver reported them — the package does not rewrite column
names. Note that Oracle reports them in UPPER CASE (`FULL_NAME`) where the others report what
you wrote (`full_name`). Moving a flow between the two, alias the columns in the SQL:

```sql
SELECT full_name AS "fullName" FROM users
```

### On the canvas

Query nodes carry the database they run against in small type above the node — `PostgreSQL`,
`SQLite` — so a node can show both its own name and where it goes. The checkbox under the
database picker on the connection turns that off for every node using it.

## Connection settings

Pick the database first — the dialog then shows only what that database accepts, instead of
expecting you to know each driver's config shape.

| Database   | Fields                                                                      |
| ---------- | --------------------------------------------------------------------------- |
| PostgreSQL | SSL mode (off / require / verify CA / verify CA and hostname), CA certificate, schema (`search_path`), application name |
| MySQL      | SSL, verify certificate, charset, timezone                                   |
| SQL Server | encrypt, trust server certificate, named instance, NTLM domain, application name |
| Oracle     | host + port + service name, or a full connect string / TNS alias; service name vs SID |
| SQLite     | database file (or `:memory:`), read only, WAL journal, foreign keys, busy timeout |

### User and password

Each is either a **value** — kept in Node-RED's encrypted credentials, outside the flow file, so
an exported flow never carries it — or the name of an **environment variable**, read when the
node starts:

| Source                 | What you type            | Where it lives                |
| ---------------------- | ------------------------ | ----------------------------- |
| `value` (default)      | the user / the password  | encrypted credentials file    |
| `environment variable` | `POSTGRES_PASSWORD`      | the process, group or flow env |

The variable is for a flow built before the login it will use exists — an image that ships to a
device provisioned with its own password, handed to the container through `--env-file`. The
variable *name* is a normal setting and does travel in an exported flow; the value never does,
because it is the device's rather than the flow's.

The name is resolved the way every other environment reference in Node-RED is, so a variable set
on the group or the enclosing flow is found before the process one. Unset when the node starts is
a hard stop: the node logs an error, shows red, and no pool is built — a login that is silently
`undefined` would otherwise surface much later as the server's own authentication failure.

The two sources are independent; a fixed user with the password from the environment is the usual
pairing. Leaving both alone is what every existing flow does, and it behaves as it always has.

**Advanced** stays as the escape hatch: JSON in the shape the driver's own documentation uses,
merged key by key over the fields above. Adding one option does not discard the rest.

```json
{ "keepAlive": true }
```

## Connection handling

A Node-RED redeploy tears every node down and builds it again. Without care that leaves open
sockets behind until the server runs out of connections. What this package does:

- **One pool per connection node**, reference counted. Ten query nodes on one connection share
  one pool.
- **Lazy connect** — an unused connection node costs nothing.
- **Drain on close**: in-flight queries are awaited (up to 10 s, under Node-RED's 15 s limit),
  then the pool closes and `done()` is called.
- **Bounded queue**: the node admits at most `poolMax` queries at a time and lets at most
  `queueMax` wait. Past that they fail with `QueueOverflowError` instead of piling up in memory.
  This is enforced here rather than left to the driver — `pg` has no queue limit at all, and
  `mssql` and `node:sqlite` have none either.
- **Timeouts**: applied by the driver where it supports them (`statement_timeout`,
  `requestTimeout`, `callTimeout`) plus a hard stop in the node.
- **Backoff on failure**, evaluated when a query arrives rather than on a background timer — a
  stray timer is exactly what survives an unload.
- **No listener build-up**: every `pool.on('error')` and status subscription is removed on close.

## Errors

Failures go through `done()`, so a **Catch** node picks them up. Constraint violations get the
same type whichever database raised them:

`UniqueViolationError`, `ForeignKeyViolationError`, `NotNullViolationError`,
`CheckViolationError`, `ConnectionError`, `TimeoutError`, `QueueOverflowError`,
`PoolClosedError`, `ParameterError`, `SqlSyntaxError`, `QueryError`.

The native code stays available on `err.driverCode` (SQLSTATE, `ORA-` number, SQL Server number).

## Using it outside Node-RED

The core is a plain module:

```js
const { ManagedPool } = require('@aaqu/fromcubes-portal-db');

const pool = new ManagedPool({
  dialect: 'postgres',
  host: 'localhost',
  database: 'app',
  user: 'app',
  password: '...',
});

const { rows } = await pool.query('SELECT * FROM users WHERE id = :id', { id: 5 });
await pool.close();
```

## Development

```bash
npm test              # parser, compiler, pool — no Docker needed
npm run test:nodes    # the nodes, through node-red-node-test-helper
npm run test:integration   # real databases in Docker (testcontainers)
npm run lint
```

Integration tests start one container per database — SQLite needs none, it runs against a temp
file. SQL Server is amd64-only and runs under emulation on Apple Silicon; the Oracle image is
large and slow on first pull.

All seven products run the same contract suite: binding and injection, spread lists, nulls and
empty strings, unicode, dates, binary, decimals, booleans, generated keys, and the fact that each
statement commits on its own. It also creates a column of every type in `lib/sql/types.js` on the
running server — 41 on PostgreSQL, 37 on MariaDB, 34 on MySQL, 33 on SQL Server, 30 on
CockroachDB, 27 on Oracle, 11 on SQLite — so the picker cannot offer a type the database does not
have. On top of that, `flow.test.js` deploys real Node-RED nodes against a
real server and counts connections through `pg_stat_activity` — including across restarts — and
`test/nodes/startup.test.js` starts a 92-node flow with seven unreachable servers to prove that
start-up never waits for a database.

GitHub Actions runs the first three on every push and pull request, one job per database
(`.github/workflows/`).

```bash
npx vitest run --project integration test/integration/sqlite.test.js   # one dialect
```

To try it in a real editor:

```bash
cd ~/.node-red && npm install /path/to/fromcubes-db && node-red
```

## License

Apache-2.0 — see `LICENSE` and `NOTICE`.

The node icon is the "database" icon from [Lucide](https://lucide.dev), used under the ISC
License. Its required notice is reproduced in `THIRD-PARTY-NOTICES.md`.
