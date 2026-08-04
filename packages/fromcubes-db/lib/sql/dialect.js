'use strict';

const DIALECTS = ['postgres', 'mssql', 'oracle', 'mysql', 'sqlite'];

function isDialect(value) {
  return typeof value === 'string' && DIALECTS.includes(value);
}

/**
 * Lexical rules that decide where a placeholder is *not* a placeholder. Getting
 * these wrong is how `created::text` (Postgres cast) or `[a:b]` (MSSQL
 * identifier) turn into bogus bind variables.
 *
 * @typedef {Object} DialectLexis
 * @property {boolean} bracketQuotedIdentifiers  `[ident]`
 * @property {boolean} backtickQuotedIdentifiers `` `ident` ``
 * @property {boolean} dollarQuotedStrings       `$tag$ ... $tag$`
 * @property {boolean} backslashEscapes          `\'` inside string literals
 * @property {boolean} hashLineComments          `#` starts a comment
 * @property {boolean} nestedBlockComments       block comments nest
 * @property {boolean} doubleColonCast           `::` is a cast, never a placeholder
 * @property {[string, string]} identifierQuote
 */

/** @type {Record<string, DialectLexis>} */
const LEXIS = {
  postgres: {
    bracketQuotedIdentifiers: false,
    backtickQuotedIdentifiers: false,
    dollarQuotedStrings: true,
    backslashEscapes: false,
    hashLineComments: false,
    nestedBlockComments: true,
    doubleColonCast: true,
    identifierQuote: ['"', '"'],
  },
  mssql: {
    bracketQuotedIdentifiers: true,
    backtickQuotedIdentifiers: false,
    dollarQuotedStrings: false,
    backslashEscapes: false,
    hashLineComments: false,
    nestedBlockComments: true,
    doubleColonCast: false,
    identifierQuote: ['[', ']'],
  },
  oracle: {
    bracketQuotedIdentifiers: false,
    backtickQuotedIdentifiers: false,
    dollarQuotedStrings: false,
    backslashEscapes: false,
    hashLineComments: false,
    nestedBlockComments: false,
    doubleColonCast: false,
    identifierQuote: ['"', '"'],
  },
  mysql: {
    bracketQuotedIdentifiers: false,
    backtickQuotedIdentifiers: true,
    dollarQuotedStrings: false,
    backslashEscapes: true,
    hashLineComments: true,
    nestedBlockComments: false,
    doubleColonCast: false,
    identifierQuote: ['`', '`'],
  },
  sqlite: {
    // SQLite accepts [brackets] and `backticks` as identifier quotes for
    // compatibility with SQL Server and MySQL.
    bracketQuotedIdentifiers: true,
    backtickQuotedIdentifiers: true,
    dollarQuotedStrings: false,
    backslashEscapes: false,
    hashLineComments: false,
    nestedBlockComments: false,
    doubleColonCast: false,
    identifierQuote: ['"', '"'],
  },
};

function lexisFor(dialect) {
  const lexis = LEXIS[dialect];
  if (!lexis) throw new Error(`Unknown dialect: ${dialect}`);
  return lexis;
}

module.exports = { DIALECTS, isDialect, lexisFor };
