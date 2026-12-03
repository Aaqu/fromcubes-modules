# Column types per database

Where the official type list for each product lives, whether that page is
complete, and the limits collected from it. This is the source material behind
`lib/sql/types.js` — every number in the catalogue can be traced back to a row
here. Pages checked 2026-08-07, rechecked 2026-11-28 against the releases below.

## The server's own dictionary

Documentation is the source, but a page can be incomplete or out of date, so
the integration suite checks the catalogue against each server's own list of
types (`tests/integration/type-inventory.js`, never shipped):

| Product | Where the server lists its types |
| --- | --- |
| PostgreSQL, CockroachDB, YugabyteDB, TimescaleDB | `pg_type` in `pg_catalog` (base, range, multirange) |
| MySQL, MariaDB, Vitess | the HELP tables, category "Data Types" (root; on Vitess those of the MySQL behind vtgate) |
| SQL Server | `sys.types`, built-in |
| Oracle | `dba_types` without an owner (DBA) |
| TiDB | none — no HELP tables (`mysql.help_category` does not exist); its reference is the list |
| OceanBase | none — `mysql.help_topic` exists but is empty (measured); its reference is the list |
| Firebird | `RDB$TYPES` for `RDB$FIELD_TYPE` — storage types by internal name (`TEXT`, `VARYING`, `INT64` …), mapped to SQL names |
| ClickHouse | `system.data_type_families`, aliases included (`alias_to`); stored type from `system.columns` |
| SQLite | none — any name is accepted and mapped to an affinity |
| CrateDB | `pg_type` in `pg_catalog` — only the types CrateDB maps to PostgreSQL's; `byte`, `ip`, `geo_shape`, `float_vector` are missing from it (measured); stored type from `information_schema.columns` |
| DuckDB | `duckdb_types()` (built-in, aliases included); stored type from `information_schema.columns` |
| Spanner | none — `INFORMATION_SCHEMA.COLUMNS.SPANNER_TYPE` gives a column's type, but nothing lists them; the reference is the list |

Every listed name must be catalogued or left out with a written reason
(system types such as `oid` and `regclass`, PL/SQL-only types, MariaDB's
`sql_mode=ORACLE` types — each "not a column type" one measured). Every alias
must be stored as its type: the suite declares a column both ways and reads
back what the dictionary recorded. That check found, on 2026-11-28: the
canonical spellings `time/timestamp without time zone` missing on PostgreSQL and
CockroachDB, `numeric` being a type of its own in SQL Server's `sys.types`, MySQL's
`GEOMCOLLECTION` refused by MariaDB, 28 MariaDB synonyms (`int1`…`int8`,
`float4`/`float8`, `national varchar`, `long varchar`, …), `char byte` on MySQL,
`real`/`double precision` on Oracle, and MariaDB 12.3's `XMLTYPE`.

## Versions run against

Every limit below is also asked of a live server by
`tests/integration/contract.js`: the catalogue's own boundaries must be
accepted, and the value just past each of them refused (or, where a server takes
more than its manual promises, the gap is pinned as such). The images are in
`tests/integration/images.js`; `FCDB_IMAGE_<PRODUCT>` swaps one, e.g. for an
LTS line.

| Product | Image | Line |
| --- | --- | --- |
| PostgreSQL | `postgres:19.0-alpine` | 19, released 2026-11-19 |
| CockroachDB | `cockroachdb/cockroach:v26.4.1` | 26.4 |
| YugabyteDB | `yugabytedb/yugabyte:2026.1.3.1-b6` | 2026.1 STS (2025.2 is the LTS); YSQL on PostgreSQL 15 |
| TimescaleDB | `timescale/timescaledb:2.32.2-pg18` | 2.32 on PostgreSQL 18, checked 2026-12-01 |
| CrateDB | `crate:6.5.2` | 6.5, single node (`-Cdiscovery.type=single-node`), checked 2026-12-02 |
| MySQL | `mysql:26.10` | 26.10 innovation (9.7 is the LTS) |
| MariaDB | `mariadb:13.1` | 13.1 stable (12.3 is the LTS) |
| TiDB | `pingcap/tidb:v8.5.8` | 8.5 LTS (9.0 is beta) |
| OceanBase | `oceanbase/oceanbase-ce:4.4.2-lts` | 4.4.2 LTS Community Edition, MySQL mode, `MODE=slim`, checked 2026-12-01 |
| Vitess | `vitess/vttestserver:v24.0.5-mysql84` | 24.0 on MySQL 8.4, checked 2026-12-01 (amd64 only) |
| SQL Server | `mcr.microsoft.com/mssql/server:2025-latest` | 2025 |
| Oracle | `gvenzl/oracle-free:23.26.4-slim-faststart` | 26ai Free |
| Firebird | `firebirdsql/firebird:5.0.3` | 5.0 (4.0 still maintained) |
| ClickHouse | `clickhouse/clickhouse-server:26.11` | 26.11 (26.8, 26.3 and 25.8 are LTS) |
| SQLite | `node:sqlite` in Node 24 | — |
| DuckDB | `@duckdb/node-api` 2.0.1-r.1, in process | 2.0 |
| Spanner | `gcr.io/cloud-spanner-emulator/emulator:1.5.59` | the emulator, GoogleSQL dialect |

Older lines still supported and widely run are a job each in
`.github/workflows/db-integration.yml`: PostgreSQL 15, CockroachDB 25.4, MySQL
8.4 LTS and 9.7 LTS, MariaDB 10.11, 11.4, 11.8 and 12.3 LTS, SQL Server 2022,
Firebird 4.0, ClickHouse 26.8, 26.3 and 25.8 LTS. A type
or limit a version does not have carries `since` / `maxDateBefore` in the
catalogue, and the suite reads the server's version and skips it there:

| Type | Since |
| --- | --- |
| MySQL `VECTOR` | 9.0 |
| MariaDB `VECTOR` / `UUID` / `INET4` / `INET6` / `XMLTYPE` | 11.7 / 10.7 / 10.10 / 10.5 / 12.3 |
| MariaDB `TIMESTAMP` to 2106 | 11.5 (2038 before — measured on 10.11 and 11.4) |
| SQL Server `json`, `vector` | 2025 (17.x) |
| Oracle `JSON` / `BOOLEAN` / `VECTOR` | 21c / 23ai / 23ai |
| ClickHouse `QBit` / `Geometry` / `Time`, `Time64` / `MultiPoint` | 25.10 / 25.11 / 25.12 (on by default; experimental before) / 26.8 — each measured on every release between |

The picker lists the newest catalogue and marks these (`vector(n) — 9.0+`); an
older server refuses the type itself.

## Sources

| Product | Official type documentation | Complete list? | Limits on that page? |
| --- | --- | --- | --- |
| PostgreSQL | <https://www.postgresql.org/docs/current/datatype.html> | yes — Table 8.1, with aliases; ranges in 8.17 | no — sections 8.1–8.17 |
| CockroachDB | <https://www.cockroachlabs.com/docs/stable/data-types> | yes — 24 types, no alias column | no — one page per type |
| MySQL | <https://dev.mysql.com/doc/refman/9.7/en/data-types.html> | no — an index; the list is on five sub-pages | no — `storage-requirements.html` |
| MariaDB | <https://mariadb.com/docs/server/reference/data-types/> | no — an index; the list is on sub-pages | no — one page per type |
| SQL Server | <https://learn.microsoft.com/en-us/sql/t-sql/data-types/data-types-transact-sql> | yes — every system type in 7 categories | no — one page per type; synonyms in `data-type-synonyms-transact-sql` |
| Oracle | <https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/Data-Types.html> | **yes — Table 2-1, codes and limits in one place** | **yes** |
| SQLite | <https://www.sqlite.org/datatype3.html> | yes — 5 storage classes, 5 affinities | n/a — the engine ignores limits |
| ClickHouse | <https://clickhouse.com/docs/sql-reference/data-types> | no — an index; `system.data_type_families` is the list | no — one page per type |
| DuckDB | <https://duckdb.org/docs/stable/sql/data_types/overview> | yes — general-purpose and nested types, with aliases | partly — numeric, timestamp and interval pages |
| Spanner | <https://cloud.google.com/spanner/docs/reference/standard-sql/data-types> | yes — one page, GoogleSQL | yes |

Three things follow from that table, and they shape the catalogue:

- Oracle is the only product whose reference gives the whole list *and* the
  limits in one table. Everywhere else the limits come from per-type pages.
- **Length semantics differ between products.** PostgreSQL, CockroachDB, MySQL
  and MariaDB count characters; SQL Server counts bytes for `varchar` and
  byte-pairs for `nvarchar`; Oracle counts bytes unless the declaration says
  `CHAR`. A length check that ignores this is wrong on four of the seven.
- SQLite enforces nothing. The length check we do there is *our* check, not a
  reflection of what the database would do.

## PostgreSQL

Sources: [character types](https://www.postgresql.org/docs/current/datatype-character.html),
[numeric types](https://www.postgresql.org/docs/current/datatype-numeric.html),
[date/time types](https://www.postgresql.org/docs/current/datatype-datetime.html).

| Type | Limit |
| --- | --- |
| `varchar(n)`, `char(n)` | n ≤ 10 485 760, **counted in characters**; a value holds about 1 GB |
| `text` | ~1 GB, no declared length |
| `smallint` | −32 768 … 32 767 |
| `integer` | −2 147 483 648 … 2 147 483 647 |
| `bigint` | −2⁶³ … 2⁶³−1 |
| `numeric(p,s)` | p ≤ 1000, s −1000 … 1000; undeclared: 131 072 digits before, 16 383 after the point |
| `real` | ~1E−37 … 1E+37, at least 6 decimal digits |
| `double precision` | ~1E−307 … 1E+308, at least 15 decimal digits |
| `timestamp(p)`, `time(p)`, `interval(p)` | p 0 … 6 |
| `date` | 4713 BC … 5874897 AD by the table; **measured floor 4714-11-24 BC** (Julian day zero, ISO year −4713); `timestamp` to 294276 AD |
| `money` | −92233720368547758.08 … 92233720368547758.07 |
| `uuid` | 32 hex digits; hyphens optional, braces and `urn:uuid:` accepted |
| `inet` / `cidr` | an address with an optional netmask; `cidr` refuses bits set to the right of it |
| `macaddr` / `macaddr8` | 6 or 8 bytes of hex, one consistent separator or none |
| `bit(n)` / `bit varying(n)` | `0` and `1` only; `bit(n)` is exactly n, `bit varying(n)` at most n |
| `numeric`, `real`, `double precision` | also accept `NaN`, `Infinity`, `-Infinity` as values |
| `int4range` … `daterange` | a range literal — `[1,5)`, `(,)` — or `empty`; the bounds are the server's to parse |
| `int4multirange` … `datemultirange` | `{` ranges `}`, `{}` included |
| `jsonpath` | a path expression, parsed by the server |

`char` written bare is `char(1)`; `varchar` written bare is unlimited. `serial`
is an `int4` with a sequence on its default — Table 8.2 gives the range as
1 … n, but that is the sequence, and the column stores negative values.

## CockroachDB

Sources: [STRING](https://www.cockroachlabs.com/docs/stable/string),
[DECIMAL](https://www.cockroachlabs.com/docs/stable/decimal),
[INT](https://www.cockroachlabs.com/docs/stable/int).

| Type | Limit |
| --- | --- |
| `STRING(n)`, `VARCHAR(n)` | n counts Unicode code points. **No documented maximum** — only advice to stay under 64 KiB and a warning above 1 MiB |
| `DECIMAL(p,s)` (aliases `DEC`, `NUMERIC`) | **maximum p and s not documented** |
| `INT`, `INT8`, `INT64`, `BIGINT`, `INTEGER` | −2⁶³+1 … 2⁶³−1 |
| `INT2`, `SMALLINT` | −32 768 … 32 767 |
| `INT4` | −2 147 483 648 … 2 147 483 647 |
| `SERIAL`, `SERIAL4`, `SMALLSERIAL` | **all INT8** under the default `serial_normalization = rowid` — measured: 32 768 lands in a `SMALLSERIAL` unchanged |
| `DATE`, `TIMESTAMP` | from 4714-11-24 BC (ISO year −4713) |
| `VECTOR(n)` | n ≤ 16 000, float32 elements |
| `BOX2D`, `LTREE`, `CITEXT`, `TSVECTOR`, `TSQUERY`, `PG_LSN` | text the server parses; `LTREE` checked for its dotted-label shape |
| `INTERVAL` | ISO 8601, `1-2 3 4:5:6`, or `1 yr 2 mons 3 d` |

The two gaps are closed by measurement, not by guessing. The contract suite
binary-searches for the real ceiling against a live server, and on
CockroachDB 24.1 it finds none: `STRING(2147483647)` and `DECIMAL(2147483647)`
are both accepted. So the catalogue leaves both unbounded, and that is a
measured answer rather than an absent one.

**Where the server corrupts instead of refusing.** On v26.4.1 a bound value that
does not fit `INT2` or `INT4` is wrapped, not rejected: 40 000 into an `INT2`
reads back as −25 536. The declared type's range check is the only thing
between a flow and that row. The contract suite pins the behaviour so a fix
upstream is noticed.

**Where the reference is wrong.** The INT page gives a symmetric range stopping
at −9 223 372 036 854 775 807. The server takes −9 223 372 036 854 775 808:
the contract suite inserts it into an `INT8` column and it lands. The catalogue
follows the measurement, and the suite asks again on every run — rejecting that
value would refuse a row CockroachDB stores.

## MySQL

Sources: [string types](https://dev.mysql.com/doc/refman/9.7/en/string-type-syntax.html),
[integer types](https://dev.mysql.com/doc/refman/9.7/en/integer-types.html),
[fixed-point types](https://dev.mysql.com/doc/refman/9.7/en/fixed-point-types.html),
[VECTOR](https://dev.mysql.com/doc/refman/9.7/en/vector.html),
[fractional seconds](https://dev.mysql.com/doc/refman/9.7/en/fractional-seconds.html).

| Type | Limit |
| --- | --- |
| `CHAR(n)` | n ≤ 255 characters |
| `VARCHAR(n)` | n ≤ 65 535 characters, bounded by the 65 535 **byte** row limit (utf8mb3 → 21 844 in practice) |
| `BINARY(n)` / `VARBINARY(n)` | 255 / 65 535 bytes |
| `TINYTEXT` / `TEXT` / `MEDIUMTEXT` / `LONGTEXT` | 255 / 65 535 / 16 777 215 / 4 294 967 295 characters |
| `TINYBLOB` / `BLOB` / `MEDIUMBLOB` / `LONGBLOB` | the same, in bytes |
| `TINYINT` | −128 … 127 (unsigned 0 … 255) |
| `SMALLINT` | −32 768 … 32 767 (unsigned 0 … 65 535) |
| `MEDIUMINT` | −8 388 608 … 8 388 607 (unsigned 0 … 16 777 215) |
| `INT` | −2 147 483 648 … 2 147 483 647 (unsigned 0 … 4 294 967 295) |
| `BIGINT` | −2⁶³ … 2⁶³−1 (unsigned 0 … 2⁶⁴−1) |
| `DECIMAL(M,D)` | M ≤ 65, D ≤ 30 and D ≤ M; `DECIMAL` alone means `DECIMAL(10,0)` |
| `DATE`, `DATETIME` | 1000-01-01 … 9999-12-31, fractional seconds 0 … 6 |
| `TIMESTAMP` | **1970-01-01 … 2038-01-19** — a fifth of DATETIME's range |
| `TIME` | a signed duration, −838:59:59 … 838:59:59 — not a point in time |
| `YEAR` | 1901 … 2155, and 0000 |
| `BIT(M)` | M 1 … 64; the value is `0`/`1` digits or a number below 2^M |
| `ENUM`, `SET` | member at most 255 characters; a SET holds at most 64 of them |
| `FLOAT` / `DOUBLE` | ±3.402823466e38 / ±1.7976931348623157e308 |
| `VECTOR(n)` | n ≤ 16 383 float32 elements; bound as their little-endian bytes |
| `MULTIPOINT`, `MULTILINESTRING`, `MULTIPOLYGON`, `GEOMETRYCOLLECTION` (`GEOMCOLLECTION`) | WKT/WKB, the server's to parse |

**A fraction with no room is rounded, not cut.** `DATETIME` and `TIMESTAMP`
without a precision hold whole seconds, and 03:14:07.6 becomes 03:14:08 — past
`TIMESTAMP`'s last second. The range check therefore looks at the value the
column will store, at the declared precision.

**The server takes years the manual does not.** `DATE` and `DATETIME` accept
years 0 … 999 although the documented range starts at 1000. The catalogue keeps
to the documented range; the contract suite pins the difference.

**`(M)` belongs to `TEXT` and `BLOB` alone.** `TINYTEXT(10)`, `MEDIUMBLOB(10)`
and the rest are syntax errors — the server said so when the contract suite
tried to create one, which is why the four TINY/MEDIUM/LONG pairs take no
argument here and carry their ceiling as the type's own.

## MariaDB

Sources: [DECIMAL](https://mariadb.com/docs/server/reference/data-types/numeric-data-types/decimal),
[VARCHAR](https://mariadb.com/docs/server/reference/data-types/string-data-types/varchar),
[XMLTYPE](https://mariadb.com/docs/server/reference/data-types/string-data-types/xmltype).

MariaDB runs on the MySQL engine here, but two limits genuinely differ, which
is why it gets its own entry in the catalogue rather than inheriting MySQL's:

| Type | MariaDB | MySQL |
| --- | --- | --- |
| `VARCHAR(n)` | n 0 … 65 532 | n ≤ 65 535 |
| `DECIMAL(M,D)` | D ≤ 38 (since 10.2.1) | D ≤ 30 |

MariaDB adds `VECTOR(n)` (11.7+, float32, n ≤ 16 383), `UUID`, `INET4`,
`INET6` and `XMLTYPE` (12.3+: XML text, no length — `XMLTYPE(100)` is an error —
and no validation yet). It has many more synonyms than MySQL lists, each
stored as the type it stands for: `INT1`…`INT4`, `INT8`, `MIDDLEINT`, `FLOAT4`,
`FLOAT8`, the `NATIONAL`/`NCHAR` spellings of `CHAR`/`VARCHAR`, `LONG VARCHAR`
(= `MEDIUMTEXT`), `LONG VARBINARY` (= `MEDIUMBLOB`), `SQL_TSI_YEAR`. It
refuses MySQL's `GEOMCOLLECTION`. Its `DATETIME` **truncates** a fraction it has no room for where MySQL
rounds, so 9999-12-31 23:59:59.9 stays in range here. Like MySQL it stores
years outside 1000 … 9999 that its manual does not promise; the catalogue keeps
to the manual.

MariaDB 11.5 also moved `TIMESTAMP`'s ceiling from 2038-01-19 to 2106-02-07.
The catalogue holds the later one: refusing a row a current server accepts is
the worse of the two mistakes. MariaDB's `UUID` takes hyphens after any pair of
digits, or none at all, and rejects the braces PostgreSQL allows.

Everything else matches the MySQL table above.

## TiDB

Sources: [Data types](https://docs.pingcap.com/tidb/stable/data-type-overview),
[Vector data types](https://docs.pingcap.com/tidb/stable/vector-search-data-types).

"TiDB supports all the data types in MySQL except the Spatial type", so the
catalogue is MySQL's minus the eight spatial types. Measured differences:
`CHAR BYTE` (MySQL's `BINARY` synonym) is a syntax error; `VECTOR(n)` (8.4+,
float32, n ≤ 16 383) takes `[1,2.5]` text, not the float32 bytes MySQL takes
("Invalid vector text"), and a vector column is reported to the driver as
LONGTEXT, so it reads back as that text. Like MySQL it stores years 0 … 999
its reference does not promise.

## OceanBase

Sources: [Data types (MySQL mode)](https://en.oceanbase.com/docs/common-oceanbase-database-10000000001719944).

The Community Edition runs in MySQL mode only (Oracle mode is the enterprise
edition's), reports itself as `5.7.25-OceanBase_CE-v4.4.2.1` and documents
MySQL's types, so the catalogue is MySQL's; the contract reads OceanBase's own
number. Measured differences: `CHAR BYTE` is a syntax error; `TIMESTAMP` holds
DATETIME's range — 9999-12-31 23:59:59.999999 is stored, year 10 000 refused,
1969 and 2039 stored — so the catalogue gives it 1000 … 9999 rather than MySQL's
1970 … 2038; years 0 … 999 are stored in DATE, DATETIME and TIMESTAMP although
not promised (`acceptsBeyond`). Not a type, but met by every flow: a session may
hold 50 open prepared statements (`open_cursors`), and every value is bound
through one, so the mysql adapter keeps at most 32 per connection there
(`PREPARED_PER_CONNECTION`). `mysql.help_topic` is empty: no dictionary
inventory. `CALL` returns its result sets as MySQL's does.

## Vitess

Sources: [MySQL compatibility](https://vitess.io/docs/reference/compatibility/mysql-compatibility/).

Vitess routes statements to MySQL servers (its tablets) and stores nothing
itself, so the column types are those of the MySQL behind it — 8.0 or 8.4 — and
the catalogue is MySQL's. Its HELP tables answer through vtgate and list
exactly MySQL's (measured). The version the contract reads is MySQL's
(`8.4.6-Vitess`), so `VECTOR` (MySQL 9.0) is skipped. One measured difference
that is not a type: `CALL` cannot be prepared ("unrecognized prepare
statement"), so no stored procedure runs through this node — result sets and
output parameters are refused for Vitess.

## YugabyteDB

Sources: [Data types (YSQL)](https://docs.yugabyte.com/stable/api/ysql/datatypes/).

YSQL is PostgreSQL's query layer (PostgreSQL 15 in 2026.1): every type in the
PostgreSQL table above is accepted as a column, and its `pg_type` lists nothing
PostgreSQL's does not. One measured difference: `numeric` refuses `NaN` and
`±Infinity` ("DECIMAL does not support NaN yet"), so the catalogue refuses them
before the server does. `xml` values need 2026.1: 2025.2 creates the column but
refuses any value ("unsupported XML feature" — built without libxml).

## TimescaleDB

Sources: [TimescaleDB is PostgreSQL](https://docs.timescale.com/use-timescale/latest/schema-management/),
[hypertables](https://docs.timescale.com/use-timescale/latest/hypertables/).

TimescaleDB is an extension loaded into PostgreSQL, not a server of its own: the
column types are PostgreSQL's, so the catalogue is the PostgreSQL table above,
checked against the PostgreSQL version its image ships (18 in 2.32). The
extension adds functions (`time_bucket`, `create_hypertable`) and keeps its own
types in `_timescaledb_*` schemas — internal, never a column a flow declares —
so `pg_catalog` lists exactly PostgreSQL's (measured). A hypertable is an
ordinary table to a statement; its one rule a flow meets is that a unique key
must include the time column.

## CrateDB

Sources: [Data types](https://cratedb.com/docs/crate/reference/en/latest/general/ddl/data-types.html),
[PostgreSQL wire protocol](https://cratedb.com/docs/crate/reference/en/latest/interfaces/postgres.html).

CrateDB speaks PostgreSQL's wire protocol (the pg driver, the postgres engine)
but is its own database with its own types:

| Type | Aliases | Limit |
| --- | --- | --- |
| `boolean` | — | `bool` is "Cannot find data type" |
| `text` | `string` | — |
| `varchar(n)` | `character varying` | n ≤ 2147483647 (one more: "integer overflow", measured); stored as `text` |
| `char(n)` | `character` | as varchar; bare = 1 |
| `byte` | — | -128 … 127 |
| `smallint`, `integer` | `short`/`int2`, `int`/`int4` | 16 / 32 bit |
| `bigint` | `long`, `int8` | -9223372036854775807 … 9223372036854775806 — one short of int64 at both ends (measured) |
| `real`, `double precision` | `float`/`float4`, `double`/`float8` | IEEE |
| `numeric(p,s)` | `decimal` | p ≤ 38 ("Only up to 38 can be stored"); bare `NUMERIC` is refused as a column |
| `date`, `timestamp`, `timestamp with time zone` | `timestamp without time zone`, `timestamptz` | milliseconds; from year 1 — earlier years go out as pg's "BC" text, which CrateDB cannot parse. `timestamptz` also takes year 0 (`acceptsBeyond`) |
| `bit(n)` | — | 0/1 text |
| `ip` | — | IPv4 or IPv6 text |
| `uuid` | — | |
| `object` | — | a JSON object |
| `geo_shape` | — | GeoJSON |
| `float_vector(n)` | — | n ≤ 2048, bound as an array (text is refused) |

Left out, measured: `geo_point` (no bound value reaches it — WKT, an array and
a cast all fail with "illegal syntax"; only a literal in the SQL does),
`interval` and `time with time zone` ("does not support storage"), no binary
type at all (`bytea` is "Cannot find data type"). DATE reads only `YYYY-MM-DD`,
so the adapter sends a day there (`bindAs: "day"`). Arrays (`ARRAY(INTEGER)`)
bind as JS arrays when undeclared.

Not types, but met by every flow: no transactions (BEGIN and COMMIT are
accepted and ignored, ROLLBACK is a syntax error — refused up front,
`lib/capabilities.js`); no UNIQUE constraint (only PRIMARY KEY); no
auto-increment (`gen_random_text_uuid()`); a write is seen by the next read
only after the table refreshes (once a second, or `REFRESH TABLE`).

## Firebird

Sources: [Firebird 5.0 Language Reference, Data Types and Subtypes](https://firebirdsql.org/file/documentation/html/en/refdocs/fblangref50/firebird-50-language-reference.html#fblangref50-datatypes),
the [4.0 release notes](https://firebirdsql.org/file/documentation/release_notes/html/en/4_0/rlsnotes40.html)
for what 4.0 added. Firebird 4.0 is the floor: `INT128`, `DECFLOAT`, the time
zone types, `BINARY`/`VARBINARY` and 38-digit `NUMERIC` all arrived in it.

| Type | Limit |
| --- | --- |
| `smallint`, `integer` (`int`), `bigint` | 16, 32, 64 bits signed |
| `int128` | −2¹²⁷ … 2¹²⁷ − 1 |
| `numeric(p,s)`, `decimal(p,s)` (`dec`) | p 1 … 38, s 0 … p; bare is (9,0). Stored as different sub-types, so not each other's alias |
| `decfloat(16)`, `decfloat(34)` | only those two; bare is 34 |
| `float(p)` (`real`) | p binary, 1 … 24 single, 25 … 53 double |
| `double precision` | IEEE double |
| `date`, `timestamp` | 0001-01-01 … 9999-12-31; timestamps to 1/10 000 s, one digit more than a Date |
| `time`, `time with time zone`, `timestamp with time zone` | zone as a displacement, `Z` or `UTC` (region names are not accepted by the check: the adapter encodes the zone itself) |
| `char(n)` (`character`), `varchar(n)` (`character varying`, `char varying`) | n characters; 32 767 / 32 765 **bytes**, so a UTF8 column stops at a quarter of that |
| `nchar`, `nchar varying` (the `national …` spellings) | as char/varchar, character set ISO8859_1 — a type apart, the dictionary shows the other character set |
| `binary(n)`, `varbinary(n)` (`binary varying`) | bytes, 32 767 / 32 765 |
| `boolean` | — |
| `blob` (`blob sub_type binary`, `… 0`), `blob sub_type text` (`… 1`) | no length |

Measured: the dictionary lists `QUAD`, `CSTRING` and `BLOB_ID` too — internal
or UDF-only, refused as columns. The driver (node-firebird) moves every date and
time parameter through a local-time JS Date with milliseconds only, and reads
`DATE`/`TIMESTAMP` back the same way; `lib/adapters/firebird.js` encodes and
decodes them itself on this package's connections (UTC, four fractional digits,
the zone as a displacement), and reads `TIME` as text.

## ClickHouse

Sources: [ClickHouse Data Types](https://clickhouse.com/docs/sql-reference/data-types),
one page per type, and `system.data_type_families` for the aliases. Names are
case-sensitive on the server (`Int32`; `int32` is refused), so the catalogue
keeps the server's spelling and matches a declaration in any case.

| Type | Limit |
| --- | --- |
| `Int8` … `Int256`, `UInt8` … `UInt256` | their bit width; the MySQL spellings (`TINYINT`, `INT`, `BIGINT` …) are aliases, `… UNSIGNED` the UInt |
| `Float32`, `Float64`, `BFloat16` | IEEE single / double, bfloat16 |
| `Decimal(p,s)` (`dec`, `numeric`, `fixed`) | p 1 … 76; `Decimal32(s)` … `Decimal256(s)` fix p at 9 / 18 / 38 / 76 |
| `Bool` | — |
| `String` (`text`, `varchar`, `blob`, 30 SQL spellings) | bytes, no limit; a length after an alias is ignored |
| `FixedString(n)` (`binary`) | n bytes, zero-padded |
| `UUID`, `IPv4`, `IPv6` | — |
| `Date`, `Date32` | 1970-01-01 … 2149-06-06 / 1900-01-01 … 2299-12-31 |
| `DateTime` (`timestamp`), `DateTime64(p)` | whole seconds 1970 … 2106-02-07 06:28:15 / p 0 … 9, 1900 … 2299; past milliseconds a value stays text |
| `Time`, `Time64(p)` | −999:59:59 … 999:59:59 |
| `Enum8`, `Enum16`, `Enum`, `JSON`, `Array`, `Tuple`, `Map`, `Variant`, `QBit` | a declaration names what is inside: `Array(Int32)`, `Enum8('a' = 1)` |
| `Nullable(T)`, `LowCardinality(T)` | checked as T |
| `IntervalSecond` … `IntervalYear` | a count of that unit, Int64 |
| `Point`, `Ring`, `LineString`, `MultiPoint`, `MultiLineString`, `Polygon`, `MultiPolygon`, `Geometry` | their text form, `(1,2)`, `[(0,0),(1,1)]` |

Every parameter travels as `{pN:Nullable(String)}` and the server converts the
text to the column's type, so the SQL depends on the text alone. The adapter
fixes the session defaults that would lose data (`lib/adapters/clickhouse.js`):
NULL into a column that is not `Nullable` is refused, not stored as 0;
64-bit integers and decimals come back as text, DateTime as UTC.

Measured, and pinned by the contract suite rather than skipped: a number past
its type wraps (`Int8` 128 is stored as −128) and a `Date`/`DateTime` past its
range is clamped to the end — silently; the declared type's range check is what
refuses them. `Date32` and `DateTime64` store 1899 and 2300 though the manual
says 1900 … 2299. There is no `UNIQUE` (a second equal row lands), no binary
parameter (bytes that are not UTF-8 are refused — send hex and write
`unhex(:name)`), no row count for `UPDATE`/`DELETE` (`rowCount` is `null`), and
`DELETE` needs a `WHERE`. Left out, each measured: `Dynamic` (a parameter in
`VALUES` is stored as its own placeholder text), `AggregateFunction`,
`SimpleAggregateFunction` (declare the type inside), `Nested` (flattened into
arrays), `Nothing` and the deprecated `Object`.

## DuckDB

Sources: [Data Types overview](https://duckdb.org/docs/stable/sql/data_types/overview),
[Numeric Types](https://duckdb.org/docs/stable/sql/data_types/numeric),
[Timestamp Types](https://duckdb.org/docs/stable/sql/data_types/timestamp),
[Interval Type](https://duckdb.org/docs/stable/sql/data_types/interval),
and `duckdb_types()` for the aliases. Version 2.0 (`@duckdb/node-api` 2.0.1-r.1).

| Type | Limit |
| --- | --- |
| `tinyint`, `smallint`, `integer`, `bigint`, `hugeint` (`int1` … `int128`, `int`, `long`, `short`, `signed`, `oid`) | 8 / 16 / 32 / 64 / 128-bit signed |
| `utinyint` … `uhugeint` (`uint8` … `uint128`) | 0 … 2⁸−1 / … / 2¹²⁸−1 |
| `bignum` (`varint`) | variable length, about ±4.27e20201778 — nothing a flow can reach |
| `decimal(p,s)` (`numeric`, `dec`) | p 1 … 38, s 0 … p; bare `DECIMAL` is (18,3), `DECIMAL(p)` is scale 0 |
| `float` (`float4`, `real`), `double` (`float8`) | IEEE single / double; `NaN`, `Infinity` accepted (not in `decimal`) |
| `boolean` (`bool`, `logical`) | — |
| `varchar` (`char`, `bpchar`, `text`, `string`, `nvarchar`) | no limit; `VARCHAR(n)` is accepted and **not enforced** (measured) — a declared length is our check only |
| `blob` (`bytea`, `binary`, `varbinary`) | no length; `BLOB(n)` refused |
| `bit` (`bitstring`) | a string of 0 and 1 |
| `uuid` (`guid`), `json` | — |
| `date`, `timestamp` (`datetime`), `timestamp_s`, `timestamp_ms`, `timestamp with time zone` (`timestamptz`) | 5877642 BC … 294247 AD, past a JS Date both ways; `timestamp` keeps microseconds (text past three digits) |
| `timestamp_ns`, `timestamptz_ns` | 1677-09-21 00:12:43.145224194 … 2262-04-11 23:47:16.854775806 UTC (int64 nanoseconds, the ends reserved for ±infinity — measured; the catalogue's ends are rounded inwards to milliseconds) |
| `time`, `time_ns`, `time with time zone` (`timetz`) | a time of day as text; 24:00:00 accepted; `TIME(p)` refused |
| `interval` | DuckDB's text: `1 day 2 hours`, `01:02:03`, `2 days ago`; ISO 8601 `P1DT2H` refused (measured) |
| `struct` (`row`), `map`, `union`, `tuple`, `enum` | a declaration names what is inside: `STRUCT(a INTEGER)`, `MAP(VARCHAR, INTEGER)`, `ENUM('a', 'b')` |
| `variant`, `geometry` | any value / WKT text |

A list is declared `INTEGER[]` and an array `INTEGER[3]` — the element type,
not a type name, so they are not in the catalogue (an `auto` parameter binds a
JS array). Left out, each measured: `null` and `type` (refused as columns),
`parquet_variant` (the Parquet reader's internal form of `variant`).

Every value is bound through DuckDB's prepared-statement API (`$n`), typed by
what the statement expects at that position: an exact number into `decimal`,
`hugeint` or `bignum` goes as its own digits and DuckDB's cast — strict,
refusing a value that does not fit — makes it the column's type. `TIMESTAMP`
drops an offset in text without applying it, so date text is rewritten as its
UTC wall clock first; the instance's `TimeZone` is UTC.

## Spanner

Sources: [GoogleSQL data types](https://cloud.google.com/spanner/docs/reference/standard-sql/data-types),
[DDL reference](https://cloud.google.com/spanner/docs/reference/standard-sql/data-definition-language).
Measured on the emulator, `gcr.io/cloud-spanner-emulator/emulator:1.5.59`.

| Type | Limit |
| --- | --- |
| `BOOL` | — |
| `INT64` | −2⁶³ … 2⁶³−1 |
| `FLOAT32`, `FLOAT64` | IEEE single / double; `NaN`, `±Infinity` accepted |
| `NUMERIC` | fixed precision 38, scale 9: ±(10²⁹ − 10⁻⁹); `NUMERIC(p,s)` is a syntax error, a tenth fractional digit is refused ("Could not parse") |
| `STRING(n)` | n 1 … 2621440 **characters**, or `STRING(MAX)`; bare `STRING` refused as a column (measured) |
| `BYTES(n)` | n 1 … 10485760 bytes, or `BYTES(MAX)` |
| `DATE` | 0001-01-01 … 9999-12-31 |
| `TIMESTAMP` | 0001-01-01 00:00:00 … 9999-12-31 23:59:59.999999999 UTC, nanoseconds — text keeps them past milliseconds |
| `JSON`, `UUID` | — |

No aliases: `INTEGER`, `INT`, `BIGINT`, `DOUBLE`, `REAL`, `DECIMAL`, `BIGNUMERIC`,
`DATETIME`, `TIME`, `GEOGRAPHY` are all refused as column types (measured).
Left out of the catalogue: `ARRAY<T>` (the element type sits in angle
brackets, which a declaration here cannot hold — an `auto` parameter binds a
JS array as an ARRAY of what its elements are), `STRUCT` and `INTERVAL` (query
values, not column types — the emulator refuses both as a column),
`TOKENLIST` (only a hidden generated search column), `PROTO`/`ENUM` (need a
proto bundle in the schema), `PG_*` (PostgreSQL-dialect databases only).

Every value goes as a query parameter with its type in `param_types`: the
declared type, or the JS value's own. Spanner coerces a STRING parameter to
DATE and TIMESTAMP only, and a NULL must carry a type (the emulator refuses an
untyped one), so an undeclared NULL is sent as a STRING — declare the column's
type for a NULL into any other column.

## SQL Server

Sources: [char and varchar](https://learn.microsoft.com/en-us/sql/t-sql/data-types/char-and-varchar-transact-sql),
[nchar and nvarchar](https://learn.microsoft.com/en-us/sql/t-sql/data-types/nchar-and-nvarchar-transact-sql),
[decimal and numeric](https://learn.microsoft.com/en-us/sql/t-sql/data-types/decimal-and-numeric-transact-sql),
[int, bigint, smallint, tinyint](https://learn.microsoft.com/en-us/sql/t-sql/data-types/int-bigint-smallint-and-tinyint-transact-sql),
[datetime2](https://learn.microsoft.com/en-us/sql/t-sql/data-types/datetime2-transact-sql).

| Type | Limit |
| --- | --- |
| `char(n)`, `varchar(n)` | n 1 … 8000 **bytes**. The reference is blunt about it: "n never defines numbers of characters" |
| `varchar(max)` | up to 2³¹−1 bytes |
| `nchar(n)`, `nvarchar(n)` | n 1 … 4000 **byte-pairs**, i.e. UTF-16 units; a supplementary character costs two |
| `nvarchar(max)` | up to 2 GB |
| `decimal(p,s)`, `numeric(p,s)` | p 1 … 38 (default 18), s 0 … p (default 0); range ±10³⁸−1. Functionally identical, but two types in `sys.types` — catalogued as two, not as an alias |
| `tinyint` | **0 … 255** — unsigned, unlike MySQL's `TINYINT` |
| `smallint` | −32 768 … 32 767 |
| `int` | −2 147 483 648 … 2 147 483 647 |
| `bigint` | −2⁶³ … 2⁶³−1 |
| `datetime2(n)` | n 0 … 7 (default 7); 0001-01-01 … 9999-12-31 |

| `money` / `smallmoney` | ±922337203685477.5807 / ±214748.3647 |
| `real` | ±3.4e38 — an order of magnitude narrower than `float` |
| `float(n)` | n is a **mantissa bit width**, 1 … 53, not a count of decimal digits |
| `uniqueidentifier` | the hyphenated GUID shape, exactly; not merely 36 characters |
| `datetime` | **from 1753-01-01** — `datetime2` starts at 0001-01-01 |
| `smalldatetime` | 1900-01-01 … 2079-06-06, **rounded to the minute** — 23:59:29.998 is the last value that stays on the 6th |
| `time(n)` | a time of day as text, `HH:MM[:SS[.fffffff]]`, n 0 … 7 — not a Date |
| `datetimeoffset(n)` | keeps the offset it was written with; text carries all seven digits |
| `vector(n[, float32\|float16])` | SQL Server 2025, n ≤ 1998, float32 range |
| `date`, `datetime2`, `datetimeoffset` | 0001-01-01 … 9999-12-31 |
| `decimal(p,s)` | s ≤ p, and `decimal` alone means `decimal(18,0)` |

`sysname` is `nvarchar(128)` and takes no argument of its own.

T-SQL's `::` (`geography::STGeomFromText(…)`, `ON SCHEMA::dbo`) is statement
text, never a placeholder.

## Oracle

Sources: [Data Types, Table 2-1](https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/Data-Types.html),
[VECTOR](https://docs.oracle.com/en/database/oracle/oracle-database/26/vecse/create-tables-using-vector-data-type.html).

| Type | Limit |
| --- | --- |
| `VARCHAR2(n)`, `NVARCHAR2(n)` | 4000 bytes standard, 32 767 with extended data types (`MAX_STRING_SIZE`) |
| `CHAR(n)`, `NCHAR(n)` | 2000 bytes |
| `RAW(n)` | 2000 bytes standard, 32 767 extended |
| `NUMBER(p,s)` | p 1 … 38, s −84 … 127 |
| `FLOAT(p)` | p 1 … 126 binary digits |
| `BINARY_FLOAT` / `BINARY_DOUBLE` | 4 / 8 bytes |
| `BLOB`, `CLOB`, `NCLOB` | (4 GB − 1) × block size |
| `JSON` | 32 MB |
| `DATE` | fixed 7 bytes |

| `INTEGER`, `INT`, `SMALLINT` | `NUMBER(38)` by the manual — 38 digits, not 64 bits. The server stores 10³⁸ too (the column is `NUMBER(*,0)`), but keeps only 38 significant digits and rounds the rest away, so the catalogue's 38-digit range stays |
| `NUMBER` undeclared | magnitude below 1.0e126 |
| `NUMBER(p,s)` | s may exceed p, and then the column holds fractions only |
| `FLOAT(p)` | p 1 … 126 **binary** digits |
| `BINARY_FLOAT` / `BINARY_DOUBLE` | ±3.40282e38 / ±1.79769313486231e308 |
| `DATE`, `TIMESTAMP` | 4712 BC … 9999 AD — with no year zero, ISO year −4711; `TIMESTAMP(p)` p 0 … 9 |
| `VECTOR(n, format)` | n ≤ 65 535 or `*`; format `INT8`, `FLOAT32`, `FLOAT64` or `BINARY` |
| `ROWID` | 18 base-64 characters |
| `UROWID` | base-64, up to 4000 bytes, optionally led by `*` |
| `INTERVAL` | the text between the quotes: `4-2`, `4 5:12:10.222` |

`NVARCHAR2` holds the same 32767 EXTENDED ceiling as `VARCHAR2` and `RAW`.

Length is counted in **bytes** by default. `VARCHAR2(50 CHAR)` switches that
declaration to characters, and the catalogue honours the `CHAR` keyword.

`TIMESTAMP(9)` asks for nanoseconds and a JS `Date` carries milliseconds, so a
timestamp written with more than three fractional digits is kept as text rather
than silently rounded on the way through.

## SQLite

Source: [Datatypes In SQLite](https://www.sqlite.org/datatype3.html).

Storage classes: `NULL`, `INTEGER`, `REAL`, `TEXT`, `BLOB`. Type affinities:
`TEXT`, `NUMERIC`, `INTEGER`, `REAL`, `BLOB`.

There are no per-type limits to collect. The reference says it plainly:
numeric arguments in parentheses "are ignored by SQLite — SQLite does not
impose any length restrictions", beyond the global `SQLITE_MAX_LENGTH`. Any
column except `INTEGER PRIMARY KEY` will accept a value of any storage class.

There is one real engine limit: `SQLITE_MAX_LENGTH`, 1 000 000 000 **bytes** by
default, which is what the catalogue holds for `text`, `blob`, `varchar` and
`char`. Our `varchar(n)` still counts characters, because that is what the same
declaration means on the other six products — two units in one place, chosen
deliberately.

So a `varchar(50)` declared on a parameter is checked by us and by nobody else.
That is worth having — it is the same check the same flow would get on
PostgreSQL — but it is not the database talking.

## How a value reaches the driver

A declared type is a check, and since 2026-11 also tells the adapter which
bind type to use (`bindParam` in `lib/params.js` wraps the checked value in a
`Bound`). It never becomes SQL text. What each adapter does with it — every row
here was a wrong value on a real server first:

| Product | Without the declared type | What is sent instead |
| --- | --- | --- |
| all | a Date in the process's local zone | the **UTC** wall clock; a column without a zone holds UTC |
| PostgreSQL, CockroachDB | json array as a `{…}` array literal; microseconds lost | `JSON.stringify`; timestamp text with all six digits; BC years as ` BC` |
| MySQL, MariaDB | object refused by JSON; `'101'` too long for `BIT(3)`; 23:59:59.999 into `DATE` rounding into year 10000 | JSON text; the bits as bytes; `DATE` as `YYYY-MM-DD`; session `time_zone = '+00:00'` |
| SQL Server | every Date as legacy `DATETIME` (1753+, 1/300 s); object refused | dates as ISO text the server converts into the column's type; json/vector as `nvarchar` |
| Oracle | **any object read as a bind definition** (`{val, dir, type}`); Dates local | objects as `DB_TYPE_JSON`; boolean, vector typed; session in UTC with ISO `NLS_*` formats |
| SQLite | — | unchanged; JSON and ISO text as before |

Reading back, DATE and TIMESTAMP (no zone) are parsed as UTC on PostgreSQL,
CockroachDB and Oracle as well, for that pool only.

## What JS cannot hold

A double carries fifteen reliable digits. Every product here has a type that
carries more: `bigint` is nineteen, Oracle's `NUMBER` thirty-eight,
PostgreSQL's `numeric` a thousand. `Number('9223372036854775807')` does not
fail — it returns 9223372036854776000, and the row lands with an id the flow
never sent.

So the exact types never go through a double:

- a **BigInt** stays a BigInt, narrowed to a number only when the number is the
  same value
- a **numeric string** stays a string, and every driver here binds one
- **range checks compare in BigInt**, which is what the double comparison could
  not do: `Number(2^63 - 1)` and `Number(2^63)` are the same double, so the old
  check waved through the one value it existed to catch
- **digit counting runs on the text**, including text written with an exponent

The approximate types — `real`, `double precision`, `float` — are doubles by
definition, so there is nothing there to preserve.
