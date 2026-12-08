import { escapeSqlStringLiteral, quoteIdent } from "./excelClipboard";
import type { DbEngine } from "./types";

/** データ差分で 1 回に取得する行数（大きいテーブルはこの件数ずつ分割して取得する） */
export const DIFF_CHUNK_ROWS = 10_000;
/** 画面の一覧・同期SQL欄に表示する件数の上限（コピー・反映は全件） */
export const DIFF_DISPLAY_LIMIT = 5_000;

export type Row = (string | null)[];

export interface DiffEntry {
  kind: "added" | "deleted" | "changed";
  key: string;
  srcRow: Row | null;
  tgtRow: Row | null;
  changedCols: Set<number>;
}

export interface DiffSide {
  columns: string[];
  rows: Row[];
  truncated?: boolean;
}

export type DataDiffResult =
  | { ok: true; columns: string[]; diffs: DiffEntry[]; stmts: string[] }
  | { ok: false; error: string };

/**
 * 比較元（正）と比較先の行を主キーで突き合わせ、差分と比較先を比較元にそろえる同期SQLを作る。
 * 行の対応が確実に取れないとき（主キーなし・件数超過・列不足・キー重複）は、
 * 誤った UPDATE / DELETE を出さないよう比較そのものをエラーにする。
 */
export function computeDataDiff(params: {
  src: DiffSide;
  tgt: DiffSide;
  /** 比較元テーブルの主キー列名 */
  pkCols: string[];
  engine: DbEngine;
  /** 同期SQLの対象（比較先）のクォート済みテーブル名 */
  qTgt: string;
  /** これを超える行数は比較しない（省略時は無制限） */
  maxRows?: number;
}): DataDiffResult {
  const { src, tgt, pkCols, engine, qTgt } = params;
  const maxRows = params.maxRows ?? Number.POSITIVE_INFINITY;
  if (pkCols.length === 0) {
    return { ok: false, error: "比較元に主キーがないため比較できません（行の対応が取れず、誤った同期SQLになるため）。" };
  }
  // 一部の行しか取れていないと、取れなかった行を「削除」と誤判定してしまう
  if (src.truncated || tgt.truncated) {
    return { ok: false, error: "全件を取得できなかったため比較できません。" };
  }
  if (src.rows.length > maxRows || tgt.rows.length > maxRows) {
    return {
      ok: false,
      error: `行数が ${maxRows.toLocaleString("ja-JP")} 件を超えるテーブルは比較できません。`,
    };
  }
  const cols = src.columns;

  // 比較先の列を比較元の列名に合わせて並べ直す（列順が違うテーブルでも正しく比べるため）
  const tgtIdxByName = new Map(tgt.columns.map((c, i) => [c.toLowerCase(), i]));
  const tgtColIdx = cols.map((c) => tgtIdxByName.get(c.toLowerCase()));
  const missing = cols.filter((_, i) => tgtColIdx[i] === undefined);
  if (missing.length > 0) {
    return { ok: false, error: `比較先に無い列があるため比較できません: ${missing.join(", ")}` };
  }
  const tgtRows: Row[] = tgt.rows.map((r) => tgtColIdx.map((ti) => r[ti!] ?? null));

  const keyIndices = pkCols.map((pk) => cols.findIndex((c) => c.toLowerCase() === pk.toLowerCase()));
  if (keyIndices.some((i) => i < 0)) {
    return { ok: false, error: "主キー列が取得結果に見つからないため比較できません。" };
  }
  // NULL と文字列 "<NULL>" などが同じキーにならないよう JSON で区切る
  const rowKey = (r: Row) => JSON.stringify(keyIndices.map((i) => r[i] ?? null));

  const srcMap = new Map<string, Row>();
  src.rows.forEach((r) => srcMap.set(rowKey(r), r));
  const tgtMap = new Map<string, Row>();
  tgtRows.forEach((r) => tgtMap.set(rowKey(r), r));
  if (srcMap.size !== src.rows.length || tgtMap.size !== tgtRows.length) {
    return {
      ok: false,
      error: "主キーが重複している行があるため比較できません（比較元の主キーが比較先で一意でない可能性があります）。",
    };
  }

  const diffs: DiffEntry[] = [];
  const stmts: string[] = [];
  const lit = (v: string | null) => (v === null ? "NULL" : escapeSqlStringLiteral(v, engine));
  const qCols = cols.map((c) => quoteIdent(c, engine)).join(", ");
  const whereKey = (r: Row) =>
    keyIndices
      .map((ki) =>
        r[ki] === null
          ? `${quoteIdent(cols[ki], engine)} IS NULL`
          : `${quoteIdent(cols[ki], engine)} = ${lit(r[ki] ?? null)}`
      )
      .join(" AND ");

  for (const [k, sRow] of srcMap.entries()) {
    const tRow = tgtMap.get(k);
    if (!tRow) {
      diffs.push({ kind: "added", key: k, srcRow: sRow, tgtRow: null, changedCols: new Set() });
      const vals = cols.map((_, ci) => lit(sRow[ci] ?? null)).join(", ");
      stmts.push(`INSERT INTO ${qTgt} (${qCols}) VALUES (${vals});`);
    } else {
      const chg = new Set<number>();
      cols.forEach((_, ci) => {
        if ((sRow[ci] ?? null) !== (tRow[ci] ?? null)) chg.add(ci);
      });
      if (chg.size > 0) {
        diffs.push({ kind: "changed", key: k, srcRow: sRow, tgtRow: tRow, changedCols: chg });
        const sets = Array.from(chg)
          .map((ci) => `${quoteIdent(cols[ci], engine)} = ${lit(sRow[ci] ?? null)}`)
          .join(", ");
        stmts.push(`UPDATE ${qTgt} SET ${sets} WHERE ${whereKey(tRow)};`);
      }
    }
  }
  for (const [k, tRow] of tgtMap.entries()) {
    if (!srcMap.has(k)) {
      diffs.push({ kind: "deleted", key: k, srcRow: null, tgtRow: tRow, changedCols: new Set() });
      stmts.push(`DELETE FROM ${qTgt} WHERE ${whereKey(tRow)};`);
    }
  }
  return { ok: true, columns: cols, diffs, stmts };
}

/** 主キー順に OFFSET で 1 ページ分を取る SELECT（主キー順なのでページ間で行が重複・欠落しない） */
export function buildPagedSelect(qTbl: string, quotedPkCols: string[], limit: number, offset: number): string {
  return `SELECT * FROM ${qTbl} ORDER BY ${quotedPkCols.join(", ")} LIMIT ${limit} OFFSET ${offset};`;
}

export class DiffCancelled extends Error {
  constructor() {
    super("中止しました");
  }
}

/**
 * テーブル全件を chunk 件ずつ分割して取得する。
 * fetchPage は (offset, limit) の行を返す。返った行数が limit 未満になったら最後のページとみなす。
 * isCancelled が true を返したら DiffCancelled を投げて止める。
 */
export async function fetchAllInChunks(params: {
  fetchPage: (offset: number, limit: number) => Promise<DiffSide>;
  chunk?: number;
  onProgress?: (fetched: number) => void;
  isCancelled?: () => boolean;
}): Promise<DiffSide> {
  const chunk = params.chunk ?? DIFF_CHUNK_ROWS;
  let columns: string[] | null = null;
  const rows: Row[] = [];
  for (let offset = 0; ; offset += chunk) {
    if (params.isCancelled?.()) throw new DiffCancelled();
    const page = await params.fetchPage(offset, chunk);
    if (params.isCancelled?.()) throw new DiffCancelled();
    if (page.truncated || page.rows.length > chunk) {
      throw new Error("分割取得の途中で行が打ち切られました。");
    }
    if (columns === null) columns = page.columns;
    for (const r of page.rows) rows.push(r);
    params.onProgress?.(rows.length);
    if (page.rows.length < chunk) break;
  }
  return { columns: columns ?? [], rows };
}
