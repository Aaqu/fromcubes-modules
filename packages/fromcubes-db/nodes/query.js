"use strict";

const { STATES } = require("../lib/pool");
const { bindParam } = require("../lib/params");
const { parseSetNames, setsConfigProblem, shapeResultSets } = require("../lib/result-sets");
const { isOutParam, isInOutParam, outParam, inOutParam, outputsConfigProblem } = require("../lib/output-params");
const { statementProblem } = require("../lib/capabilities");
const { ParameterError } = require("../lib/errors");
const { registerEditorApi, offerMessage, forgetNode, ASSET_BASE } = require("../lib/editor-api");

module.exports = function (RED) {
  // The SQL Editor (nodes/editor/): its files, Monaco, the preview and capture.
  registerEditorApi(RED);

  /**
   * Runs the SQL typed into the edit dialog. Values only ever arrive through
   * the parameter list and are bound by the driver, so no message content can
   * change the shape of the statement.
   */
  function FromcubesDbQueryNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    node.sql = config.sql || "";
    node.params = Array.isArray(config.params) ? config.params : [];
    node.output = config.output || "rows";
    node.target = config.target || "payload";
    node.timeoutMs = config.timeoutMs;
    // Only read for the "resultSets" shape: comma-separated names, or empty.
    node.setNames = typeof config.setNames === "string" ? config.setNames : "";
    const setNames = parseSetNames(node.setNames).names;

    const connection = RED.nodes.getNode(config.connection);
    if (!connection || typeof connection.acquire !== "function") {
      node.status({ fill: "red", shape: "ring", text: "no connection configured" });
      node.error("No database connection configured");
      return;
    }

    // Bad set names, a database that never returns several sets, an output
    // parameter it cannot return or one without a type, a statement the
    // database cannot honour (DELETE on QuestDB) are configuration —
    // said once at start, on the node, and again for every message (through
    // done(), so a Catch node sees it) instead of running a statement whose
    // result could not be delivered.
    const configProblem =
      (node.output === "resultSets" ? setsConfigProblem(connection.dialect, node.setNames) : null) ||
      outputsConfigProblem(connection.dialect, node.params, declaredType) ||
      statementProblem(connection.dialect, node.sql);
    if (configProblem) {
      node.status({ fill: "red", shape: "ring", text: configProblem.status });
      node.error(configProblem.message);
    }

    const pool = connection.acquire();
    let busy = 0;

    // A ring for the shared connection, a dot for what this node did. Several
    // query nodes share one pool, so the pool reaching READY paints every one
    // of them at once — and with a filled dot that reads as "I just ran a
    // query" on nodes that ran nothing. Node-RED's own convention separates the
    // two: hollow is idle, filled is activity.
    const showIdleStatus = (state, detail) => {
      if (busy > 0) return;
      // A configuration error outranks the connection's news: "connected"
      // painted over it would read as a working node.
      if (configProblem) return;
      if (state === STATES.READY) node.status({ fill: "green", shape: "ring", text: "connected" });
      else if (state === STATES.FAILED) {
        node.status({ fill: "red", shape: "ring", text: detail ? detail.message : "disconnected" });
      } else if (state === STATES.CLOSED) node.status({});
      else node.status({ fill: "grey", shape: "ring", text: state });
    };
    // Keeping the unsubscribe handle is what stops listeners from piling up on
    // the shared pool across redeploys.
    const unsubscribe = pool.onStatus(showIdleStatus);

    if (node.sql.trim() === "") {
      node.status({ fill: "red", shape: "ring", text: "no SQL configured" });
    }

    node.on("input", function (msg, send, done) {
      send =
        send ||
        function (...args) {
          node.send(...args);
        };
      const fail = done || ((err) => node.error(err, msg));

      // Before anything sets the result on it: the SQL Editor wants the input.
      offerMessage(node.id, msg, RED.util.cloneMessage);

      if (configProblem) {
        fail(new ParameterError(configProblem.message, { dialect: connection.dialect }));
        return;
      }

      busy++;
      node.status({ fill: "blue", shape: "dot", text: "querying" });

      resolveParams(node.params, msg)
        .then((values) =>
          pool.query(node.sql, values, {
            timeoutMs: toNumber(node.timeoutMs),
            resultSets: node.output === "resultSets",
          }),
        )
        .then((result) => {
          deliver(result, msg, send);
          node.status({
            fill: "green",
            shape: "dot",
            text: statusText(result),
          });
          if (done) done();
        })
        .catch((err) => {
          node.status({ fill: "red", shape: "ring", text: err.message });
          fail(err);
        })
        .finally(() => {
          busy = Math.max(0, busy - 1);
        });
    });

    node.on("close", function (removed, done) {
      const finish = typeof done === "function" ? done : removed;
      unsubscribe();
      forgetNode(node.id);
      node.status({});
      // Releasing only drops the pool's reference count — the connection node owns the pool and closes it.
      pool
        .release()
        .catch((err) => node.error(`Error releasing connection: ${err.message}`))
        .then(() => finish());
    });

    function deliver(result, msg, send) {
      if (node.output === "resultSets") {
        // Throws ResultSetCountError when names are given and the count is
        // off — before anything is set on the message or sent.
        const value = shapeResultSets(result.sets, setNames, connection.dialect);
        if (result.output) msg.output = result.output;
        RED.util.setMessageProperty(msg, node.target, value, true);
        msg.rowCounts = result.rowCounts;
        msg.rowCount = result.rowCount;
        send(msg);
        return;
      }

      // Output parameters ride along with every shape, under their own names.
      if (result.output) msg.output = result.output;
      // The result's columns, also when no row matched — a table's header.
      // Only for a statement that returns rows; a count has no columns.
      if (node.output !== "count" && Array.isArray(result.columns) && result.columns.length > 0) {
        msg.columns = result.columns;
      }

      if (node.output === "msgPerRow") {
        // One message per row, each a clone, so downstream mutation of one row
        // cannot corrupt the others.
        for (const row of result.rows) {
          const out = RED.util.cloneMessage(msg);
          RED.util.setMessageProperty(out, node.target, row, true);
          out.rowCount = result.rowCount;
          if (result.insertId !== undefined) out.insertId = result.insertId;
          send(out);
        }
        return;
      }

      let value;
      if (node.output === "single") value = result.rows.length > 0 ? result.rows[0] : null;
      else if (node.output === "count") value = result.rowCount;
      else value = result.rows;

      RED.util.setMessageProperty(msg, node.target, value, true);
      msg.rowCount = result.rowCount;
      // MySQL and SQLite report the generated key in the same result as the
      // INSERT, so it is the row this statement created. Reading it with a
      // second query node would not be — that may take another pooled
      // connection and hand back someone else's id.
      if (result.insertId !== undefined) msg.insertId = result.insertId;
      send(msg);
    }

    /**
     * Turns the parameter rows from the dialog into a plain value bag. Each row
     * is a standard typedInput, so msg./flow./global./env./JSONata all work.
     */
    function resolveParams(params, msg) {
      return Promise.all(
        params.map(
          (param) =>
            new Promise((resolve, reject) => {
              const name = String(param.name || "").trim();
              if (name === "") {
                reject(new Error("A parameter is missing its name"));
                return;
              }
              // Written by the statement, so nothing is read from the message.
              if (isOutParam(param)) {
                try {
                  resolve([name, outParam(name, declaredType(param), connection.dialect)]);
                } catch (err) {
                  reject(err);
                }
                return;
              }
              RED.util.evaluateNodeProperty(param.value, param.type || "str", node, msg, (err, value) => {
                if (err) {
                  reject(new Error(`Parameter :${name} — ${err.message}`));
                  return;
                }
                // param.as is the declared SQL-side type, if the user set one.
                // The product comes from the connection, so `varchar(50)`
                // means 50 characters on PostgreSQL and 50 bytes on SQL
                // Server, as each of them defines it.
                // An INOUT row is that same input, also read back into
                // msg.output — checked by the same bindParam inside.
                const bind = isInOutParam(param) ? inOutParam : bindParam;
                try {
                  resolve([name, bind(name, value, declaredType(param), connection.dialect)]);
                } catch (coerceErr) {
                  reject(coerceErr);
                }
              });
            }),
        ),
      ).then((entries) => Object.fromEntries(entries));
    }
  }

  /**
   * The dialog keeps the type name and its arguments in two fields, so that the
   * picker can stay a picker. `varchar` + `50` is the type `varchar(50)`.
   */
  function declaredType(param) {
    const as = param.as;
    if (!as || as === "auto") return as;
    const args = param.asArgs === undefined ? "" : String(param.asArgs).trim();
    return args === "" ? as : `${as}(${args})`;
  }

  function statusText(result) {
    // null: the database does not say how many rows a statement changed
    // (ClickHouse UPDATE/DELETE) — "done", not a made-up number.
    if (result.rowCount === null || result.rowCount === undefined) return "done";
    const rows = `${result.rowCount} row${result.rowCount === 1 ? "" : "s"}`;
    if (!Array.isArray(result.rowCounts)) return rows;
    const n = result.rowCounts.length;
    return `${n} set${n === 1 ? "" : "s"}, ${rows}`;
  }

  function toNumber(value) {
    if (value === undefined || value === null || value === "") return undefined;
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }

  RED.nodes.registerType("fromcubes-db-query", FromcubesDbQueryNode, {
    settings: {
      // Where the editor loads the SQL Editor and Monaco from (versioned path).
      fromcubesDbQueryAssetBase: { value: ASSET_BASE, exportable: true },
    },
  });
};
