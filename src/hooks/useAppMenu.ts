import { useEffect } from "react";
import { api } from "../api";
import { useLatestRef } from "./useLatestRef";

/** ネイティブメニュー（macOS のメニューバー等）から届くアクションID */
export type AppMenuActionId =
  | "new_sql"
  | "open_sql"
  | "batch_run_files"
  | "save_sql"
  | "import_table_data"
  | "open_conn"
  | "import_conn"
  | "export_conn"
  | "search_tables"
  | "toggle_tree"
  | "open_er"
  | "theme_system"
  | "theme_light"
  | "theme_dark"
  | "theme_kiri"
  | "check_updates"
  | "open_settings"
  | "open_snippets"
  | "save_snippet";

export type AppMenuActions = Record<AppMenuActionId, () => void>;

/**
 * ネイティブメニューのクリックを購読して対応する処理を呼ぶ。
 * 購読は一度だけ行い、actions は useLatestRef で常に最新のものを使う。
 */
export function useAppMenu(actions: AppMenuActions) {
  const actionsRef = useLatestRef(actions);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    api
      .onAppMenu((actionId) => {
        const fn = actionsRef.current[actionId as AppMenuActionId];
        fn?.();
      })
      .then((u) => {
        unlisten = u;
      })
      .catch(() => {});
    return () => {
      unlisten?.();
    };
  }, [actionsRef]);
}
