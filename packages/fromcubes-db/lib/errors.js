"use strict";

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
    // `driverMessage` — the driver's own text, set by ManagedPool.query() on a
    // statement's error, whose `message` names parameters as the SQL does
    // (`:total`) rather than as the driver was handed them (`@p3`, `$2`).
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

/**
 * More queries are waiting for a free connection than the queue limit allows.
 * Failing here is the point: the alternative is holding every message in memory
 * until the process dies.
 */
class QueueOverflowError extends DbError {}

/** The server rejected the statement. */
class QueryError extends DbError {}

/**
 * The statement ran, but returned a different number of result sets than the
 * node names. Raised after the database answered, so `actual` is what the
 * server really produced.
 */
class ResultSetCountError extends QueryError {
  /**
   * @param {string} message
   * @param {{ dialect?: string, expected?: number, actual?: number }} [options]
   */
  constructor(message, options = {}) {
    super(message, options);
    this.expected = options.expected;
    this.actual = options.actual;
  }
}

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
  QueueOverflowError,
  TimeoutError,
  QueryError,
  ResultSetCountError,
  UniqueViolationError,
  ForeignKeyViolationError,
  NotNullViolationError,
  CheckViolationError,
};
