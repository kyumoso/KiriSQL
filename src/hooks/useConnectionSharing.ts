import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import type { ImportResult } from "../connectionShare";
import { useConnections } from "../context/ConnectionsContext";
import { useSetStatus } from "../context/StatusContext";
import type { ConnectionProfile } from "../types";
import { useLatestRef } from "./useLatestRef";

const isKiriPath = (p: string) => /\.kiri$/i.test(p);
const baseName = (p: string) => p.split(/[\\/]/).pop() || p;

export interface PendingImport {
  fileName: string;
  incoming: ConnectionProfile[];
}

/**
 * 接続設定ファイル (.kiri) の書き出し・読み込み。
 *
 * 読み込みのきっかけは4つ：メニュー／接続設定ダイアログのボタン、
 * OS でのダブルクリック（起動時の引数・macOS の Opened イベント）、ウィンドウへのドラッグ&ドロップ。
 * どれも loadImportFile() に集まり、確認ダイアログ (pendingImport) を出す。
 */
export function useConnectionSharing() {
  const setStatus = useSetStatus();
  const { profiles, saveProfiles } = useConnections();
  const [exportRequest, setExportRequest] = useState<{
    profiles: ConnectionProfile[] | null;
    selectedIds: string[] | null;
  } | null>(null);
  const [pendingImport, setPendingImport] = useState<PendingImport | null>(null);

  /** 書き出しダイアログを開く。profiles を省略すると保存済みの接続から選ぶ */
  const openExport = useCallback(
    (opts?: { profiles?: ConnectionProfile[]; selectedIds?: string[] }) =>
      setExportRequest({ profiles: opts?.profiles ?? null, selectedIds: opts?.selectedIds ?? null }),
    []
  );

  const loadImportFile = useCallback(
    async (path: string) => {
      try {
        const incoming = await api.readConnectionFile(path);
        setPendingImport({ fileName: baseName(path), incoming });
      } catch (e) {
        setStatus(`接続設定の読み込みエラー (${baseName(path)}): ${String(e)}`);
      }
    },
    [setStatus]
  );
  const loadImportFileRef = useLatestRef(loadImportFile);

  /** ファイル選択ダイアログから .kiri を選んで読み込む */
  const pickImportFile = useCallback(async () => {
    const picked = await api.openFileDialog([{ name: "KiriSQL 接続設定", extensions: ["kiri"] }]);
    if (typeof picked === "string") await loadImportFile(picked);
  }, [loadImportFile]);

  const applyImport = useCallback(
    async (result: ImportResult) => {
      try {
        await saveProfiles(result.merged);
        const parts = [`追加 ${result.added} 件`];
        if (result.overwritten) parts.push(`上書き ${result.overwritten} 件`);
        if (result.skipped) parts.push(`スキップ ${result.skipped} 件`);
        setStatus(`接続設定を読み込みました（${parts.join("・")}）`);
      } catch (e) {
        setStatus(`接続設定の保存エラー: ${String(e)}`);
      }
    },
    [saveProfiles, setStatus]
  );

  // OS から渡された .kiri（起動時の引数・起動中のダブルクリック）とドラッグ&ドロップ
  useEffect(() => {
    let disposed = false;
    const unlisteners: (() => void)[] = [];
    const drainPending = () => {
      api
        .takePendingOpenFiles()
        .then((paths) => {
          // 複数同時に渡されたときは最初の1つだけ（確認ダイアログは1つずつ）。
          // 取り出した分はバックエンドから消えるので、アンマウント後でも読み込みは続ける
          if (paths.length > 0) void loadImportFileRef.current(paths[0]);
        })
        .catch(() => {});
    };
    const keep = (p: Promise<() => void>) =>
      p
        .then((u) => (disposed ? u() : unlisteners.push(u)))
        .catch(() => {});

    keep(api.onOpenKiriFiles(drainPending));
    keep(
      api.onFileDrop((paths) => {
        const kiri = paths.find(isKiriPath);
        if (kiri) void loadImportFileRef.current(kiri);
      })
    );
    drainPending();
    return () => {
      disposed = true;
      unlisteners.forEach((u) => u());
    };
  }, [loadImportFileRef]);

  const exportModalProps = exportRequest
    ? {
        profiles: exportRequest.profiles ?? profiles,
        initialSelectedIds: exportRequest.selectedIds,
        onClose: () => setExportRequest(null),
        onToast: setStatus,
      }
    : null;

  const importModalProps = pendingImport
    ? {
        fileName: pendingImport.fileName,
        incoming: pendingImport.incoming,
        existing: profiles,
        onClose: () => setPendingImport(null),
        onApply: applyImport,
      }
    : null;

  return { openExport, pickImportFile, exportModalProps, importModalProps };
}
