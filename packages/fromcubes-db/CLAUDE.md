# @aaqu/fromcubes-portal-db

Node-RED nodes for PostgreSQL, MySQL/MariaDB, SQL Server, Oracle, SQLite and
CockroachDB. Published to npm under the scoped name `@aaqu/fromcubes-portal-db`
(`publishConfig.access` is `public`, so `npm publish` needs no extra flag).

## The one rule

SQL comes from the query node's edit dialog and nowhere else. Values arrive as
`:name` placeholders and are always bound by the driver.

There must never be a code path that puts a value into SQL text — no "SQL from
`msg`" option, no string concatenation, no `sql + value`. `lib/sql/compile.js`
emits either literal text from the parsed statement or a placeholder, and the
tests in `test/unit/injection.test.js` compare the emitted SQL byte for byte
against a benign baseline for every dialect. Any change that could break that
belongs in those tests first.

## Layout

```
lib/sql/parse.js     :name / :...name, dialect-aware lexis
lib/sql/compile.js   -> $1 / @p1 / :p1 / ?
lib/params.js        optional per-parameter type checking
lib/pool.js          ManagedPool: refcount, drain, backoff, timeouts,
                     admission control (poolMax slots + queueMax waiters)
lib/settings.js      per-dialect dialog fields -> driver config
lib/adapters/        one per driver
nodes/               connection + query, each .js with its .html
nodes/icons/         Node-RED looks for icons beside the node files,
                     NOT at the package root
```

## Two invariants that are easy to break

**Admission control lives here, not in the drivers.** Only mysql2 and oracledb
take a queue limit; pg has none at all, and mssql and node:sqlite have none
either. `_acquireSlot` is what makes "bounded queue" true on every dialect, so
do not route a query around it. The query timeout wraps the wait as well as the
statement.

**Do not translate an error twice.** `query()` only calls
`adapter.translateError` for errors that are not already a `DbError`. A
driver's translator does not recognise our own TimeoutError or
QueueOverflowError and downgrades them to QueryError, which silently loses the
type the flow branches on.

## Testing

`npm test` (offline) · `npm run test:nodes` · `npm run test:integration`
(includes `load.test.js`: connection cap, queue shedding, redeploy mid-storm,
verified against pg_stat_activity rather than against our own counters)
(testcontainers; SQLite needs no container). All seven databases run the same
contract suite in `test/integration/contract.js`.

Adding a dialect means: `lib/sql/dialect.js` lexis, `BINDING` and `REUSABLE` in
`lib/sql/compile.js`, an adapter, a `lib/settings.js` builder, dialog fields in
`nodes/connection.html`, and an integration suite reusing the contract.

Node-RED does not reload node modules on redeploy — restart it after changing
anything under `nodes/` or `lib/`.

## Documentation page — keep it current

The user guide is `docs/index.html` — a single self-contained file, ready to
serve from GitHub Pages (Settings → Pages → Deploy from branch → main → /docs).
`docs/.nojekyll` is there so Pages serves the file as-is.

A preview of the same file is published at:

**https://claude.ai/code/artifact/50885e2b-6ab6-40cc-93be-e4d69342a23b**

Source: `docs/index.html` in this repo. It is written by hand, **not generated
from the source**, so nothing warns you when it goes stale.

Update it in the same change as the code whenever any of these move:

- a dialect or driver is added, removed or swapped
- placeholder syntax, parameter types, or result shapes change
- connection dialog fields change
- the error hierarchy changes
- test counts or the databases covered change
- the package name, licence or third-party attributions change

To republish to the same URL, pass that URL to the Artifact tool as `url`
together with the edited file — publishing without it mints a new URL and the
link above goes stale instead.

Keep the README, `nodes/*.html` help panes and this page saying the same thing;
they are three copies of the same claims.
