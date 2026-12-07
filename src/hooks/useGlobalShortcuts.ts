import { useEffect } from "react";
import { useLatestRef } from "./useLatestRef";

interface GlobalShortcutHandlers {
  /** ⌘P / Ctrl+P */
  onOpenTableSearch: () => void;
  /** F12 */
  onToggleSidebar: () => void;
  /** F1 */
  onOpenHelp: () => void;
  /** Esc */
  onEscape: () => void;
  /** Esc・ポップアップ外のクリック・ウィンドウのフォーカス喪失 */
  onClosePopups: () => void;
}

/** ポップアップの「内側」とみなす要素。ここをクリックしても閉じない */
const POPUP_SELECTOR =
  ".dropdown-anchor, .split-run-wrap, .a5-conn-bar-wrap, .status-delim-wrap, .ctx-menu, .popup-menu";

/**
 * アプリ全体のキーボードショートカットと、ポップアップを外側クリックで閉じる処理。
 * リスナーは一度だけ登録し、ハンドラは useLatestRef 経由で常に最新のものを呼ぶ。
 */
export function useGlobalShortcuts(handlers: GlobalShortcutHandlers) {
  const handlersRef = useLatestRef(handlers);

  useEffect(() => {
    const h = () => handlersRef.current;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        h().onClosePopups();
        h().onOpenTableSearch();
      } else if (e.key === "F12") {
        e.preventDefault();
        h().onToggleSidebar();
      } else if (e.key === "F1") {
        e.preventDefault();
        h().onOpenHelp();
      } else if (e.key === "Escape") {
        h().onClosePopups();
        h().onEscape();
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target;
      if (!(target instanceof Element) || !target.closest(POPUP_SELECTOR)) {
        h().onClosePopups();
      }
    };
    const onBlur = () => h().onClosePopups();
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [handlersRef]);
}
