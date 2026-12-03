"use strict";

const { ManagedPool } = require("../lib/pool");
const { isProduct, engineFor, lexisFor, PRODUCTS, PRODUCT_IDS } = require("../lib/sql/dialect");
const { resultSetSupport } = require("../lib/result-sets");
const { outputSupport } = require("../lib/output-params");
const { capabilitiesOf } = require("../lib/capabilities");
const { typesFor } = require("../lib/sql/types");
const { driverConfigFor } = require("../lib/settings");
const { listDatabases } = require("../lib/sqlite-files");

module.exports = function (RED) {
  // The edit dialog builds its database picker from this rather than carrying
  // its own list, so lib/sql/dialect.js stays the only place a product is
  // declared. Read-only, and it exposes nothing a palette user cannot see
  // anyway, but it still sits behind the editor's read permission.
  RED.httpAdmin.get("/fromcubes-db/products", RED.auth.needsPermission("nodes.read"), function (req, res) {
    res.json(
      PRODUCT_IDS.map((id) => ({
        id,
        label: PRODUCTS[id].label,
        engine: PRODUCTS[id].engine,
        defaultPort: PRODUCTS[id].defaultPort,
        // The query dialog offers the "result sets" shape only where it works.
        resultSets: resultSetSupport(id).supported,
        outputs: outputSupport(id).supported,
        outputsReason: outputSupport(id).reason,
        // The SQL Editor converts pasted placeholders with the same lexis the
        // parser uses, so lib/sql/dialect.js stays the only copy of it.
        lexis: lexisFor(id),
        // Every capability with its reason, for the dialogs' hints.
        capabilities: capabilitiesOf(id),
      })),
    );
  });

  // The query node's parameter type picker is built from this, for the same
  // reason: lib/sql/types.js stays the only place a column type is declared.
  // Limits are left out — the browser needs the name and what the brackets
  // hold, and the checking happens on this side anyway.
  RED.httpAdmin.get("/fromcubes-db/types/:product", RED.auth.needsPermission("nodes.read"), function (req, res) {
    if (!isProduct(req.params.product)) {
      res.status(404).json({ error: `Unknown database: ${req.params.product}` });
      return;
    }
    const types = typesFor(req.params.product);
    res.json(
      Object.keys(types)
        .sort()
        .map((name) => ({
          name,
          category: types[name].category,
          args: types[name].args,
          allowsMax: types[name].allowsMax === true,
          // A vector's storage format, the second argument: vector(3, float32).
          formats: types[name].formats || [],
          // The first server version that has it: the picker says so, since
          // it lists the newest catalogue whatever the server runs.
          since: types[name].sinceName || types[name].since || null,
        })),
    );
  });

  // The SQLite and DuckDB databases already in <userDir>/fromcubes-db, for
  // the dialog's picker. Names and sizes only — never a file's contents, never
  // a path outside that folder.
  for (const [kind, label] of [
    ["sqlite", "SQLite"],
    ["duckdb", "DuckDB"],
  ]) {
    RED.httpAdmin.get(`/fromcubes-db/${kind}/databases`, RED.auth.needsPermission("nodes.read"), function (req, res) {
      try {
        res.json(listDatabases(RED.settings.userDir, kind));
      } catch (err) {
        RED.log.warn(`fromcubes-db: cannot list ${label} databases: ${err.message}`);
        res.status(500).json({ error: `Cannot list ${label} databases` });
      }
    });
  }

  /**
   * Holds one connection pool shared by every query node that points at it.
   * The pool itself connects lazily, so an unused connection costs nothing.
   */
  function FromcubesDbConnectionNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    node.dialect = config.dialect;
    node.label = config.name || `${config.dialect}://${config.host}/${config.database}`;

    if (!isProduct(config.dialect)) {
      node.error(`Unsupported database: ${config.dialect}`);
      return;
    }

    let advanced = {};
    if (config.options && String(config.options).trim() !== "") {
      try {
        advanced = JSON.parse(config.options);
      } catch (err) {
        node.error(`Advanced options must be valid JSON: ${err.message}`);
        return;
      }
    }

    // The dialect-specific dialog fields become driver configuration here;
    // Advanced JSON is merged on top for anything no field covers.
    let driverConfig;
    try {
      driverConfig = driverConfigFor(config.dialect, config, advanced, { userDir: RED.settings.userDir });
    } catch (err) {
      node.error(err.message);
      return;
    }

    const credentials = node.credentials || {};

    /**
     * User and password normally come from the encrypted credentials, which is
     * where a secret belongs and why it never appears in an exported flow. A
     * flow built into an image has nothing to type in, though — the device's
     * password does not exist until it is provisioned — so either field can
     * instead name an environment variable.
     *
     * Read through evaluateNodeProperty rather than process.env, so a variable
     * set on the group or the flow counts exactly as it does everywhere else in
     * Node-RED. An unset variable stops the node here rather than building a
     * pool that would fail on the first query, far away from the cause; an
     * unset one reads back as '', which is why empty counts as missing.
     */
    function resolveSecret(label, source, envName, fallback) {
      if (source !== "env") return fallback;
      const name = String(envName || "").trim();
      if (name === "") {
        throw new Error(`${label} is set to read an environment variable, but none is named`);
      }
      const value = RED.util.evaluateNodeProperty(name, "env", node);
      if (value === undefined || value === null || value === "") {
        throw new Error(`${label}: environment variable ${name} is not set`);
      }
      return value;
    }

    let user;
    let password;
    try {
      user = resolveSecret("User", config.userSource, config.userEnv, credentials.user);
      password = resolveSecret("Password", config.passwordSource, config.passwordEnv, credentials.password);
    } catch (err) {
      node.status({ fill: "red", shape: "ring", text: err.message });
      node.error(err.message);
      return;
    }

    node.pool = new ManagedPool({
      // One pool per connection node at a time: a redeployed node's pool waits
      // for its predecessor to close before it connects.
      key: node.id,
      dialect: config.dialect,
      host: config.host,
      port: config.port === "" || config.port === undefined ? undefined : Number(config.port),
      database: config.database,
      user,
      password,
      poolMin: config.poolMin,
      poolMax: config.poolMax,
      idleTimeoutMs: config.idleTimeoutMs,
      connectTimeoutMs: config.connectTimeoutMs,
      queryTimeoutMs: config.queryTimeoutMs,
      queueMax: config.queueMax,
      undefinedAsNull: config.undefinedAsNull === true,
      ...driverConfig,
      // The service-account key (JSON) lives in the encrypted credentials
      // only; it is handed to Spanner's client and never logged.
      ...(engineFor(config.dialect) === "spanner" ? { serviceAccount: credentials.serviceAccount } : {}),
    });

    /** Query nodes call this; the pool itself lives exactly as long as this connection node. */
    node.acquire = function acquire() {
      node.pool.retain();
      return node.pool;
    };

    node.on("close", function (removed, done) {
      const finish = typeof done === "function" ? done : removed;
      // close() always resolves, so done() is never skipped and Node-RED does
      // not have to fall back on its 15 s timeout.
      node.pool
        .close()
        .catch((err) => node.error(`Error closing connection: ${err.message}`))
        .then(() => finish());
    });
  }

  RED.nodes.registerType("fromcubes-db-connection", FromcubesDbConnectionNode, {
    credentials: {
      user: { type: "text" },
      password: { type: "password" },
      serviceAccount: { type: "password" },
    },
  });
};
