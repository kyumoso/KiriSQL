import { useCallback, useEffect, useRef, useState } from "react";
import type React from "react";
import { folderOf } from "../connectionFolders";
import type { ConnectionProfile } from "../types";

/**
 * 接続一覧のドラッグ&ドロップ（並べ替え・フォルダ間の移動）。
 *
 * HTML5 の draggable / drop は使わない。Tauri のウィンドウはファイルのドロップ（.kiri の読み込み）を
 * 受け取るためにネイティブのドラッグ処理を有効にしており、そのままだと WebView 内の HTML5 の
 * drop イベントが届かないことがある（macOS / Windows）。そこでポインターイベントだけで動かす。
 *
 * ドロップ先は data 属性で印を付けた要素で、ポインターの下にある要素から探す：
 * - data-kdrop="conn" data-conn-id="…" … 接続行（行の上半分なら直前、下半分なら直後）
 * - data-kdrop="conn-after" … 接続の下に開いた中身（その接続の直後）
 * - data-kdrop="folder" data-folder="…" … フォルダ行・空のフォルダ（そのフォルダの末尾）
 * - data-kdrop="root" … 一覧の空いているところ（フォルダの外の末尾）
 * スクロールする入れ物には data-kdrop-scroll を付けると、端に近づけたとき自動でスクロールする。
 */

export type ConnDropTarget =
  | { kind: "conn"; id: string; folder: string; pos: "before" | "after" }
  | { kind: "folder"; folder: string }
  | { kind: "root" };

export interface ConnDragState {
  id: string;
  label: string;
  x: number;
  y: number;
  target: ConnDropTarget | null;
}

/** ポインターをこれだけ動かしたらドラッグを始める（クリックと区別する） */
const START_DISTANCE = 4;
const AUTOSCROLL_EDGE = 28;

/** ドロップ先を「移動先フォルダ・どの接続の直前か」に直す（null = フォルダの末尾） */
export function resolveConnDrop(
  display: ConnectionProfile[],
  dragId: string,
  target: ConnDropTarget
): { folder: string; beforeId: string | null } | null {
  if (target.kind === "root") return { folder: "", beforeId: null };
  if (target.kind === "folder") return { folder: target.folder, beforeId: null };
  if (target.id === dragId) return null;
  const same = display.filter((p) => folderOf(p) === target.folder && p.id !== dragId);
  const idx = same.findIndex((p) => p.id === target.id);
  if (idx < 0) return null;
  if (target.pos === "before") return { folder: target.folder, beforeId: target.id };
  return { folder: target.folder, beforeId: same[idx + 1]?.id ?? null };
}

/** 動かしても位置が変わらないドロップか */
export function isNoopDrop(
  display: ConnectionProfile[],
  dragId: string,
  drop: { folder: string; beforeId: string | null }
): boolean {
  const item = display.find((p) => p.id === dragId);
  if (!item || folderOf(item) !== drop.folder) return false;
  const same = display.filter((p) => folderOf(p) === drop.folder);
  const next = same[same.findIndex((p) => p.id === dragId) + 1];
  return (next?.id ?? null) === drop.beforeId;
}

function findTarget(x: number, y: number): ConnDropTarget | null {
  const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-kdrop]");
  if (!el) return null;
  const kind = el.dataset.kdrop;
  if (kind === "root") return { kind: "root" };
  if (kind === "folder") return { kind: "folder", folder: el.dataset.folder ?? "" };
  if (kind === "conn-after" && el.dataset.connId) {
    return { kind: "conn", id: el.dataset.connId, folder: el.dataset.folder ?? "", pos: "after" };
  }
  if (kind === "conn" && el.dataset.connId) {
    const r = el.getBoundingClientRect();
    return {
      kind: "conn",
      id: el.dataset.connId,
      folder: el.dataset.folder ?? "",
      pos: y < r.top + r.height / 2 ? "before" : "after",
    };
  }
  return null;
}

function autoScroll(x: number, y: number) {
  const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-kdrop-scroll]");
  if (!el) return;
  const r = el.getBoundingClientRect();
  if (y < r.top + AUTOSCROLL_EDGE) el.scrollTop -= Math.ceil((r.top + AUTOSCROLL_EDGE - y) / 3);
  else if (y > r.bottom - AUTOSCROLL_EDGE) el.scrollTop += Math.ceil((y - (r.bottom - AUTOSCROLL_EDGE)) / 3);
}

/**
 * @param getDisplay 画面に並んでいる順の接続一覧（ドロップした時点のものを使う）
 * @param onMove 移動先が決まったときに呼ばれる（位置が変わらないときは呼ばれない）
 */
export function useConnectionDrag(
  getDisplay: () => ConnectionProfile[],
  onMove: (id: string, folder: string, beforeId: string | null) => void
) {
  const [drag, setDrag] = useState<ConnDragState | null>(null);
  const cbRef = useRef({ getDisplay, onMove });
  cbRef.current = { getDisplay, onMove };
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => cleanupRef.current?.(), []);

  const begin = useCallback((e: React.PointerEvent, id: string, label: string) => {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
    // ボタンや入力欄の上で押したときはドラッグにしない
    if ((e.target as HTMLElement).closest("button, input, select, textarea, a")) return;
    cleanupRef.current?.();
    const sx = e.clientX;
    const sy = e.clientY;
    let started = false;
    let last: ConnDragState | null = null;

    const update = (x: number, y: number) => {
      last = { id, label, x, y, target: findTarget(x, y) };
      setDrag(last);
    };
    const onPointerMove = (ev: PointerEvent) => {
      if (!started) {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < START_DISTANCE) return;
        started = true;
        document.body.classList.add("kiri-dragging");
        window.getSelection()?.removeAllRanges();
      }
      ev.preventDefault();
      autoScroll(ev.clientX, ev.clientY);
      update(ev.clientX, ev.clientY);
    };
    const finish = (commit: boolean) => {
      const state = last;
      cleanup();
      if (!started) return;
      // ドラッグの直後に起きる click（選択・フォルダの開閉）は無視する
      const swallow = (ev: MouseEvent) => {
        ev.stopPropagation();
        ev.preventDefault();
      };
      window.addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
      if (!commit || !state?.target) return;
      const display = cbRef.current.getDisplay();
      const drop = resolveConnDrop(display, id, state.target);
      if (!drop || isNoopDrop(display, id, drop)) return;
      cbRef.current.onMove(id, drop.folder, drop.beforeId);
    };
    const onPointerUp = () => finish(true);
    const onCancel = () => finish(false);
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && started) {
        ev.preventDefault();
        ev.stopPropagation();
        finish(false);
      }
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
      window.removeEventListener("keydown", onKeyDown, true);
      document.body.classList.remove("kiri-dragging");
      cleanupRef.current = null;
      setDrag(null);
    };
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onCancel);
    window.addEventListener("keydown", onKeyDown, true);
    cleanupRef.current = cleanup;
  }, []);

  /** 接続行に付ける属性とハンドラ */
  const connProps = useCallback(
    (p: ConnectionProfile, label?: string) => ({
      "data-kdrop": "conn",
      "data-conn-id": p.id,
      "data-folder": folderOf(p),
      onPointerDown: (e: React.PointerEvent) => begin(e, p.id, label ?? (p.name || "(無題)")),
    }),
    [begin]
  );

  /** この接続の行に出す印（"before" / "after" の線、ドラッグ中の行） */
  const connMark = (id: string): { dragging: boolean; drop: "before" | "after" | null } => {
    if (!drag) return { dragging: false, drop: null };
    const t = drag.target;
    const drop = t?.kind === "conn" && t.id === id && id !== drag.id ? t.pos : null;
    return { dragging: drag.id === id, drop };
  };

  const isFolderTarget = (folder: string) => drag?.target?.kind === "folder" && drag.target.folder === folder;
  const isRootTarget = drag?.target?.kind === "root";

  return { drag, connProps, connMark, isFolderTarget, isRootTarget };
}
