/**
 * テーブル間データ差分の型。
 * 取得・比較・同期SQLの生成は Rust 側 (src-tauri/src/data_diff.rs) で行い、
 * 画面には表示する先頭の差分と件数だけが届く（両テーブルの全行を画面側へ送らないため）。
 */

/** 画面の一覧・同期SQL欄に表示する件数の上限（コピー・反映は Rust 側に残した全件を使う） */
export const DIFF_DISPLAY_LIMIT = 5_000;

export type Row = (string | null)[];

export interface DiffEntry {
  kind: "added" | "deleted" | "changed";
  key: string;
  srcRow: Row | null;
  tgtRow: Row | null;
  /** 値が違う列の番号 */
  changedCols: number[];
}

export interface DataDiffRequest {
  profileId: string;
  jobId: string;
  /** クォート済みの比較元テーブル名 */
  qSrc: string;
  /** クォート済みの比較先テーブル名（同期SQLの対象） */
  qTgt: string;
  /** 比較元テーブルの主キー列名 */
  pkCols: string[];
  /** 0 行の結果には列名が付かないことがあるので、テーブル定義の列名で補う */
  srcColumns: string[];
  tgtColumns: string[];
  displayLimit: number;
}

export interface DataDiffResponse {
  columns: string[];
  diffs: DiffEntry[];
  stmtsPreview: string[];
  totalDiffs: number;
  added: number;
  changed: number;
  deleted: number;
  srcRows: number;
  tgtRows: number;
  diffId: string;
}

export interface DataDiffProgress {
  jobId: string;
  phase: "fetch" | "compare";
  srcDone: number;
  srcTotal: number | null;
  tgtDone: number;
  tgtTotal: number | null;
}
