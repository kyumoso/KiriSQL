import {
  bindLiteral,
  findBindTokens,
  replaceRanges,
  stripLiteralsAndComments,
  type BindInputValue,
  type BindSubstitution,
} from "./sqlSafetyAndBind";
import type { DbEngine } from "./types";

/**
 * A5:SQL Mk-2 の「擬似命令」（コメントの先頭に * を付けて書く指示）の読み取り。
 *
 *   --*DataTitle '受注一覧'                  … 結果タブと Excel シートの名前
 *   --*Captions '注文番号' '顧客名'          … 列の見出し（左から順）
 *   --*CaptionList 'ORDER_NO=注文番号'       … 列の見出し（列名で指定）
 *   --*CaptionFromComment                    … SELECT の各列の後ろのコメントを見出しにする
 *   --*SetParameter id 100 Integer           … :id の値
 *   --*ShowParameterWindow                   … SetParameter があっても入力画面を出す
 *
 * 仕様: https://a5m2.mmatsubara.com/help/SQLEditor/giji.html
 * 擬似命令は、書かれている文（次の区切り文字まで）にだけ効く。
 */

/** 読み取っても実行できない擬似命令。無視すると結果やデータが変わるので、実行を止める */
const UNSUPPORTED = ["BackupToTempTable", "RestoreFromTempTable", "Replace"];
const SUPPORTED = [
  "DataTitle",
  "Captions",
  "CaptionList",
  "CaptionFromComment",
  "SetParameter",
  "ShowParameterWindow",
];
const NAMES = [...SUPPORTED, ...UNSUPPORTED].join("|");
const DIRECTIVE = new RegExp(String.raw`^\s*\*\s*(${NAMES})(?![A-Za-z0-9_])([\s\S]*)$`, "i");

interface SqlComment {
  start: number;
  end: number;
  /** コメント記号を除いた中身 */
  body: string;
}

interface Directive {
  /** 小文字にした命令名 */
  name: string;
  args: string;
  start: number;
}

/**
 * MySQL では「--」の直後に空白が無いとコメントにならず、`--*DataTitle` がサーバーで構文エラーになる。
 * 行頭の擬似命令だけ、文字数を変えずに `# *DataTitle` へ直す（キャレットや選択範囲の位置をずらさない）。
 */
export function normalizePseudoCommands(sql: string, engine: DbEngine): string {
  if (engine !== "mysql" || !sql.includes("--*")) return sql;
  const head = new RegExp(String.raw`^--\*(?=\s*(?:${NAMES})(?![A-Za-z0-9_]))`, "i");
  const chars = stripLiteralsAndComments(sql, engine);
  let out = "";
  let last = 0;
  for (let i = sql.indexOf("--*"); i >= 0; i = sql.indexOf("--*", i + 3)) {
    const lineStart = sql.lastIndexOf("\n", i - 1) + 1;
    // 文字列やブロックコメントの中（空白に置き換わっている）は触らない
    if (chars[i] !== "-" || sql.slice(lineStart, i).trim() !== "" || !head.test(sql.slice(i))) continue;
    out += sql.slice(last, i) + "# *";
    last = i + 3;
  }
  return out + sql.slice(last);
}

/** 文字列・引用符付きの名前の外にあるコメントを、出てくる順に返す */
function scanComments(sql: string, engine: DbEngine): SqlComment[] {
  const out: SqlComment[] = [];
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === "`") {
      i++;
      while (i < n) {
        if (sql[i] === "\\" && c !== "`") i += 2;
        else if (sql[i] === c && sql[i + 1] === c) i += 2;
        else if (sql[i] === c) break;
        else i++;
      }
      i++;
      continue;
    }
    const dash = sql.startsWith("--", i) && (engine !== "mysql" || i + 2 >= n || /\s/.test(sql[i + 2]));
    const hash = engine === "mysql" && c === "#";
    if (dash || hash) {
      const nl = sql.indexOf("\n", i);
      const end = nl < 0 ? n : nl;
      out.push({ start: i, end, body: sql.slice(i + (dash ? 2 : 1), end) });
      i = end;
      continue;
    }
    if (sql.startsWith("/*", i)) {
      const close = sql.indexOf("*/", i + 2);
      const end = close < 0 ? n : close + 2;
      out.push({ start: i, end, body: sql.slice(i + 2, close < 0 ? n : close) });
      i = end;
      continue;
    }
    i++;
  }
  return out;
}

function directivesOf(comments: SqlComment[]): Directive[] {
  const out: Directive[] = [];
  for (const c of comments) {
    const m = DIRECTIVE.exec(c.body);
    if (m) out.push({ name: m[1].toLowerCase(), args: m[2].trim(), start: c.start });
  }
  return out;
}

interface Arg {
  text: string;
  quoted: boolean;
}

/** 引数を空白またはカンマで分ける。'...' の中の '' は ' 1 文字 */
function parseArgs(args: string): Arg[] {
  const out: Arg[] = [];
  for (const m of args.matchAll(/'((?:[^']|'')*)'|[^\s,']+/g)) {
    out.push(m[1] !== undefined ? { text: m[1].replace(/''/g, "'"), quoted: true } : { text: m[0], quoted: false });
  }
  return out;
}

/** この文に、KiriSQL が対応していない擬似命令があれば名前を返す */
export function unsupportedPseudoCommand(statement: string, engine: DbEngine): string | null {
  for (const d of directivesOf(scanComments(statement, engine))) {
    const hit = UNSUPPORTED.find((u) => u.toLowerCase() === d.name);
    if (hit) return hit;
  }
  return null;
}

// ---- 結果のタイトルと列見出し ----

export interface ResultPresentation {
  title: string | null;
  /** 列ごとの見出し。指定が無い列は null */
  captions: (string | null)[];
}

const isWordChar = (ch: string | undefined) => !!ch && /[A-Za-z0-9_$]/.test(ch);

/** 一番外側の SELECT の各列に付いたコメント。列の数え方が決められないときは null */
function captionsFromSelectList(sql: string, engine: DbEngine, comments: SqlComment[]): (string | null)[] | null {
  // 文字列とコメントは空白になっているので、括弧・カンマ・FROM だけを見ればよい
  const code = stripLiteralsAndComments(sql, engine);
  const wordAt = (i: number, w: string) =>
    code.slice(i, i + w.length).toUpperCase() === w && !isWordChar(code[i - 1]) && !isWordChar(code[i + w.length]);

  let depth = 0;
  let i = 0;
  for (; i < code.length; i++) {
    if (code[i] === "(") depth++;
    else if (code[i] === ")") depth--;
    else if (depth === 0 && wordAt(i, "SELECT")) break;
  }
  if (i >= code.length) return null;
  i += "SELECT".length;

  const commentAt = new Map(comments.map((c) => [c.start, c]));
  const captions: (string | null)[] = [null];
  /** 直前の列の中身が終わった位置。同じ行にあるコメントだけを、その列のものとみなす */
  let lastEnd = -1;
  let lastItem = -1;
  const attach = (c: SqlComment) => {
    const text = c.body.trim();
    if (lastItem < 0 || !text || text.startsWith("*") || text.startsWith("+")) return;
    if (sql.slice(lastEnd, c.start).includes("\n") || captions[lastItem] !== null) return;
    captions[lastItem] = text;
  };
  for (; i < sql.length; i++) {
    const comment = commentAt.get(i);
    if (comment) {
      attach(comment);
      i = comment.end - 1;
      continue;
    }
    const ch = code[i];
    if (depth === 0 && (ch === ";" || wordAt(i, "FROM"))) break;
    if (depth === 0 && ch === ",") {
      captions.push(null);
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (/\S/.test(sql[i])) {
      lastItem = captions.length - 1;
      lastEnd = i + 1;
    }
  }
  return captions;
}

/** 実行した 1 文から、結果のタイトルと列見出しを決める */
export function resultPresentation(statement: string, columns: string[], engine: DbEngine): ResultPresentation {
  const out: ResultPresentation = { title: null, captions: columns.map(() => null) };
  const sql = normalizePseudoCommands(statement, engine);
  if (!/\*\s*(?:DataTitle|Caption)/i.test(sql)) return out;
  const comments = scanComments(sql, engine);
  for (const d of directivesOf(comments)) {
    if (d.name === "datatitle") {
      const args = parseArgs(d.args);
      const title = args[0]?.quoted ? args[0].text : d.args;
      out.title = title.replace(/\s+/g, " ").trim() || null;
    } else if (d.name === "captions") {
      parseArgs(d.args).forEach((a, i) => {
        if (i < columns.length && a.text) out.captions[i] = a.text;
      });
    } else if (d.name === "captionlist") {
      const args = parseArgs(d.args);
      const body = args[0]?.quoted ? args.map((a) => a.text).join(",") : d.args;
      for (const pair of body.split(",")) {
        const eq = pair.indexOf("=");
        if (eq < 0) continue;
        const name = pair.slice(0, eq).trim().toLowerCase();
        const caption = pair.slice(eq + 1).trim();
        columns.forEach((c, i) => {
          if (caption && c.toLowerCase() === name) out.captions[i] = caption;
        });
      }
    } else if (d.name === "captionfromcomment") {
      const found = captionsFromSelectList(sql, engine, comments);
      // `*` などで列数が合わないときは、ずれた見出しを付けないよう何もしない
      if (found?.length === columns.length) {
        found.forEach((v, i) => {
          if (v) out.captions[i] = v;
        });
      }
    }
  }
  return out;
}

// ---- パラメータ ----

export interface PseudoParameters extends BindSubstitution {
  /** 入力画面を出すときの初期値（ShowParameterWindow を書いた文の SetParameter） */
  initialValues: Record<string, BindInputValue>;
  /** 値と型が合わないなど、実行してはいけない理由 */
  error: string | null;
}

function toBindValue(value: Arg, type: string): BindInputValue | null {
  const text = value.text;
  if (!value.quoted && /^null$/i.test(text)) return { value: "", isNull: true, isRaw: false };
  switch (type.toLowerCase()) {
    case "integer":
      return /^[+-]?\d+$/.test(text) ? { value: text, isNull: false, isRaw: true } : null;
    case "float":
      return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text) ? { value: text, isNull: false, isRaw: true } : null;
    case "boolean":
      if (/^(?:true|1)$/i.test(text)) return { value: "TRUE", isNull: false, isRaw: true };
      if (/^(?:false|0)$/i.test(text)) return { value: "FALSE", isNull: false, isRaw: true };
      return null;
    case "string":
    case "date":
    case "time":
    case "datetime":
      return { value: text, isNull: false, isRaw: false };
    default:
      return null;
  }
}

/**
 * SetParameter で値が決まっているバインド変数を置き換える。
 * `sql` は normalizeSqlDelimiter と normalizePseudoCommands を済ませたもの。
 * SetParameter は書かれている文の中でだけ効かせる（別の文に、気づかないまま値が入らないように）。
 */
export function applyPseudoParameters(sql: string, engine: DbEngine): PseudoParameters {
  const none: PseudoParameters = { sql, mapOffset: (o) => o, initialValues: {}, error: null };
  if (!/\*\s*SetParameter/i.test(sql)) return none;
  const directives = directivesOf(scanComments(sql, engine));
  const code = stripLiteralsAndComments(sql, engine);
  const statementEnd = (from: number) => {
    const p = code.indexOf(";", from);
    return p < 0 ? sql.length : p;
  };
  const windowEnds = new Set(
    directives.filter((d) => d.name === "showparameterwindow").map((d) => statementEnd(d.start))
  );

  /** 文の終わりの位置 → 変数名（小文字）→ 値 */
  const byStatement = new Map<number, Map<string, BindInputValue>>();
  for (const d of directives) {
    if (d.name !== "setparameter") continue;
    const [name, value, type] = parseArgs(d.args);
    if (!name || !value) return { ...none, error: "SetParameter には変数名と値を書いてください" };
    const bind = toBindValue(value, type?.text ?? "String");
    if (!bind) {
      return { ...none, error: `SetParameter ${name.text} の値「${value.text}」は ${type.text} として扱えません` };
    }
    const end = statementEnd(d.start);
    const values = byStatement.get(end) ?? new Map<string, BindInputValue>();
    values.set(name.text.replace(/^[:@]/, "").toLowerCase(), bind);
    byStatement.set(end, values);
  }

  const initialValues: Record<string, BindInputValue> = {};
  const replacements: { start: number; end: number; text: string }[] = [];
  for (const t of findBindTokens(sql, engine)) {
    const end = statementEnd(t.start);
    const v = byStatement.get(end)?.get(t.token.slice(1).toLowerCase());
    if (!v) continue;
    if (windowEnds.has(end)) {
      initialValues[t.token] ??= v;
      continue;
    }
    replacements.push({ start: t.start, end: t.end, text: bindLiteral(v, engine) });
  }
  return { ...replaceRanges(sql, replacements), initialValues, error: null };
}
