"use strict";

const { SqlSyntaxError } = require("../errors");
const { lexisFor } = require("./dialect");

const IDENT_START = /[A-Za-z_]/;
const IDENT_PART = /[A-Za-z0-9_$]/;

/**
 * @typedef {{ kind: 'text', text: string } | { kind: 'param', name: string, spread: boolean }} SqlToken
 * @typedef {{ dialect: string, tokens: SqlToken[], names: string[], spreadNames: Set<string>, code: string }} ParsedSql
 *
 * `code` is the SQL with comments, string literals, quoted identifiers and
 * placeholders blanked to spaces (same length), so a keyword test on it sees
 * only what the server reads as keywords — `-- DELETE` and 'ROLLBACK' do not count.
 */

/**
 * Splits SQL into literal text and named placeholders.
 *
 *   `:name`     binds one value.
 *   `:...name`  expands an array into a value list, for `IN (...)`. Spelled out
 *               explicitly so that binding a real array column (Postgres
 *               `text[]`) stays possible with plain `:name`.
 *
 * Placeholders inside string literals, quoted identifiers and comments are left
 * alone — there they are data or names, not parameters.
 *
 * @param {string} sql
 * @param {string} dialect
 * @returns {ParsedSql}
 */
function parseSql(sql, dialect) {
  if (typeof sql !== "string") {
    throw new SqlSyntaxError("SQL must be a string", { dialect });
  }

  const lex = lexisFor(dialect);
  /** @type {SqlToken[]} */
  const tokens = [];
  const names = [];
  const spreadNames = new Set();

  let text = "";
  let code = "";
  let i = 0;
  const blank = (from, to) => {
    code += " ".repeat(to - from);
  };

  const flush = () => {
    if (text !== "") {
      tokens.push({ kind: "text", text });
      text = "";
    }
  };

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    // --- comments -------------------------------------------------------
    if ((ch === "-" && next === "-") || (lex.hashLineComments && ch === "#")) {
      const end = sql.indexOf("\n", i);
      const stop = end === -1 ? sql.length : end;
      text += sql.slice(i, stop);
      blank(i, stop);
      i = stop;
      continue;
    }

    if (ch === "/" && next === "*") {
      const start = i;
      let depth = 0;
      while (i < sql.length) {
        // A second `/*` opens a level only where comments nest; elsewhere it
        // is text inside the comment, and the first `*/` closes it.
        if (sql[i] === "/" && sql[i + 1] === "*" && (depth === 0 || lex.nestedBlockComments)) {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
          if (depth === 0) break;
          if (!lex.nestedBlockComments) break;
        } else {
          i++;
        }
      }
      if (depth > 0) throw new SqlSyntaxError("Unterminated block comment in SQL", { dialect });
      text += sql.slice(start, i);
      blank(start, i);
      continue;
    }

    // --- string literals ------------------------------------------------
    // GoogleSQL: '''…''' and """…""" run to the same three quotes, and
    // "…" is a string like '…'. A backslash escapes the next character in
    // every form (raw strings included: r'\'' does not end at the second quote).
    if (lex.googleSqlStrings && (ch === "'" || ch === '"')) {
      const quote = sql.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      const start = i;
      i += quote.length;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql.startsWith(quote, i)) {
          i += quote.length;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) throw new SqlSyntaxError("Unterminated string literal in SQL", { dialect });
      text += sql.slice(start, i);
      continue;
    }

    if (ch === "'") {
      const start = i;
      i++;
      let closed = false;
      while (i < sql.length) {
        if (lex.backslashEscapes && sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2; // '' escape
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) throw new SqlSyntaxError("Unterminated string literal in SQL", { dialect });
      text += sql.slice(start, i);
      blank(start, i);
      continue;
    }

    if (lex.dollarQuotedStrings && ch === "$") {
      const tag = matchDollarTag(sql, i);
      if (tag !== null) {
        const close = sql.indexOf(tag, i + tag.length);
        if (close === -1) {
          throw new SqlSyntaxError(`Unterminated dollar-quoted string (${tag}) in SQL`, {
            dialect,
          });
        }
        const stop = close + tag.length;
        text += sql.slice(i, stop);
        blank(i, stop);
        i = stop;
        continue;
      }
    }

    // --- quoted identifiers ---------------------------------------------
    if (ch === '"' || (lex.backtickQuotedIdentifiers && ch === "`") || (lex.bracketQuotedIdentifiers && ch === "[")) {
      const end = consumeDelimited(sql, i, ch === "[" ? "]" : ch, dialect);
      text += sql.slice(i, end);
      blank(i, end);
      i = end;
      continue;
    }

    // --- placeholders ----------------------------------------------------
    if (ch === ":") {
      if (lex.doubleColonCast && next === ":") {
        text += "::";
        code += "::";
        i += 2;
        continue;
      }

      const spread = sql.startsWith("...", i + 1);
      const nameStart = i + 1 + (spread ? 3 : 0);
      const first = sql[nameStart];

      if (first !== undefined && IDENT_START.test(first)) {
        let end = nameStart + 1;
        while (end < sql.length && IDENT_PART.test(sql[end])) end++;
        const name = sql.slice(nameStart, end);

        flush();
        tokens.push({ kind: "param", name, spread });
        if (!names.includes(name)) names.push(name);
        if (spread) spreadNames.add(name);
        blank(i, end);
        i = end;
        continue;
      }

      // A lone ':' (Oracle positional `:1`, `a ? b : c`) stays literal text.
      text += ch;
      code += ch;
      i++;
      continue;
    }

    text += ch;
    code += ch;
    i++;
  }

  flush();

  return { dialect, tokens, names, spreadNames, code };
}

/**
 * Scans a `$tag$` opener and returns it, or null when `$` is just an identifier
 * character (`$1`, `my$col`).
 */
function matchDollarTag(sql, from) {
  let i = from + 1;
  while (i < sql.length && /[A-Za-z0-9_]/.test(sql[i])) i++;
  return sql[i] === "$" ? sql.slice(from, i + 1) : null;
}

/** Index just past the closing delimiter. A doubled close character escapes it. */
function consumeDelimited(sql, from, close, dialect) {
  let i = from + 1;
  while (i < sql.length) {
    if (sql[i] === close) {
      if (sql[i + 1] === close) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  throw new SqlSyntaxError("Unterminated quoted identifier in SQL", { dialect });
}

module.exports = { parseSql };
