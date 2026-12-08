import { useSyncExternalStore } from "react";

/**
 * SQL 実行結果の取得上限（件数）。0 は「上限なし」。
 * アプリ全体で共通の設定として localStorage に保存し、SQL 実行時に Rust へ渡す。
 */
export const DEFAULT_RESULT_ROW_LIMIT = 10_000;
export const RESULT_ROW_LIMIT_CHOICES: number[] = [1_000, 10_000, 50_000, 100_000, 0];

const KEY = "kirisql.resultRowLimit";
const listeners = new Set<() => void>();

function read(): number {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw == null) return DEFAULT_RESULT_ROW_LIMIT;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : DEFAULT_RESULT_ROW_LIMIT;
  } catch {
    return DEFAULT_RESULT_ROW_LIMIT;
  }
}

let current = read();

export function getResultRowLimit(): number {
  return current;
}

export function setResultRowLimit(limit: number) {
  current = limit;
  try {
    localStorage.setItem(KEY, String(limit));
  } catch {
    /* 保存できなくてもこのセッション中は有効 */
  }
  listeners.forEach((l) => l());
}

export function formatResultRowLimit(limit: number): string {
  return limit === 0 ? "上限なし" : `${limit.toLocaleString("ja-JP")}件`;
}

export function useResultRowLimit(): [number, (limit: number) => void] {
  const value = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    getResultRowLimit
  );
  return [value, setResultRowLimit];
}
