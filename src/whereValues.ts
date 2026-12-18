/**
 * WHERE 絞り込み欄の「値の補完」。
 * `send_status = '` や `user_id IN (1, ` のように、列と比較演算子の後ろにカーソルがあるとき、
 * その列の値を取得済みのデータから候補に出す。
 */

export interface ValueContext {
  /** 値を比べている列（テーブルの列名どおりの表記） */
  column: string;
  /** 文字列リテラル '...' の中か */
  quoted: boolean;
  /** 打ちかけの値 */
  partial: string;
  /** 置き換えを始める位置（quoted なら ' の直後） */
  start: number;
}

const IDENT = String.raw`(?:\x60([^\x60]+)\x60|"([^"]+)"|([A-Za-z_\u3040-\u30ff\u4e00-\u9fff][\w\u3040-\u30ff\u4e00-\u9fff]*))`;
const OP_RE = new RegExp(String.raw`${IDENT}\s*(?:=|<>|!=|<=|>=|<|>|\bNOT\s+LIKE|\bLIKE)\s*$`, "i");
const IN_RE = new RegExp(String.raw`${IDENT}\s+(?:NOT\s+)?IN\s*\((?:[^()']|'(?:[^'\\]|\\.|'')*')*$`, "i");

/** 開いている ' の位置（閉じていれば -1） */
export function openQuoteIndex(before: string): number {
  let open = -1;
  for (let i = 0; i < before.length; i++) {
    const ch = before[i];
    if (open >= 0) {
      if (ch === "\\") i++;
      else if (ch === "'") {
        if (before[i + 1] === "'") i++;
        else open = -1;
      }
    } else if (ch === "'") open = i;
  }
  return open;
}

export function detectValueContext(
  before: string,
  token: string,
  tokenStart: number,
  columns: string[]
): ValueContext | null {
  const q = openQuoteIndex(before);
  const quoted = q >= 0;
  const prefix = (quoted ? before.slice(0, q) : before.slice(0, tokenStart)).trimEnd();
  const m = OP_RE.exec(prefix) ?? IN_RE.exec(prefix);
  if (!m) return null;
  // IN の中は直前が "(" か "," のときだけ（値を打ち終えた後の空白では出さない）
  if (!OP_RE.test(prefix) && !/[(,]\s*$/.test(prefix)) return null;
  const raw = (m[1] ?? m[2] ?? m[3] ?? "").toLowerCase();
  const column = columns.find((c) => c.toLowerCase() === raw);
  if (!column) return null;
  return quoted
    ? { column, quoted: true, partial: before.slice(q + 1), start: q + 1 }
    : { column, quoted: false, partial: token, start: tokenStart };
}

/** 列ごとの値と件数（取得したデータから集める） */
export type ValueCache = Map<string, Map<string, number>>;

const MAX_DISTINCT = 1000;
const MAX_VALUE_LEN = 200;

export function addRowsToValueCache(
  cache: ValueCache,
  columns: string[],
  rows: (string | null)[][]
) {
  columns.forEach((col, ci) => {
    let m = cache.get(col);
    if (!m) {
      m = new Map();
      cache.set(col, m);
    }
    // 件数は「1回の取得で何行あったか」の最大値（絞り込んで再取得しても二重に数えない）
    const local = new Map<string, number>();
    for (const r of rows) {
      const v = r[ci];
      if (v == null || v.length > MAX_VALUE_LEN) continue;
      local.set(v, (local.get(v) ?? 0) + 1);
    }
    for (const [v, n] of local) {
      const prev = m.get(v);
      if (prev !== undefined) m.set(v, Math.max(prev, n));
      else if (m.size < MAX_DISTINCT) m.set(v, n);
    }
  });
}

export function valueCandidates(
  cache: ValueCache,
  column: string,
  partial: string,
  limit = 30
): { value: string; count: number }[] {
  const m = cache.get(column);
  if (!m) return [];
  const p = partial.toLowerCase();
  const out: { value: string; count: number; rank: number }[] = [];
  for (const [value, count] of m) {
    const low = value.toLowerCase();
    const rank = !p ? 1 : low.startsWith(p) ? 2 : low.includes(p) ? 1 : 0;
    if (rank > 0) out.push({ value, count, rank });
  }
  out.sort((a, b) => b.rank - a.rank || b.count - a.count || a.value.localeCompare(b.value));
  return out.slice(0, limit).map(({ value, count }) => ({ value, count }));
}

/** SQL の文字列リテラルの中身として書けるようにする（' を '' に） */
export function escapeSqlString(v: string): string {
  return v.replace(/'/g, "''");
}
