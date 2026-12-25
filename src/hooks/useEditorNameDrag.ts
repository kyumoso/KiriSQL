import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type React from "react";
import type { EditorDropPoint, SqlEditorHandle } from "../components/SqlEditorPane";

/**
 * DBツリーのテーブル名・カラム名を、SQLエディターへドラッグして差し込む。
 * HTML5 の drop は Tauri では届かないため、接続の並べ替え (useConnectionDrag) と同じくポインターイベントで動かす。
 */

export interface NameDragState {
  label: string;
  x: number;
  y: number;
  /** エディターの上にいるときの、差し込む位置 */
  point: EditorDropPoint | null;
}

/** ポインターをこれだけ動かしたらドラッグを始める（クリックと区別する） */
const START_DISTANCE = 5;

export type NameDropHandler = (point: EditorDropPoint, x: number, y: number) => void;
export type BeginNameDrag = (e: React.PointerEvent, label: string, onDrop: NameDropHandler) => void;

export function useEditorNameDrag(editorRef: RefObject<SqlEditorHandle | null>) {
  const [drag, setDrag] = useState<NameDragState | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => cleanupRef.current?.(), []);

  const begin = useCallback<BeginNameDrag>(
    (e, label, onDrop) => {
      if (e.button !== 0 || e.ctrlKey || e.metaKey) return;
      cleanupRef.current?.();
      const sx = e.clientX;
      const sy = e.clientY;
      let last: NameDragState | null = null;

      const onMove = (ev: PointerEvent) => {
        if (!last) {
          if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < START_DISTANCE) return;
          document.body.classList.add("kiri-dragging");
          window.getSelection()?.removeAllRanges();
        }
        ev.preventDefault();
        last = {
          label,
          x: ev.clientX,
          y: ev.clientY,
          point: editorRef.current?.dropPointAt(ev.clientX, ev.clientY) ?? null,
        };
        setDrag(last);
      };
      const finish = (commit: boolean) => {
        const state = last;
        cleanup();
        if (!state) return;
        // ドラッグの直後に起きる click（テーブルの選択）は無視する
        const swallow = (ev: MouseEvent) => {
          ev.stopPropagation();
          ev.preventDefault();
        };
        window.addEventListener("click", swallow, { capture: true, once: true });
        setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
        if (commit && state.point) onDrop(state.point, state.x, state.y);
      };
      const onUp = () => finish(true);
      const onCancel = () => finish(false);
      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key !== "Escape" || !last) return;
        ev.preventDefault();
        ev.stopPropagation();
        finish(false);
      };
      const cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("blur", onCancel);
        window.removeEventListener("keydown", onKeyDown, true);
        document.body.classList.remove("kiri-dragging");
        cleanupRef.current = null;
        setDrag(null);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("blur", onCancel);
      window.addEventListener("keydown", onKeyDown, true);
      cleanupRef.current = cleanup;
    },
    [editorRef]
  );

  return { drag, begin };
}
