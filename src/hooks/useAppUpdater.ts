import { useCallback, useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { useSetStatus } from "../context/StatusContext";
import { describeUpdateError } from "../updateError";

/** アップデート確認ダイアログの表示内容 */
export type UpdateDialogState =
  | { kind: "checking" }
  | { kind: "latest"; currentVersion: string | null }
  | { kind: "available"; version: string; currentVersion: string | null }
  | { kind: "downloading"; version: string; percent: number | null }
  | { kind: "error"; message: string };

async function safeGetVersion(): Promise<string | null> {
  try {
    return await getVersion();
  } catch {
    return null;
  }
}

/**
 * アプリのアップデート確認。
 * 起動 3.5 秒後に黙って確認し、新しいバージョンがあるときだけダイアログを出す。
 * 手動確認（メニュー）では「最新です」も含めて結果をダイアログで出す。
 */
export function useAppUpdater() {
  const setStatus = useSetStatus();
  const [dialog, setDialog] = useState<UpdateDialogState | null>(null);
  const pendingUpdate = useRef<Update | null>(null);

  const checkForUpdates = useCallback(async (silent = false) => {
    if (!silent) setDialog({ kind: "checking" });
    try {
      const [update, currentVersion] = await Promise.all([check(), safeGetVersion()]);
      if (!update?.available) {
        pendingUpdate.current = null;
        if (!silent) setDialog({ kind: "latest", currentVersion });
        return;
      }
      pendingUpdate.current = update;
      setDialog({ kind: "available", version: update.version, currentVersion });
    } catch (e) {
      console.warn("[updater] update check failed:", e);
      if (!silent) setDialog({ kind: "error", message: describeUpdateError(e) });
    }
  }, []);

  const installUpdate = useCallback(async () => {
    const update = pendingUpdate.current;
    if (!update) return;
    const version = update.version;
    let downloaded = 0;
    let total = 0;
    setDialog({ kind: "downloading", version, percent: null });
    try {
      // Windows はインストール中にアプリが終了するので、先にウィンドウ位置を保存しておく
      await invoke("save_window_state_now").catch(() => undefined);
      await update.downloadAndInstall((event) => {
        if (event.event === "Started") {
          total = event.data.contentLength ?? 0;
        } else if (event.event === "Progress") {
          downloaded += event.data.chunkLength;
          if (total > 0) {
            const percent = Math.min(100, Math.round((downloaded / total) * 100));
            setDialog({ kind: "downloading", version, percent });
          }
        } else if (event.event === "Finished") {
          setDialog({ kind: "downloading", version, percent: 100 });
        }
      });
      // 標準の relaunch は macOS で裏に起動して最前面に来ないため、独自コマンドで再起動する
      await invoke("relaunch_app");
    } catch (e) {
      console.warn("[updater] update install failed:", e);
      setDialog({ kind: "error", message: describeUpdateError(e) });
    }
  }, []);

  const closeDialog = useCallback(() => {
    // ダウンロード中は閉じない
    if (dialog?.kind === "downloading") return;
    if (dialog?.kind === "available") {
      setStatus(`新しいバージョン (v${dialog.version}) があります。`);
    }
    setDialog(null);
  }, [dialog, setStatus]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void checkForUpdates(true);
    }, 3500);
    return () => window.clearTimeout(timer);
  }, [checkForUpdates]);

  return { checkForUpdates, updateDialog: dialog, installUpdate, closeUpdateDialog: closeDialog };
}
