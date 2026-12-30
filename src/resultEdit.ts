import type { DbEngine, QueryResult, TableMeta } from "./types";

/**
 * 実行結果を直接編集して実テーブルへ反映できるかの判定（A5M2 と同じ考え方）。
 *
 * 編集できるのは「1 つのテーブルの全列を、そのまま取り出した結果」だけ。
 * 一部の列・別名や式・結合・集計・UNION などは、結果の行と実テーブルの行が
 * 1 対 1 で対応するとは限らないので編集させない。
 * 判断に迷う書き方は、誤ったテーブルを更新しないように「編集不可」に倒す。
 */
export type ResultEditability =
  | {
      editable: true;
      /** 書き込み先。実行したときの DB / スキーマで解決した実テーブル */
      table: TableMeta;
    }
  | {
      editable: false;
      /** 画面に出す短い理由（「結合」など） */
      label: string;
      /** ツールチップ・ステータスバーに出す説明 */
      detail: string;
    };

interface Token {
  /** word: 引用符なしの名前・キーワード / quoted: 引用符付きの名前 / other: 文字列・記号など */
  kind: "word" | "quoted" | "other";
  text: string;
  upper: string;
  depth: number;
}

const WORD_CHAR = /[\w$\u0080-\uffff]/;

/** 読み取れない（MySQL が中身を実行するコメントがある）ときは null */
function tokenize(sql: string, engine: DbEngine): Token[] | null {
  const out: Token[] = [];
  const n = sql.length;
  let depth = 0;
  let i = 0;
  const push = (kind: Token["kind"], text: string) =>
    out.push({ kind, text, upper: kind === "word" ? text.toUpperCase() : "", depth });
  while (i < n) {
    const c = sql[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const dash = c === "-" && sql[i + 1] === "-" && (engine !== "mysql" || i + 2 >= n || /\s/.test(sql[i + 2]));
    if (dash || (engine === "mysql" && c === "#")) {
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      if (engine === "mysql" && /^\/\*M?!/.test(sql.slice(i, i + 4))) return null;
      let level = 1;
      i += 2;
      while (i < n && level > 0) {
        if (sql.startsWith("*/", i)) {
          level--;
          i += 2;
        } else if (engine === "postgresql" && sql.startsWith("/*", i)) {
          level++;
          i += 2;
        } else i++;
      }
      continue;
    }
    if (engine === "postgresql" && c === "$") {
      const tag = /^\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/.exec(sql.slice(i))?.[0];
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        i = end < 0 ? n : end + tag.length;
        push("other", "''");
        continue;
      }
    }
    const bracket = engine === "sqlite" && c === "[";
    if (c === "'" || c === '"' || c === "`" || bracket) {
      const close = bracket ? "]" : c;
      const prev = out[out.length - 1];
      const escapes =
        engine === "mysql"
          ? c !== "`"
          : engine === "postgresql" && c === "'" && prev?.upper === "E" && /[Ee]/.test(sql[i - 1] ?? "");
      let text = "";
      i++;
      while (i < n) {
        if (escapes && sql[i] === "\\") {
          text += sql.slice(i, i + 2);
          i += 2;
        } else if (sql[i] === close) {
          if (bracket || sql[i + 1] !== close) {
            i++;
            break;
          }
          text += close;
          i += 2;
        } else text += sql[i++];
      }
      // MySQL の "..." は文字列
      const isName = c === "`" || bracket || (c === '"' && engine !== "mysql");
      push(isName ? "quoted" : "other", isName ? text : "''");
      continue;
    }
    if (WORD_CHAR.test(c)) {
      const start = i;
      while (i < n && WORD_CHAR.test(sql[i])) i++;
      push("word", sql.slice(start, i));
      continue;
    }
    if (c === ")") depth = Math.max(0, depth - 1);
    push("other", c);
    if (c === "(") depth++;
    i++;
  }
  return out;
}

const JOIN_WORDS = new Set(["JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "NATURAL", "STRAIGHT_JOIN", "LATERAL"]);
/** テーブル名の後ろに来てよい句 */
const TAIL_WORDS = new Set(["WHERE", "ORDER", "LIMIT", "OFFSET", "FETCH", "FOR"]);
const HINT_WORDS = new Set(["USE", "FORCE", "IGNORE"]);
const LOCK_WORDS = new Set(["UPDATE", "SHARE", "NO", "KEY"]);

const no = (label: string, detail: string): ResultEditability => ({
  editable: false,
  label,
  detail: `この結果は編集できません。${detail}`,
});
const NOT_SIMPLE = no("単純なSELECTではない", "編集できるのは、1つのテーブルの全列をそのまま取得した結果だけです。");
const JOINED = no("結合", "複数のテーブルを結合しているためです。");

/**
 * @param schema 実行したときの DB / スキーマ（タブで USE を流していればその DB）
 */
export function resultEditability(
  sql: string,
  result: Pick<QueryResult, "columns">,
  tables: TableMeta[],
  schema: string | null | undefined,
  engine: DbEngine
): ResultEditability {
  const tokens = tokenize(sql, engine);
  if (!tokens) return NOT_SIMPLE;
  while (tokens.length > 0 && tokens[tokens.length - 1].text === ";") tokens.pop();
  if (tokens.some((t) => t.text === ";" && t.kind === "other")) return NOT_SIMPLE;
  if (tokens[0]?.upper !== "SELECT") return NOT_SIMPLE;

  // 全体にかかる句（副問い合わせの中と「t.group」のような修飾名は見ない）
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.depth > 0 || t.kind !== "word" || tokens[i - 1].text === ".") continue;
    if (t.upper === "UNION" || t.upper === "INTERSECT" || t.upper === "EXCEPT")
      return no("UNIONなど", "複数の SELECT の結果をまとめているためです。");
    if (t.upper === "GROUP" || t.upper === "HAVING") return no("集計", "集計した結果のためです。");
    if (t.upper === "DISTINCT") return no("DISTINCT", "重複を除いた結果のためです。");
    if (t.upper === "JOIN" || t.upper === "STRAIGHT_JOIN") return JOINED;
    if (t.upper === "INTO" || t.upper === "WINDOW" || t.upper === "PROCEDURE") return NOT_SIMPLE;
  }

  const fromIdx = tokens.findIndex((t, i) => t.depth === 0 && t.upper === "FROM" && tokens[i - 1].text !== ".");
  if (fromIdx < 0) return no("テーブルなし", "テーブルから取得した結果ではないためです。");

  // ---- 取得する列: 「*」「t.*」か、列名だけの並び ----
  let star = false;
  let plainColumns = true;
  let item: Token[] = [];
  const items: Token[][] = [];
  for (const t of tokens.slice(1, fromIdx)) {
    if (t.text === "," && t.kind === "other" && t.depth === 0) {
      items.push(item);
      item = [];
    } else item.push(t);
  }
  items.push(item);
  for (const it of items) {
    // 名前 . 名前 . (名前 | *)
    const ok =
      it.length % 2 === 1 &&
      it.every((t, i) => {
        if (i % 2 === 1) return t.kind === "other" && t.text === ".";
        if (i === it.length - 1 && t.kind === "other" && t.text === "*") return true;
        return t.kind === "quoted" || (t.kind === "word" && !/^\d/.test(t.text));
      });
    if (!ok) plainColumns = false;
    else if (it[it.length - 1].kind === "other") star = true;
  }

  // ---- テーブル: 1 つだけ ----
  let p = fromIdx + 1;
  if (tokens[p]?.text === "(") return no("副問い合わせ", "FROM が副問い合わせのためです。");
  const parts: Token[] = [];
  while (tokens[p] && tokens[p].kind !== "other") {
    parts.push(tokens[p++]);
    if (tokens[p]?.text !== ".") break;
    p++;
  }
  if (parts.length === 0 || parts.length > 2) return NOT_SIMPLE;
  const isTail = (t: Token) => TAIL_WORDS.has(t.upper) || HINT_WORDS.has(t.upper) || JOIN_WORDS.has(t.upper);
  if (tokens[p]?.upper === "AS") p += 2;
  else if (tokens[p] && tokens[p].kind !== "other" && !isTail(tokens[p])) p++;
  while (engine === "mysql" && HINT_WORDS.has(tokens[p]?.upper ?? "")) {
    while (tokens[p] && tokens[p].text !== ")") p++;
    p++;
  }
  const next = tokens[p];
  if (next) {
    if (JOIN_WORDS.has(next.upper) || next.text === ",") return JOINED;
    if (!TAIL_WORDS.has(next.upper)) return NOT_SIMPLE;
  }
  // FOR UPDATE などは可。FOR SYSTEM_TIME（過去の行を見る）は不可
  for (let i = p; i < tokens.length; i++) {
    if (tokens[i].depth === 0 && tokens[i].upper === "FOR" && !LOCK_WORDS.has(tokens[i + 1]?.upper ?? "")) return NOT_SIMPLE;
  }
  if (!plainColumns) return no("式・別名", "列に式や別名が含まれているためです。");

  const table = findTable(parts, tables, schema, engine);
  if (!table) {
    return no(
      "テーブル不明",
      `テーブル「${parts.map((t) => t.text).join(".")}」の情報がありません。作成したばかりのときは、DBツリーを再読込してから実行し直してください。`
    );
  }
  if (/VIEW/i.test(table.tableType)) return no("ビュー", "テーブルではなくビューの結果のためです。");

  // ---- 取得した列がテーブルの全列と一致するか ----
  const key = (s: string) => (engine === "postgresql" ? s : s.toLowerCase());
  const got = new Set(result.columns.map(key));
  const missing = table.columns.filter((c) => !got.has(key(c.name))).map((c) => c.name);
  if (got.size !== result.columns.length) return no("列の重複", "同じ列を2回以上取得しているためです。");
  if (missing.length > 0 && !star) {
    const shown = missing.slice(0, 3).join(", ") + (missing.length > 3 ? ` ほか${missing.length - 3}列` : "");
    return no("一部の列のみ", `テーブルの全列を取得していないためです（不足: ${shown}）。`);
  }
  if (missing.length > 0 || got.size !== table.columns.length) {
    return no("列の不一致", "取得した列がテーブルの列と一致しません。DBツリーを再読込してから実行し直してください。");
  }
  return { editable: true, table };
}

function findTable(
  parts: Token[],
  tables: TableMeta[],
  schema: string | null | undefined,
  engine: DbEngine
): TableMeta | undefined {
  // 引用符なしの名前は、PostgreSQL では小文字になる
  const written = (t: Token) => (engine === "postgresql" && t.kind === "word" ? t.text.toLowerCase() : t.text);
  const name = written(parts[parts.length - 1]);
  const wantSchema = parts.length === 2 ? written(parts[0]) : schema || (engine === "sqlite" ? "main" : "");
  if (!wantSchema) return undefined;
  const exact = tables.filter((t) => t.name === name && t.schema === wantSchema);
  if (exact.length > 0 || engine === "postgresql") return exact[0];
  const low = (s: string) => s.toLowerCase();
  const loose = tables.filter((t) => low(t.name) === low(name) && low(t.schema) === low(wantSchema));
  return loose.length === 1 ? loose[0] : undefined;
}
