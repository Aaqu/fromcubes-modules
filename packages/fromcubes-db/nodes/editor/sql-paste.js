/**
 * SQL Editor — pasted placeholders. SQL copied from elsewhere carries the
 * placeholder style of the tool it came from: `@name` (SQL Server), `$1`
 * (PostgreSQL), `?` (MySQL, JDBC, ODBC), `:1` (Oracle). This turns the ones in
 * a pasted range into our `:name` and says which parameter rows they need.
 *
 * Pure, no DOM, no Monaco: it returns edits by offset and the caller applies
 * them. UMD: require() in tests, window.__fcdbSqlPaste in the browser.
 *
 * Lexing follows `lib/sql/parse.js` with the same lexis object the server
 * uses — the editor receives it from GET fromcubes-db/products (`lexis`), so
 * `lib/sql/dialect.js` stays the only table. Text inside strings, quoted
 * identifiers, comments and dollar-quoted bodies is never touched, nor is
 * anything that is not a placeholder where it stands:
 *
 *   postgres   $1, $2                ? is a jsonb operator, @ an operator
 *   mssql      @name, ?              not @@ROWCOUNT, not a DECLAREd @x, not a
 *                                    CREATE PROCEDURE's own @params, not the
 *                                    @param in `EXEC p @param = …`; $1 is money
 *   mysql      ?                     @x is a user variable, ?? an identifier
 *   sqlite     ?, ?NNN, @name, $name
 *   oracle     :1, :2, ?             @ is a database link
 *   firebird   ?
 *   clickhouse nothing                ? is the ternary operator
 *
 * Positional placeholders get names: the k-th one reuses the node's k-th
 * parameter row when that row's name is not used elsewhere in the statement,
 * else `pk` (`pk_2`… when even that is taken). Numbered ones ($1 twice) share
 * one name, as they share one value.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.__fcdbSqlPaste = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /** Which foreign styles each engine converts. */
  const STYLES = {
    postgres: { dollarNum: true },
    mssql: { at: true, qmark: true },
    mysql: { qmark: true },
    sqlite: { at: true, qmark: true, qnum: true, dollarName: true, dollarNum: true },
    oracle: { colonNum: true, qmark: true },
    firebird: { qmark: true },
    clickhouse: {},
  };

  /** Our placeholder name, as lib/sql/parse.js reads it. */
  const NAME = /^[A-Za-z_][A-Za-z0-9_$]*$/;
  const IDENT_PART = /[A-Za-z0-9_$]/;
  const WORD_START = /[A-Za-z_\u0080-￿]/;
  const DIGIT = /[0-9]/;

  /** Words that start a new T-SQL statement: a DECLARE or EXEC list ends there. */
  const TSQL_STATEMENT = {};
  (
    "SELECT INSERT UPDATE DELETE MERGE SET IF ELSE WHILE BEGIN EXEC EXECUTE RETURN DECLARE WITH PRINT " +
    "RAISERROR THROW OPEN FETCH CLOSE DEALLOCATE TRUNCATE CREATE ALTER DROP GOTO WAITFOR USE BREAK " +
    "CONTINUE COMMIT ROLLBACK SAVE GRANT REVOKE DENY GO"
  )
    .split(" ")
    .forEach(function (w) {
      TSQL_STATEMENT[w] = true;
    });

  /**
   * Tokens of the whole text. Unterminated strings, comments and quoted
   * identifiers run to the end — a paste is often a fragment.
   *
   * Kinds: ws, comment, string, ident (quoted), word, num, param (:name),
   * at (@name), sysvar (@@name), dollar ($name / $1), qmark (? / ?NNN),
   * colonNum (:1), punct.
   */
  function lex(sql, lexis, engine) {
    const lx = lexis || {};
    const out = [];
    const tsql = engine === "mssql";
    let i = 0;
    const n = sql.length;

    function push(kind, start, end, extra) {
      const t = { kind: kind, start: start, end: end, text: sql.slice(start, end) };
      if (extra) Object.keys(extra).forEach((k) => (t[k] = extra[k]));
      out.push(t);
      i = end;
    }
    function isWordChar(c) {
      return c !== undefined && (IDENT_PART.test(c) || c >= "\u0080" || (tsql && (c === "@" || c === "#")));
    }
    function wordEnd(from) {
      let j = from;
      while (j < n && isWordChar(sql[j])) j++;
      return j;
    }

    while (i < n) {
      const ch = sql[i];
      const next = sql[i + 1];
      const start = i;

      if (/\s/.test(ch)) {
        let j = i + 1;
        while (j < n && /\s/.test(sql[j])) j++;
        push("ws", start, j);
        continue;
      }

      if ((ch === "-" && next === "-") || (lx.hashLineComments && ch === "#")) {
        const nl = sql.indexOf("\n", i);
        push("comment", start, nl === -1 ? n : nl);
        continue;
      }

      if (ch === "/" && next === "*") {
        let j = i;
        let depth = 0;
        while (j < n) {
          if (sql[j] === "/" && sql[j + 1] === "*" && (depth === 0 || lx.nestedBlockComments)) {
            depth++;
            j += 2;
          } else if (sql[j] === "*" && sql[j + 1] === "/") {
            depth--;
            j += 2;
            if (depth === 0 || !lx.nestedBlockComments) break;
          } else j++;
        }
        push("comment", start, Math.min(j, n));
        continue;
      }

      if (ch === "'") {
        let j = i + 1;
        while (j < n) {
          if (lx.backslashEscapes && sql[j] === "\\") {
            j += 2;
            continue;
          }
          if (sql[j] === "'") {
            if (sql[j + 1] === "'") {
              j += 2;
              continue;
            }
            j++;
            break;
          }
          j++;
        }
        push("string", start, Math.min(j, n));
        continue;
      }

      if (ch === "$") {
        // A positional $1 first: parse.js would only read `$1$` as a tag.
        if (DIGIT.test(next || "")) {
          let j = i + 1;
          while (j < n && DIGIT.test(sql[j])) j++;
          if (!(lx.dollarQuotedStrings && sql[j] === "$")) {
            push("dollar", start, j, { name: sql.slice(i + 1, j), numbered: true });
            continue;
          }
        }
        if (lx.dollarQuotedStrings) {
          let j = i + 1;
          while (j < n && /[A-Za-z0-9_]/.test(sql[j])) j++;
          if (sql[j] === "$") {
            const tag = sql.slice(i, j + 1);
            const close = sql.indexOf(tag, j + 1);
            push("string", start, close === -1 ? n : close + tag.length);
            continue;
          }
        }
        if (WORD_START.test(next || "")) {
          push("dollar", start, wordEnd(i + 1), { name: sql.slice(i + 1, wordEnd(i + 1)), numbered: false });
          continue;
        }
        push("punct", start, i + 1);
        continue;
      }

      if (ch === '"' || (lx.backtickQuotedIdentifiers && ch === "`") || (lx.bracketQuotedIdentifiers && ch === "[")) {
        const close = ch === "[" ? "]" : ch;
        let j = i + 1;
        while (j < n) {
          if (sql[j] === close) {
            if (sql[j + 1] === close) {
              j += 2;
              continue;
            }
            j++;
            break;
          }
          j++;
        }
        push("ident", start, Math.min(j, n));
        continue;
      }

      if (ch === ":") {
        if (lx.doubleColonCast && next === ":") {
          push("punct", start, i + 2);
          continue;
        }
        const spread = sql.startsWith("...", i + 1);
        const nameStart = i + 1 + (spread ? 3 : 0);
        if (/[A-Za-z_]/.test(sql[nameStart] || "")) {
          let j = nameStart + 1;
          while (j < n && IDENT_PART.test(sql[j])) j++;
          push("param", start, j, { name: sql.slice(nameStart, j) });
          continue;
        }
        if (DIGIT.test(next || "")) {
          let j = i + 1;
          while (j < n && DIGIT.test(sql[j])) j++;
          push("colonNum", start, j, { name: sql.slice(i + 1, j) });
          continue;
        }
        push("punct", start, i + 1);
        continue;
      }

      if (ch === "@") {
        if (next === "@") {
          let j = i + 2;
          while (j < n && isWordChar(sql[j])) j++;
          push("sysvar", start, j);
          continue;
        }
        if (next !== undefined && (WORD_START.test(next) || (tsql && next === "#"))) {
          const j = wordEnd(i + 1);
          push("at", start, j, { name: sql.slice(i + 1, j) });
          continue;
        }
        push("punct", start, i + 1);
        continue;
      }

      if (ch === "?") {
        if (next === "?") {
          push("punct", start, i + 2); // mysql2's ?? (an identifier), never a value
          continue;
        }
        let j = i + 1;
        if (engine === "sqlite") while (j < n && DIGIT.test(sql[j])) j++;
        push("qmark", start, j, { name: j > i + 1 ? sql.slice(i + 1, j) : "" });
        continue;
      }

      if (DIGIT.test(ch)) {
        let j = i + 1;
        while (j < n && /[0-9A-Za-z_.]/.test(sql[j])) j++;
        push("num", start, j);
        continue;
      }

      if (WORD_START.test(ch) || (tsql && ch === "#")) {
        push("word", start, wordEnd(i + 1));
        continue;
      }

      push("punct", start, i + 1);
    }
    return out;
  }

  /**
   * T-SQL names that are the batch's own, not parameters: every DECLAREd
   * variable, a CREATE/ALTER PROCEDURE or FUNCTION's parameter list. Lower
   * case — T-SQL variable names do not depend on case.
   */
  function tsqlLocals(sig) {
    const declared = {};
    for (let i = 0; i < sig.length; i++) {
      const t = sig[i];
      if (t.kind !== "word") continue;
      const w = t.text.toUpperCase();
      if (w === "DECLARE") {
        let expect = true;
        let depth = 0;
        for (let j = i + 1; j < sig.length; j++) {
          const u = sig[j];
          if (expect) {
            expect = false;
            if (u.kind === "at") {
              declared[u.name.toLowerCase()] = true;
              continue;
            }
          }
          if (u.text === "(") depth++;
          else if (u.text === ")") depth--;
          else if (depth <= 0 && u.text === ",") expect = true;
          else if (depth <= 0 && (u.text === ";" || (u.kind === "word" && TSQL_STATEMENT[u.text.toUpperCase()]))) {
            break;
          }
        }
      } else if (w === "CREATE" || w === "ALTER") {
        let j = i + 1;
        if (sig[j] && /^OR$/i.test(sig[j].text) && sig[j + 1] && /^ALTER$/i.test(sig[j + 1].text)) j += 2;
        if (!sig[j] || !/^(PROC|PROCEDURE|FUNCTION)$/i.test(sig[j].text)) continue;
        let depth = 0;
        for (j = j + 1; j < sig.length; j++) {
          const u = sig[j];
          if (u.text === "(") depth++;
          else if (u.text === ")") depth--;
          else if (u.kind === "at") declared[u.name.toLowerCase()] = true;
          else if (depth <= 0 && u.kind === "word" && /^(AS|RETURNS)$/i.test(u.text)) break;
        }
      }
    }
    return declared;
  }

  /** Indexes (into sig) of `@param` in `EXEC proc @param = value`: the procedure's name for it. */
  function tsqlNamedArgs(sig) {
    const named = {};
    for (let i = 0; i < sig.length; i++) {
      const t = sig[i];
      if (t.kind !== "word" || !/^EXEC(UTE)?$/i.test(t.text)) continue;
      let depth = 0;
      for (let j = i + 1; j < sig.length; j++) {
        const u = sig[j];
        if (u.text === "(") depth++;
        else if (u.text === ")") depth--;
        else if (depth <= 0 && (u.text === ";" || (u.kind === "word" && TSQL_STATEMENT[u.text.toUpperCase()]))) {
          break;
        } else if (u.kind === "at" && sig[j + 1] && sig[j + 1].text === "=") named[j] = true;
      }
    }
    return named;
  }

  /**
   * Converts the foreign placeholders inside [range.start, range.end) of `sql`.
   *
   * @param {string} sql                 the whole statement, paste included
   * @param {{start: number, end: number}} range  the pasted text, by offset
   * @param {{ engine: string, lexis: object, params?: string[] }} opts
   *        params: the node's parameter row names, in order
   * @returns {{
   *   edits: Array<{start: number, end: number, text: string}>,
   *   conversions: Array<{from: string, to: string}>,
   *   newParams: string[],
   *   text: string
   * }}
   *   edits by offset in `sql`, ascending; conversions once per parameter, in
   *   order of appearance; newParams the names no row carries yet; text the
   *   result.
   */
  function convertPasted(sql, range, opts) {
    const o = opts || {};
    const styles = STYLES[o.engine] || {};
    const empty = { edits: [], conversions: [], newParams: [], text: sql };
    if (!o.lexis || !Object.keys(styles).length) return empty;

    const tokens = lex(sql, o.lexis, o.engine);
    const sig = tokens.filter(function (t) {
      return t.kind !== "ws" && t.kind !== "comment";
    });
    const locals = o.engine === "mssql" ? tsqlLocals(sig) : {};
    const namedArgs = o.engine === "mssql" ? tsqlNamedArgs(sig) : {};
    const rows = (o.params || []).map(function (p) {
      return String(p || "").trim();
    });

    const usedElsewhere = {};
    const candidates = [];
    let lastPositional = 0;
    sig.forEach(function (t, idx) {
      const inside = t.start >= range.start && t.end <= range.end;
      if (t.kind === "param") {
        if (!inside) usedElsewhere[t.name] = true;
        return;
      }
      if (!inside) return;
      let c = null;
      if (t.kind === "at" && styles.at) {
        if (namedArgs[idx] || locals[t.name.toLowerCase()]) return;
        if (!NAME.test(t.name)) return;
        c = { key: o.engine === "mssql" ? "@" + t.name.toLowerCase() : "@" + t.name, name: t.name };
      } else if (t.kind === "dollar" && t.numbered && styles.dollarNum) {
        // On SQLite `$1` is a name of its own, not ?1's position.
        c = { key: (o.engine === "sqlite" ? "$#" : "#") + Number(t.name), position: Number(t.name) };
      } else if (t.kind === "dollar" && !t.numbered && styles.dollarName) {
        if (!NAME.test(t.name)) return;
        c = { key: "$" + t.name, name: t.name };
      } else if (t.kind === "colonNum" && styles.colonNum) {
        c = { key: "#" + Number(t.name), position: Number(t.name) };
      } else if (t.kind === "qmark" && styles.qmark) {
        // ?NNN (SQLite) is numbered; a bare ? takes the next number after the
        // highest so far — SQLite's own rule, and plain counting elsewhere.
        const pos = t.name && styles.qnum ? Number(t.name) : lastPositional + 1;
        c = { key: "#" + pos, position: pos };
      }
      if (!c) return;
      if (c.position && t.kind === "qmark") lastPositional = Math.max(lastPositional, c.position);
      c.token = t;
      candidates.push(c);
    });
    if (!candidates.length) return empty;

    // Names first: they claim theirs, positional ones then fit around them.
    const nameOf = {};
    const taken = {};
    candidates.forEach(function (c) {
      if (c.name !== undefined && nameOf[c.key] === undefined) {
        nameOf[c.key] = c.name;
        taken[c.name] = c.key;
      }
    });
    const free = function (name, key) {
      return !!name && NAME.test(name) && !usedElsewhere[name] && (taken[name] === undefined || taken[name] === key);
    };
    candidates.forEach(function (c) {
      if (c.position === undefined || nameOf[c.key] !== undefined) return;
      let name = rows[c.position - 1];
      if (!free(name, c.key)) {
        name = "p" + c.position;
        for (let k = 2; !free(name, c.key); k++) name = "p" + c.position + "_" + k;
      }
      nameOf[c.key] = name;
      taken[name] = c.key;
    });

    const edits = [];
    const conversions = [];
    const seen = {};
    const newParams = [];
    candidates.forEach(function (c) {
      const t = c.token;
      const name = nameOf[c.key];
      let text = ":" + name;
      // `?and` would otherwise read as :p1and.
      if (IDENT_PART.test(sql[t.end] || "")) text += " ";
      edits.push({ start: t.start, end: t.end, text: text });
      if (!seen[c.key]) {
        seen[c.key] = true;
        conversions.push({ from: t.text, to: ":" + name });
        if (rows.indexOf(name) === -1 && newParams.indexOf(name) === -1) newParams.push(name);
      }
    });

    let result = "";
    let at = 0;
    edits.forEach(function (e) {
      result += sql.slice(at, e.start) + e.text;
      at = e.end;
    });
    result += sql.slice(at);
    return { edits: edits, conversions: conversions, newParams: newParams, text: result };
  }

  /** "Converted 3 parameters: @a → :a, $1 → :p1, ? → :p2" (at most `max` listed). */
  function describeConversions(conversions, max) {
    const limit = max || 5;
    const n = conversions.length;
    const list = conversions
      .slice(0, limit)
      .map(function (c) {
        return c.from + " → " + c.to;
      })
      .join(", ");
    return "Converted " + n + " parameter" + (n === 1 ? "" : "s") + ": " + list + (n > limit ? ", …" : "");
  }

  return { STYLES: STYLES, lex: lex, convertPasted: convertPasted, describeConversions: describeConversions };
});
