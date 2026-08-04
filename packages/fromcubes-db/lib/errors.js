'use strict';

/**
 * One error hierarchy for every driver, so a flow can react to "duplicate key"
 * the same way whether it talks to Postgres or Oracle.
 */

class DbError extends Error {
  /**
   * @param {string} message
   * @param {{ dialect?: string, driverCode?: string|number, cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.dialect = options.dialect;
    /** Native driver code, verbatim (SQLSTATE, ORA-number, mssql number...). */
    this.driverCode = options.driverCode;
    if (Error.captureStackTrace) Error.captureStackTrace(this, new.target);
  }
}

/** SQL text could not be parsed (unterminated string, unterminated comment, ...). */
class SqlSyntaxError extends DbError {}

/** A placeholder has no value, a value has the wrong shape, or config is invalid. */
class ParameterError extends DbError {}

/** Could not reach the server, credentials rejected, pool unavailable. */
class ConnectionError extends DbError {}

/** The pool is shutting down or was closed by a redeploy. */
class PoolClosedError extends ConnectionError {}

/** Ran out of time acquiring a connection or waiting for a statement. */
class TimeoutError extends DbError {}

/** The server rejected the statement. */
class QueryError extends DbError {}

class UniqueViolationError extends QueryError {}
class ForeignKeyViolationError extends QueryError {}
class NotNullViolationError extends QueryError {}
class CheckViolationError extends QueryError {}

module.exports = {
  DbError,
  SqlSyntaxError,
  ParameterError,
  ConnectionError,
  PoolClosedError,
  TimeoutError,
  QueryError,
  UniqueViolationError,
  ForeignKeyViolationError,
  NotNullViolationError,
  CheckViolationError,
};
