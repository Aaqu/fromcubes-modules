"use strict";

const { ParameterError } = require("./errors");
const { Out } = require("./bound");
const { findNative } = require("./params");
const { byDatabase, isProduct, PRODUCTS } = require("./sql/dialect");

/**
 * Output parameters: a value the statement hands back through a placeholder
 * instead of a row — SQL Server's `OUTPUT` and a procedure's RETURN code, an
 * Oracle `OUT` bind. A parameter row whose source is "out" reads nothing from
 * the message; after the statement ran, its value is in `msg.output.<name>`.
 *
 * The statement says where the value goes, as any other SQL does — the node
 * adds nothing to it:
 *
 *   mssql   EXEC :rc = dbo.load @id = :id, @total = :total OUTPUT
 *   oracle  BEGIN load(:id, :total); END;     BEGIN :rc := next_id(); END;
 *
 * Measured on real servers: SQL Server leaves an argument without the OUTPUT
 * keyword NULL, silently — the SQL Editor points that out.
 *
 * Supported per product, like result sets. Elsewhere the value already comes
 * back another way, or not at all:
 */
const SUPPORT = {
  mssql: { supported: true },
  oracle: { supported: true },
  postgres: {
    supported: false,
    reason:
      "PostgreSQL returns a procedure's INOUT parameters as the row of CALL, and a function's OUT parameters as its columns — read them as rows",
  },
  mysql: {
    supported: false,
    reason:
      "MySQL puts OUT parameters into session variables, which the next pooled statement may not see — SELECT the values inside the procedure instead",
  },
  tidb: { supported: false, reason: "TiDB has no stored procedures, so nothing returns output parameters" },
  sqlite: { supported: false, reason: "SQLite has no stored procedures, so nothing returns output parameters" },
  firebird: {
    supported: false,
    reason: "Firebird returns a procedure's output parameters as a row — EXECUTE PROCEDURE reads as rows",
  },
  clickhouse: { supported: false, reason: "ClickHouse has no stored procedures, so nothing returns output parameters" },
  duckdb: {
    supported: false,
    reason: "DuckDB has no stored procedures (a macro is an expression), so nothing returns output parameters",
  },
  spanner: { supported: false, reason: "Spanner has no stored procedures, so nothing returns output parameters" },
};

/** The source a parameter row uses to say "the statement writes this one". */
const OUT_SOURCE = "out";

/** Whether output parameters work for this product, and if not why. */
function outputSupport(product) {
  if (!isProduct(product)) return { supported: false, reason: `Unknown database: ${product}` };
  const entry = byDatabase(SUPPORT, product);
  return entry || { supported: false, reason: `${PRODUCTS[product].label} does not return output parameters` };
}

function isOutParam(param) {
  return Boolean(param) && param.type === OUT_SOURCE;
}

/**
 * The placeholder value for one OUT row. The type is required: the driver
 * must know what to receive, and guessing it is how a decimal comes back
 * rounded or a timestamp as text in some locale's format.
 *
 * @param {string} name
 * @param {string|undefined} type   declared type, e.g. `decimal(10,2)`
 * @param {string} product
 */
function outParam(name, type, product) {
  if (!type || type === "auto") {
    throw new ParameterError(`Parameter :${name} is an output and needs a declared type`, { dialect: product });
  }
  const native = findNative(type, product);
  if (!native) {
    throw new ParameterError(`Parameter :${name} — ${PRODUCTS[product].label} has no type "${type}"`, {
      dialect: product,
    });
  }
  return new Out(native.type.name, native.type.spec, native.declared);
}

/**
 * What is wrong with this node's output parameters before anything runs: a
 * product without them, or an output row without a usable type. Null when
 * there is no output row at all, or nothing is wrong.
 *
 * @param {string} product
 * @param {{ name?: string, type?: string, as?: string }[]} params
 * @param {(param: object) => string|undefined} declaredType
 * @returns {{ message: string, status: string } | null}
 */
function outputsConfigProblem(product, params, declaredType) {
  const outs = (params || []).filter(isOutParam);
  if (outs.length === 0) return null;
  const support = outputSupport(product);
  if (!support.supported) {
    const label = isProduct(product) ? PRODUCTS[product].label : product;
    return {
      message: `Output parameters are not supported: ${support.reason}`,
      status: `output parameters not supported on ${label}`,
    };
  }
  for (const param of outs) {
    const name = String(param.name || "").trim();
    try {
      outParam(name, declaredType(param), product);
    } catch (err) {
      return { message: err.message, status: `:${name} needs a type` };
    }
  }
  return null;
}

/** Refuses a statement with output placeholders on a product without them. */
function assertOutputsSupported(product) {
  const support = outputSupport(product);
  if (!support.supported) {
    throw new ParameterError(`Output parameters are not supported: ${support.reason}`, { dialect: product });
  }
}

/** The driver's output, keyed by bind name, turned back into the names the user wrote. */
function byParamName(outputs, values) {
  const result = {};
  for (const [name, key] of Object.entries(outputs)) {
    const value = values ? values[key] : undefined;
    result[name] = value === undefined ? null : value;
  }
  return result;
}

module.exports = {
  OUT_SOURCE,
  outputSupport,
  isOutParam,
  outParam,
  outputsConfigProblem,
  assertOutputsSupported,
  byParamName,
};
