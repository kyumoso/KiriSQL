import { escapeSqlStringLiteral } from "./excelClipboard";
import type { DbEngine, EnvTag, SqlDelimiter } from "./types";

export interface BindInputValue {
  value: string;
  isNull: boolean;
  isRaw: boolean;
}

export interface SqlSafetyAssessment {
  requiresConfirm: boolean;
  reasons: string[];
  severity: "high" | "medium" | "none";
}

/**
 * Strip SQL string literals, quoted identifiers, and comments (replacing with spaces
 * while keeping exact UTF-16 string length / index alignment).
 */
export function stripLiteralsAndComments(sql: string, engine: DbEngine = "mysql"): string {
  const chars = sql.split("");
  let i = 0;
  const n = chars.length;
  while (i < n) {
    // `--` line comment (in MySQL, requires whitespace/EOF after `--`; `5--1` is subtraction)
    if (
      chars[i] === "-" &&
      chars[i + 1] === "-" &&
      (engine !== "mysql" || i + 2 >= n || /\s/.test(chars[i + 2]))
    ) {
      while (i < n && chars[i] !== "\n") {
        chars[i] = " ";
        i++;
      }
      continue;
    }
    // MySQL-only `#` line comment (in PostgreSQL, `#` is bitwise XOR / JSON operator)
    if (engine === "mysql" && chars[i] === "#") {
      while (i < n && chars[i] !== "\n") {
        chars[i] = " ";
        i++;
      }
      continue;
    }
    // `/* ... */` block comment
    if (chars[i] === "/" && chars[i + 1] === "*") {
      chars[i] = " ";
      chars[i + 1] = " ";
      i += 2;
      while (i < n && !(chars[i] === "*" && chars[i + 1] === "/")) {
        if (chars[i] !== "\n") chars[i] = " ";
        i++;
      }
      if (i + 1 < n) {
        chars[i] = " ";
        chars[i + 1] = " ";
        i += 2;
      }
      continue;
    }
    // Quoted strings & backtick identifiers (`'...'`, `"..."`, `` `...` ``)
    if (chars[i] === "'" || chars[i] === '"' || chars[i] === "`") {
      const q = chars[i];
      chars[i] = " ";
      i++;
      while (i < n) {
        if (chars[i] === "\\" && (q === "'" || q === '"') && i + 1 < n) {
          chars[i] = " ";
          if (chars[i + 1] !== "\n") chars[i + 1] = " ";
          i += 2;
          continue;
        }
        if (chars[i] === q) {
          if (chars[i + 1] === q) {
            chars[i] = " ";
            chars[i + 1] = " ";
            i += 2;
            continue;
          }
          chars[i] = " ";
          i++;
          break;
        }
        if (chars[i] !== "\n") chars[i] = " ";
        i++;
      }
      continue;
    }
    i++;
  }
  return chars.join("");
}

/**
 * Normalize standalone `/` or `GO` delimiter lines into `;` outside strings & comments.
 * キャレットや選択範囲の位置がずれないよう、文字数は変えない（`GO` は `;` + 空白にする）。
 */
export function normalizeSqlDelimiter(sql: string, delimiter: SqlDelimiter): string {
  if (delimiter === ";") return sql;
  const lines = sql.split("\n");
  const out = lines.map((line) => {
    const trimmed = line.trim();
    if (delimiter === "/" && trimmed === "/") return line.replace("/", ";");
    if (delimiter === "GO" && /^GO$/i.test(trimmed)) return line.replace(/GO/i, "; ");
    return line;
  });
  return out.join("\n");
}

/**
 * Extract unique client bind parameters outside string literals & comments.
 * - Ignores `::type` casts, `:=` assignment, `@@sysvar`.
 * - In MySQL, `@var` is treated as a native MySQL session user variable (e.g. `SET @x = 1;`)
 *   and is NOT intercepted as a client bind parameter; only `:param` is extracted.
 * - In non-MySQL engines, `@var` assigned via `SET @x =` / `@x :=` / `INTO @x` is also skipped.
 */
export function extractBindParameters(sql: string, engine: DbEngine = "mysql"): string[] {
  const cleaned = stripLiteralsAndComments(sql, engine);
  const assignedAtVars = new Set<string>();
  if (engine !== "mysql") {
    const assignRe = /(?:\bSET\s+|\bINTO\s+)@([A-Za-z_][A-Za-z0-9_]*)|@([A-Za-z_][A-Za-z0-9_]*)\s*:=/gi;
    let am: RegExpExecArray | null;
    while ((am = assignRe.exec(cleaned)) !== null) {
      const name = (am[1] || am[2] || "").toLowerCase();
      if (name) assignedAtVars.add(`@${name}`);
    }
  }

  const found: string[] = [];
  const seen = new Set<string>();
  const re =
    engine === "mysql"
      ? /(^|[^:@A-Za-z0-9_])(:)([A-Za-z_][A-Za-z0-9_]*)/g
      : /(^|[^:@A-Za-z0-9_])([:@])([A-Za-z_][A-Za-z0-9_]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const prefix = m[2];
    const name = m[3];
    if (prefix === ":" && cleaned[m.index + m[1].length + 1] === "=") continue;
    const token = `${prefix}${name}`;
    if (prefix === "@" && assignedAtVars.has(token.toLowerCase())) continue;
    if (!seen.has(token)) {
      seen.add(token);
      found.push(token);
    }
  }
  return found;
}

export interface BindSubstitution {
  sql: string;
  /** 置き換え前の位置（キャレットなど）を、置き換え後の SQL での位置に直す */
  mapOffset: (offset: number) => number;
}

/** Substitute bind variables safely outside string literals & comments. */
export function substituteBindParameters(
  sql: string,
  values: Record<string, BindInputValue>,
  engine: DbEngine
): BindSubstitution {
  const cleaned = stripLiteralsAndComments(sql, engine);
  const re =
    engine === "mysql"
      ? /(^|[^:@A-Za-z0-9_])(:)([A-Za-z_][A-Za-z0-9_]*)/g
      : /(^|[^:@A-Za-z0-9_])([:@])([A-Za-z_][A-Za-z0-9_]*)/g;
  const replacements: { start: number; end: number; text: string }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const token = `${m[2]}${m[3]}`;
    const entry = values[token];
    if (!entry) continue;
    const start = m.index + m[1].length;
    const end = start + token.length;
    let formatted: string;
    if (entry.isNull) {
      formatted = "NULL";
    } else if (entry.isRaw) {
      formatted = entry.value;
    } else {
      formatted = escapeSqlStringLiteral(entry.value, engine);
    }
    replacements.push({ start, end, text: formatted });
  }
  let out = sql;
  for (let i = replacements.length - 1; i >= 0; i--) {
    const r = replacements[i];
    out = out.slice(0, r.start) + r.text + out.slice(r.end);
  }
  const mapOffset = (offset: number) => {
    let shift = 0;
    for (const r of replacements) {
      if (offset <= r.start) break;
      // 変数名の途中にあった位置は、置き換えた値の先頭に寄せる
      if (offset < r.end) return r.start + shift;
      shift += r.text.length - (r.end - r.start);
    }
    return offset + shift;
  };
  return { sql: out, mapOffset };
}

/** Split cleaned SQL respecting `DELIMITER <tok>` directives. */
function splitCleanedStatements(cleaned: string): string[] {
  const out: string[] = [];
  let delim = ";";
  let cur = "";
  const lines = cleaned.split("\n");
  for (const line of lines) {
    const dm = /^\s*DELIMITER\s+(\S+)\s*$/i.exec(line);
    if (dm) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      delim = dm[1];
      continue;
    }
    cur += (cur ? "\n" : "") + line;
    if (delim && cur.includes(delim)) {
      const parts = cur.split(delim);
      for (let i = 0; i < parts.length - 1; i++) {
        if (parts[i].trim()) out.push(parts[i].trim());
      }
      cur = parts[parts.length - 1];
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/**
 * Assess whether SQL contains dangerous DDL/DML requiring confirmation on prod/staging/any DB.
 * `targets` は実際に実行される文の一覧（api.resolveSqlTargets の結果）。
 * `confirmDmlEverywhere` は、本番以外でも UPDATE / DELETE の前に確認する設定。
 * `resplit` は 1 要素に複数の文が入りうるとき（プロシージャモードなど）に true にする。
 */
export function assessSqlSafety(
  targets: string[],
  env: EnvTag,
  engine: DbEngine,
  resplit: boolean,
  confirmDmlEverywhere = false
): SqlSafetyAssessment {
  // PostgreSQL の $$ ... $$ 本体は中の文も見たいので、分割済みでも `;` で分け直す
  const stmts = targets.flatMap((t) => {
    const cleaned = stripLiteralsAndComments(t, engine);
    return resplit || engine === "postgresql" ? splitCleanedStatements(cleaned) : [cleaned];
  });
  const reasons: string[] = [];
  let hasHigh = false;
  let hasWrite = false;
  let hasDml = false;

  for (const s of stmts) {
    if (/\bDROP\s+(?:TABLE|DATABASE|SCHEMA|VIEW|INDEX|TRIGGER|PROCEDURE|FUNCTION|EVENT|USER|ROLE)\b/i.test(s)) {
      reasons.push("DROP 文が含まれています（オブジェクトが完全に削除されます）");
      hasHigh = true;
    }
    if (/\bTRUNCATE\s+(?:TABLE\s+)?/i.test(s)) {
      reasons.push("TRUNCATE 文が含まれています（全レコードが高速削除されます）");
      hasHigh = true;
    }
    if (/^\s*DELETE\b/i.test(s) && !/\bWHERE\b/i.test(s)) {
      reasons.push("WHERE 句なしの DELETE 文が含まれています（全行削除）");
      hasHigh = true;
    }
    if (/^\s*UPDATE\b/i.test(s) && !/\bWHERE\b/i.test(s)) {
      reasons.push("WHERE 句なしの UPDATE 文が含まれています（全行更新）");
      hasHigh = true;
    }
    if (/^\s*WITH\b/i.test(s) && /\b(?:DELETE|UPDATE|INSERT|MERGE|REPLACE)\b/i.test(s)) {
      hasWrite = true;
      if (/\b(?:DELETE|UPDATE)\b/i.test(s)) hasDml = true;
      if (/\b(?:DELETE|UPDATE)\b/i.test(s) && !/\bWHERE\b/i.test(s)) {
        reasons.push("WHERE 句なしの書き込み CTE (WITH ... DELETE/UPDATE) が含まれています");
        hasHigh = true;
      }
    }
    if (/^\s*(?:GRANT|REVOKE)\b/i.test(s)) {
      reasons.push("権限変更 (GRANT / REVOKE) 文が含まれています");
      hasWrite = true;
      if (env === "prod") hasHigh = true;
    }
    if (/^\s*(?:UPDATE|DELETE)\b/i.test(s)) hasDml = true;
    if (/^\s*(?:INSERT|UPDATE|DELETE|ALTER|CREATE|REPLACE|MERGE)\b/i.test(s)) {
      hasWrite = true;
    }
  }

  const uniqueReasons = Array.from(new Set(reasons));
  if (hasHigh) {
    return { requiresConfirm: true, reasons: uniqueReasons, severity: "high" };
  }
  if (env === "prod" && hasWrite) {
    return {
      requiresConfirm: true,
      reasons: ["本番環境 (prod) に対してデータ更新・定義変更 SQL を実行しようとしています"],
      severity: "medium",
    };
  }
  if (confirmDmlEverywhere && hasDml) {
    return {
      requiresConfirm: true,
      reasons: ["UPDATE / DELETE を実行します。対象の行を確認してください"],
      severity: "medium",
    };
  }
  return { requiresConfirm: false, reasons: [], severity: "none" };
}
