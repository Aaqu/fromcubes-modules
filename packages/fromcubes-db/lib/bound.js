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

/** The plain value behind a parameter, whether or not it was declared. */
function plain(value) {
  return value instanceof Bound ? value.value : value;
}

module.exports = { Bound, plain };
