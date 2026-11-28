# Security model

## What this package guarantees

**The SQL text sent to the driver depends only on the SQL typed into the node.** Values from
`msg`, `flow`, `global` or the environment are bound as parameters. They never become part of the
statement, whatever they contain.

The compiler enforces this by construction: it walks a parsed statement and emits either literal
text from the SQL, or a placeholder. There is no code path that turns a value into SQL text. The
unit suite asserts it for a list of hostile payloads across all four dialects — the emitted text
is compared byte for byte against a benign baseline.

## What it deliberately does not offer

**There is no "take the SQL from `msg`" option.** That switch is the usual way injection gets into
a Node-RED flow: a function node builds a string, a database node runs it, and one unescaped
value from an HTTP request is enough. Since the statement can only come from the dialog, the
attack has nowhere to enter.

Consequence: statements whose *shape* varies (a column name chosen at runtime, an optional
`ORDER BY`) cannot be built by this node. Model them as separate query nodes selected by a switch
node, or with SQL that handles both cases:

```sql
SELECT * FROM users
WHERE (:name IS NULL OR name = :name)
ORDER BY id
```

Identifiers — table and column names — are never parameterisable in SQL, in any database. If you
ever need a dynamic one, pick it from a fixed allow-list in a function node and route to the
matching query node. Never interpolate it.

## Credentials

User and password live in Node-RED's credential store, encrypted at rest in
`~/.node-red/<flows>_cred.json`, never in the flow file. Passwords are not sent to the editor.
They are never copied into `msg` and never logged.

Exported flows contain the connection host, port and database, but no credentials.

## Transport

Each dialect has its own fields in the connection dialog:

- **SQL Server**: encryption is on by default. A self-signed certificate — what a local or
  container instance uses — has to be accepted explicitly with **Trust the server certificate**.
- **PostgreSQL**: the **SSL** select. `require` encrypts but does not check the certificate,
  which stops passive sniffing but not an active man in the middle; `verify-ca` and
  `verify-full` check it, against the CA you paste in if given. `verify-full` also checks the
  hostname and is the only setting that resists an attacker who can redirect your traffic.
- **MySQL**: **Use SSL**, with certificate verification on unless you turn it off.
- **Oracle**: Thin mode supports TLS through the connect descriptor.

`multipleStatements` is off on MySQL and never enabled. One statement per query node means a
value cannot escalate into a second command even if the driver were tricked.

## Reporting a vulnerability

Open a GitHub issue for anything already public. For an unreported flaw in the parameter binding
path, contact the maintainer privately first.

## Threat model boundaries

This package protects the statement. It does not, and cannot:

- decide whether the *user of your flow* is allowed to see a row — that is your query's `WHERE`
  clause and your database's permissions;
- stop a flow from sending secrets downstream once a query has returned them;
- protect against a compromised Node-RED instance, which can read credentials from its own
  credential store by design.

Give the connection a database account with the narrowest rights that the flow needs. A flow that
only reads should not connect as an account that can `DROP`.
