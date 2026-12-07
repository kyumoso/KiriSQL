import { useCallback, useEffect } from "react";
import { relaunch } from "@tauri-apps/plugin-process";
import { check } from "@tauri-apps/plugin-updater";
import { useSetStatus } from "../context/StatusContext";
import { describeUpdateError } from "../updateError";

/**
 * アプリのアップデート確認。
 * 起動 3.5 秒後に黙って確認し、手動確認（メニュー）では結果をステータスバーに出す。
 */
export function useAppUpdater() {
  const setStatus = useSetStatus();

  const checkForUpdates = useCallback(
    async (silent = false) => {
      if (!silent) {
        setStatus("アップデートを確認中...");
      }
      try {
        const update = await check();
        if (!update?.available) {
          if (!silent) {
            setStatus("KiriSQL は最新バージョンです。");
          }
          return;
        }
        const notes = update.body ? `\n\n更新内容:\n${update.body}` : "";
        const ok = window.confirm(
          `KiriSQL v${update.version} が利用可能です。今すぐダウンロードして再起動しますか？${notes}`
        );
        if (!ok) {
          setStatus(`KiriSQL v${update.version} のアップデートが利用可能です。`);
          return;
        }
        let downloaded = 0;
        let total = 0;
        setStatus(`KiriSQL v${update.version} をダウンロード中...`);
        await update.downloadAndInstall((event) => {
          if (event.event === "Started") {
            total = event.data.contentLength ?? 0;
          } else if (event.event === "Progress") {
            downloaded += event.data.chunkLength;
            if (total > 0) {
              const pct = Math.min(100, Math.round((downloaded / total) * 100));
              setStatus(`KiriSQL v${update.version} をダウンロード中... (${pct}%)`);
            }
          } else if (event.event === "Finished") {
            setStatus(`KiriSQL v${update.version} の適用準備が完了しました。再起動します...`);
          }
        });
        await relaunch();
      } catch (e) {
        console.warn("[updater] update check failed:", e);
        if (!silent) {
          setStatus(describeUpdateError(e));
        }
      }
    },
    [setStatus]
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void checkForUpdates(true);
    }, 3500);
    return () => window.clearTimeout(timer);
  }, [checkForUpdates]);

  return { checkForUpdates };
}
