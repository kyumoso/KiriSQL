/**
 * テーブルデータ表示の WHERE 絞り込み欄の履歴（テーブルごと）。
 * localStorage kirisql.whereHistory に { "接続ID|スキーマ.テーブル": [新しい順の条件...] } で保存する。
 */
const KEY = "kirisql.whereHistory";
const MAX_PER_TABLE = 20;
const MAX_TABLES = 300;

type Store = Record<string, string[]>;

function readStore(): Store {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Store) : {};
  } catch {
    return {};
  }
}

function writeStore(store: Store) {
  try {
    localStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    /* 容量超過などは無視（履歴が残らないだけ） */
  }
}

export function whereHistoryKey(profileId: string, schema: string, table: string): string {
  return `${profileId}|${schema}.${table}`;
}

export function loadWhereHistory(key: string): string[] {
  const list = readStore()[key];
  return Array.isArray(list) ? list.filter((s) => typeof s === "string") : [];
}

/** 条件を履歴の先頭に入れる（同じ条件は先頭へ移動）。更新後の一覧を返す */
export function pushWhereHistory(key: string, cond: string): string[] {
  const c = cond.trim();
  if (!c) return loadWhereHistory(key);
  const store = readStore();
  const next = [c, ...(store[key] ?? []).filter((s) => s !== c)].slice(0, MAX_PER_TABLE);
  // 最近使ったテーブルが後ろに来るよう入れ直す。古いテーブルから捨てる
  delete store[key];
  store[key] = next;
  const keys = Object.keys(store);
  for (let i = 0; i < keys.length - MAX_TABLES; i++) delete store[keys[i]];
  writeStore(store);
  return next;
}

export function removeWhereHistory(key: string, cond: string): string[] {
  const store = readStore();
  const next = (store[key] ?? []).filter((s) => s !== cond);
  if (next.length) store[key] = next;
  else delete store[key];
  writeStore(store);
  return next;
}
