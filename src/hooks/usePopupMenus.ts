import { useCallback, useState } from "react";
import type { TableMeta } from "../types";

/** 画面上のドロップダウンメニュー */
export type PopupMenuId = "doc" | "more" | "tools" | "editorMore" | "connDrop" | "runDrop" | "delim";

export interface TableContextMenuState {
  x: number;
  y: number;
  profileId: string;
  table: TableMeta;
}

/**
 * ドロップダウンメニューと右クリックメニューの開閉状態。
 * ドロップダウンは同時に1つだけ開く。
 */
export function usePopupMenus() {
  const [openMenu, setOpenMenu] = useState<PopupMenuId | null>(null);
  const [ctxMenu, setCtxMenu] = useState<TableContextMenuState | null>(null);

  const toggleMenu = useCallback(
    (id: PopupMenuId) => setOpenMenu((cur) => (cur === id ? null : id)),
    []
  );
  const closeMenu = useCallback(() => setOpenMenu(null), []);
  const closeAll = useCallback(() => {
    setOpenMenu(null);
    setCtxMenu(null);
  }, []);

  return { openMenu, toggleMenu, closeMenu, ctxMenu, setCtxMenu, closeAll };
}
