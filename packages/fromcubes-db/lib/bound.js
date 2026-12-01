"use strict";

/**
 * A parameter value together with the column type it was declared and checked
 * as (`lib/params.js` → `bindParam`). Adapters read it to choose the driver's
 * bind type; everything else treats it as opaque. It never reaches SQL text:
 * compile() only places it in the values it hands to the driver.
 */
class Bound {
  /**
   * @param {unknown} value     already checked and converted by coerceParam
   * @param {string} type       canonical type name in lib/sql/types.js
   * @param {import('./sql/types').ColumnType} spec
   * @param {object} declared   parseTypeSpec() of what the user wrote
   */
  constructor(value, type, spec, declared) {
    this.value = value;
    this.type = type;
    this.spec = spec;
    this.declared = declared;
  }
}

/**
 * A placeholder the statement writes to rather than reads: an OUTPUT parameter
 * on SQL Server, an OUT bind on Oracle (`lib/output-params.js`). It carries no
 * value from the message, only the declared type — the driver needs that to
 * receive what the server sends back. Like Bound, it never reaches SQL text.
 */
class Out {
  /**
   * @param {string} type       canonical type name in lib/sql/types.js
   * @param {import('./sql/types').ColumnType} spec
   * @param {object} declared   parseTypeSpec() of what the user wrote
   */
  constructor(type, spec, declared) {
    this.type = type;
    this.spec = spec;
    this.declared = declared;
  }
}

/**
 * A placeholder that goes both ways: an INOUT parameter. The value comes from
 * the message like any input — already checked against the declared type by
 * bindParam — and the statement may overwrite it; what it holds afterwards is
 * read back as an Out of the same type. Being an Out, every rule for outputs
 * (supported products, named binding, no `:...` list) applies unchanged.
 */
class InOut extends Out {
  /** @param {Bound} bound   the checked input value with its declared type */
  constructor(bound) {
    super(bound.type, bound.spec, bound.declared);
    this.value = bound.value;
  }
}

/** The plain value behind a parameter, whether or not it was declared. */
function plain(value) {
  if (value instanceof InOut) return value.value;
  if (value instanceof Out) return null;
  return value instanceof Bound ? value.value : value;
}

module.exports = { Bound, Out, InOut, plain };
