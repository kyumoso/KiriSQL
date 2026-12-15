import type { QueryResult } from "./types";

/** ピン留めした結果（タブごとに保持。アプリを閉じると消える） */
export interface PinnedResult {
  id: string;
  /** タブに出す名前（例: "📌 12:03:15"） */
  label: string;
  sql: string;
  pinnedAt: number;
  result: QueryResult;
}

/** 1 タブでピン留めできる結果の数 */
export const MAX_PINNED_RESULTS = 5;
/** ピン留めできる行数の上限（結果を 2 重に持つのでメモリを食いすぎないように） */
export const MAX_PINNED_ROWS = 100_000;

export type DiffKind = "same" | "added" | "deleted" | "changed";

export interface DiffRow {
  kind: DiffKind;
  /** 比較用の列の並び（columns）に合わせた値。無い側は null */
  before: (string | null)[] | null;
  after: (string | null)[] | null;
  /** 値が変わった列（columns の添字） */
  changedCols: number[];
}

export interface CompareOutput {
  /** 両方の列を合わせた並び（後の結果の順、前にしか無い列は末尾） */
  columns: string[];
  /** 前にだけある列 / 後にだけある列 */
  onlyBefore: string[];
  onlyAfter: string[];
  rows: DiffRow[];
  counts: Record<DiffKind, number>;
  /** キーが重複していて、行の対応が一意に決まらなかった件数 */
  duplicateKeys: number;
}

const norm = (s: string) => s.toLowerCase();

/**
 * 2 つの結果を比べる。
 * keyColumns を指定するとその列の値で行を対応付け（並び順が変わっても比較できる）、
 * 空なら行の順番どうしで比べる。
 */
export function compareResults(
  before: QueryResult,
  after: QueryResult,
  keyColumns: string[]
): CompareOutput {
  const bIdx = new Map(before.columns.map((c, i) => [norm(c), i] as const));
  const aIdx = new Map(after.columns.map((c, i) => [norm(c), i] as const));
  const columns = [...after.columns, ...before.columns.filter((c) => !aIdx.has(norm(c)))];
  const onlyBefore = before.columns.filter((c) => !aIdx.has(norm(c)));
  const onlyAfter = after.columns.filter((c) => !bIdx.has(norm(c)));

  const pick = (row: (string | null)[], idx: Map<string, number>) =>
    columns.map((c) => {
      const i = idx.get(norm(c));
      return i === undefined ? null : row[i] ?? null;
    });
  // 片方にしか無い列は「変更」と見なさない
  const comparable = columns.map((c) => bIdx.has(norm(c)) && aIdx.has(norm(c)));

  const diffOf = (b: (string | null)[], a: (string | null)[]): DiffRow => {
    const changedCols: number[] = [];
    for (let c = 0; c < columns.length; c++) {
      if (comparable[c] && (b[c] ?? null) !== (a[c] ?? null)) changedCols.push(c);
    }
    return { kind: changedCols.length ? "changed" : "same", before: b, after: a, changedCols };
  };

  const rows: DiffRow[] = [];
  let duplicateKeys = 0;
  const keys = keyColumns.filter((k) => bIdx.has(norm(k)) && aIdx.has(norm(k)));

  if (keys.length === 0) {
    const n = Math.max(before.rows.length, after.rows.length);
    for (let i = 0; i < n; i++) {
      const b = before.rows[i];
      const a = after.rows[i];
      if (b && !a) rows.push({ kind: "deleted", before: pick(b, bIdx), after: null, changedCols: [] });
      else if (!b && a) rows.push({ kind: "added", before: null, after: pick(a, aIdx), changedCols: [] });
      else if (b && a) rows.push(diffOf(pick(b, bIdx), pick(a, aIdx)));
    }
  } else {
    const keyOf = (row: (string | null)[], idx: Map<string, number>) =>
      JSON.stringify(keys.map((k) => row[idx.get(norm(k))!] ?? null));
    // 同じキーが複数ある行は、出てきた順に 1 対 1 で対応付ける
    const beforeByKey = new Map<string, (string | null)[][]>();
    for (const r of before.rows) {
      const k = keyOf(r, bIdx);
      const list = beforeByKey.get(k);
      if (list) {
        list.push(r);
        duplicateKeys++;
      } else beforeByKey.set(k, [r]);
    }
    for (const a of after.rows) {
      const k = keyOf(a, aIdx);
      const list = beforeByKey.get(k);
      const b = list?.shift();
      if (list && list.length === 0) beforeByKey.delete(k);
      rows.push(b ? diffOf(pick(b, bIdx), pick(a, aIdx)) : { kind: "added", before: null, after: pick(a, aIdx), changedCols: [] });
    }
    for (const rest of beforeByKey.values()) {
      for (const b of rest) rows.push({ kind: "deleted", before: pick(b, bIdx), after: null, changedCols: [] });
    }
  }

  const counts: Record<DiffKind, number> = { same: 0, added: 0, deleted: 0, changed: 0 };
  for (const r of rows) counts[r.kind]++;
  return { columns, onlyBefore, onlyAfter, rows, counts, duplicateKeys };
}

/**
 * 比較のキーにする列の初期値。主キーが分かればそれ、無ければ "id" や "〜_id" で始まる先頭列、
 * どちらも無ければ空（行の順番で比較）。
 */
export function guessKeyColumns(columns: string[], primaryKeys: string[]): string[] {
  const lower = new Set(columns.map(norm));
  const pk = primaryKeys.filter((k) => lower.has(norm(k)));
  if (pk.length > 0) return pk;
  const first = columns[0];
  if (first && /^id$|_id$/i.test(first)) return [first];
  return [];
}
