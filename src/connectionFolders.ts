import { useSyncExternalStore } from "react";
import type { ConnectionProfile } from "./types";

/**
 * 接続一覧のフォルダ分け。
 *
 * どの接続がどのフォルダに入るかは接続設定の folder 項目（profiles.json と .kiri に保存）で決める。
 * フォルダの並び順・中身が空のフォルダ・折りたたみ状態は、この端末だけの表示設定として localStorage に置く。
 * フォルダは1階層だけ（フォルダの中にフォルダは作らない）。
 */

const ORDER_KEY = "kirisql.connectionFolders";
const COLLAPSED_KEY = "kirisql.connectionFoldersCollapsed";
/** フォルダ名の最大文字数（.kiri の読み込み上限よりずっと短くしておく） */
export const MAX_FOLDER_NAME = 60;

/** 接続のフォルダ名（前後の空白を除く。空ならフォルダなし） */
export const folderOf = (p: ConnectionProfile): string => (p.folder ?? "").trim();

/** 入力されたフォルダ名を整える（改行・前後の空白を除き、長すぎる分は切る） */
export function normalizeFolderName(name: string): string {
  return name.replace(/[\r\n\t]+/g, " ").trim().slice(0, MAX_FOLDER_NAME);
}

export interface FolderGroup {
  name: string;
  profiles: ConnectionProfile[];
}

/** 表示順のフォルダ名一覧：保存してある順 → 接続にだけあるフォルダを出てきた順 */
export function orderedFolderNames(profiles: ConnectionProfile[], order: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (n: string) => {
    if (n && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  };
  order.forEach((n) => push(n.trim()));
  profiles.forEach((p) => push(folderOf(p)));
  return out;
}

/**
 * 接続をフォルダごとにまとめる。フォルダ内の並びは接続一覧の順のまま。
 * フォルダ（空のフォルダも含む）を先に、フォルダに入っていない接続を後に並べる。
 */
export function groupProfilesByFolder(
  profiles: ConnectionProfile[],
  order: string[]
): { folders: FolderGroup[]; ungrouped: ConnectionProfile[] } {
  const folders = orderedFolderNames(profiles, order).map((name) => ({
    name,
    profiles: [] as ConnectionProfile[],
  }));
  const byName = new Map(folders.map((f) => [f.name, f]));
  const ungrouped: ConnectionProfile[] = [];
  for (const p of profiles) {
    const f = byName.get(folderOf(p));
    if (f) f.profiles.push(p);
    else ungrouped.push(p);
  }
  return { folders, ungrouped };
}

/** 画面に並ぶ順（フォルダ順 → フォルダなし）に並べ替えた接続一覧 */
export function flattenByFolder(profiles: ConnectionProfile[], order: string[]): ConnectionProfile[] {
  const { folders, ungrouped } = groupProfilesByFolder(profiles, order);
  return [...folders.flatMap((f) => f.profiles), ...ungrouped];
}

/**
 * 接続を別のフォルダへ移す（"" でフォルダから出す）。
 * beforeId を渡すとその接続の直前へ、渡さなければ移動先フォルダの末尾へ置く。元の配列は変更しない。
 */
export function moveProfileToFolder(
  profiles: ConnectionProfile[],
  id: string,
  folder: string,
  beforeId?: string | null
): ConnectionProfile[] {
  const item = profiles.find((p) => p.id === id);
  if (!item || id === beforeId) return profiles;
  const moved: ConnectionProfile = { ...item, folder };
  const rest = profiles.filter((p) => p.id !== id);
  let idx = beforeId ? rest.findIndex((p) => p.id === beforeId) : -1;
  if (idx < 0) {
    // 移動先フォルダの最後の接続の後ろ（フォルダが空なら一覧の末尾）
    let last = -1;
    rest.forEach((p, i) => {
      if (folderOf(p) === folder) last = i;
    });
    idx = last >= 0 ? last + 1 : rest.length;
  }
  return [...rest.slice(0, idx), moved, ...rest.slice(idx)];
}

/** フォルダ名を変える。同じ名前のフォルダが既にあれば、そのフォルダにまとめる */
export function renameFolderInProfiles(
  profiles: ConnectionProfile[],
  from: string,
  to: string
): ConnectionProfile[] {
  return profiles.map((p) => (folderOf(p) === from ? { ...p, folder: to } : p));
}

/** フォルダをなくす（中の接続は消さずにフォルダの外へ出す） */
export function removeFolderFromProfiles(profiles: ConnectionProfile[], name: string): ConnectionProfile[] {
  return profiles.map((p) => (folderOf(p) === name ? { ...p, folder: "" } : p));
}

/** 並び順の一覧の中でフォルダ名を置き換える（置き換え先が既にあれば重複を除く） */
export function renameInOrder(order: string[], from: string, to: string): string[] {
  const out: string[] = [];
  for (const n of order) {
    const v = n === from ? to : n;
    if (v && !out.includes(v)) out.push(v);
  }
  if (!out.includes(to) && to) out.push(to);
  return out;
}

/** 「新しいフォルダ」「新しいフォルダ (2)」… のうち使われていない名前 */
export function nextFolderName(existing: string[], base = "新しいフォルダ"): string {
  if (!existing.includes(base)) return base;
  for (let n = 2; ; n++) {
    const c = `${base} (${n})`;
    if (!existing.includes(c)) return c;
  }
}

// ---------------------------------------------------------------- 表示設定 (localStorage)

function readList(key: string): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

let folderOrder = readList(ORDER_KEY);
let collapsedFolders = readList(COLLAPSED_KEY);
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function getFolderOrder(): string[] {
  return folderOrder;
}

/** フォルダの並び順（空のフォルダを含む）を保存する */
export function setFolderOrder(next: string[]) {
  folderOrder = [...new Set(next.map((n) => n.trim()).filter(Boolean))];
  localStorage.setItem(ORDER_KEY, JSON.stringify(folderOrder));
  notify();
}

function setCollapsed(next: string[]) {
  collapsedFolders = next;
  localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next));
  notify();
}

export function toggleFolderCollapsed(name: string) {
  setCollapsed(
    collapsedFolders.includes(name) ? collapsedFolders.filter((n) => n !== name) : [...collapsedFolders, name]
  );
}

/** 名前を変えたフォルダの折りたたみ状態を引き継ぐ */
export function renameCollapsed(from: string, to: string) {
  if (collapsedFolders.includes(from)) setCollapsed(renameInOrder(collapsedFolders, from, to));
}

/** フォルダの並び順と折りたたみ状態（変わると再描画される） */
export function useFolderView(): { order: string[]; collapsed: string[] } {
  const order = useSyncExternalStore(subscribe, () => folderOrder);
  const collapsed = useSyncExternalStore(subscribe, () => collapsedFolders);
  return { order, collapsed };
}
