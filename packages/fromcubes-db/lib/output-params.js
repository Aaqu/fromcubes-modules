"use strict";

const { ParameterError } = require("./errors");
const { Out, InOut, Bound } = require("./bound");
const { bindParam, findNative } = require("./params");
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
 * An INOUT parameter is an input row with `inout: true` — "also return as
 * output". It reads its value from any input source, as every input does, and
 * after the statement ran what the placeholder holds is in `msg.output.<name>`
 * too. It is a flag beside the source rather than a source of its own because
 * the two are independent: the source says where the value comes from, the
 * flag says the statement may hand it back. A saved flow without the field
 * reads as it always did, a plain input.
 *
 *   mssql   EXEC dbo.bump @counter = :counter OUTPUT
 *   oracle  BEGIN bump(:counter); END;
 *
 * Measured on real servers: SQL Server leaves an argument without the OUTPUT
 * keyword NULL, silently — the SQL Editor points that out. (An INOUT argument
 * without it is not written back either: the value read back is the one sent.)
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
      "PostgreSQL returns a procedure's INOUT and OUT parameters as the row of CALL, and a function's OUT parameters as its columns — bind the value as a plain input and read the row",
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

/** An input row that also returns its value: INOUT. The flag means nothing on an "out" row. */
function isInOutParam(param) {
  return Boolean(param) && param.inout === true && param.type !== OUT_SOURCE;
}

/** A row whose value the statement hands back, whichever way it got in. */
function returnsOutput(param) {
  return isOutParam(param) || isInOutParam(param);
}

/** The declared type of an output, resolved — or a ParameterError saying why not. */
function outputType(name, type, product, what) {
  if (!type || type === "auto") {
    throw new ParameterError(`Parameter :${name} is ${what} and needs a declared type`, { dialect: product });
  }
  const native = findNative(type, product, name);
  if (!native) {
    throw new ParameterError(`Parameter :${name} — ${PRODUCTS[product].label} has no type "${type}"`, {
      dialect: product,
    });
  }
  return native;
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
  const native = outputType(name, type, product, "an output");
  return new Out(native.type.name, native.type.spec, native.declared);
}

/**
 * The placeholder value for one INOUT row: the message's value, checked
 * against the declared type exactly as an input is (bindParam), carried in an
 * InOut so the driver also reads it back. The type is required for the same
 * reason as an output's, and it governs both directions.
 *
 * undefined stays undefined, so a value missing from the message is refused
 * as "Missing value" like any input's; NULL goes in as NULL.
 *
 * @param {string} name
 * @param {unknown} value             resolved from the row's source
 * @param {string|undefined} type     declared type
 * @param {string} product
 */
function inOutParam(name, value, type, product) {
  outputType(name, type, product, "returned as output");
  const bound = bindParam(name, value, type, product);
  if (bound === undefined) return undefined;
  if (Array.isArray(bound)) {
    throw new ParameterError(`Parameter :${name} is returned as output, which a list cannot be`, {
      dialect: product,
    });
  }
  // bindParam wraps every value of a native type; the check above made sure it is one.
  if (!(bound instanceof Bound)) {
    throw new ParameterError(`Parameter :${name} is returned as output and needs a declared type`, {
      dialect: product,
    });
  }
  return new InOut(bound);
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
  const outs = (params || []).filter(returnsOutput);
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
      outputType(name, declaredType(param), product, isOutParam(param) ? "an output" : "returned as output");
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
  isInOutParam,
  returnsOutput,
  outParam,
  inOutParam,
  outputsConfigProblem,
  assertOutputsSupported,
  byParamName,
};
