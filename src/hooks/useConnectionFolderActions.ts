import { useCallback } from "react";
import {
  getFolderOrder,
  moveProfileToFolder,
  nextFolderName,
  normalizeFolderName,
  orderedFolderNames,
  removeFolderFromProfiles,
  renameCollapsed,
  renameFolderInProfiles,
  renameInOrder,
  setFolderOrder,
} from "../connectionFolders";
import { useConnections } from "../context/ConnectionsContext";
import { useSetStatus } from "../context/StatusContext";

/** サイドバーから保存済みの接続をフォルダ分けする操作（変更はすぐ保存する） */
export function useConnectionFolderActions() {
  const { profiles, saveProfiles } = useConnections();
  const setStatus = useSetStatus();

  const save = useCallback(
    async (next: typeof profiles) => {
      try {
        await saveProfiles(next);
      } catch (e) {
        setStatus(`接続設定の保存エラー: ${String(e)}`);
      }
    },
    [saveProfiles, setStatus]
  );

  /** 空のフォルダを作って名前を返す（接続を渡すとその接続を入れる） */
  const createFolder = useCallback(
    async (withProfileId?: string) => {
      const names = orderedFolderNames(profiles, getFolderOrder());
      const name = nextFolderName(names);
      setFolderOrder([...names, name]);
      if (withProfileId) await save(moveProfileToFolder(profiles, withProfileId, name));
      return name;
    },
    [profiles, save]
  );

  const renameFolder = useCallback(
    async (from: string, rawTo: string) => {
      const to = normalizeFolderName(rawTo);
      if (!to || to === from) return;
      const order = orderedFolderNames(profiles, getFolderOrder());
      setFolderOrder(renameInOrder(order, from, to));
      renameCollapsed(from, to);
      if (profiles.some((p) => (p.folder ?? "").trim() === from)) {
        await save(renameFolderInProfiles(profiles, from, to));
      }
    },
    [profiles, save]
  );

  const deleteFolder = useCallback(
    async (name: string) => {
      setFolderOrder(getFolderOrder().filter((n) => n !== name));
      if (profiles.some((p) => (p.folder ?? "").trim() === name)) {
        await save(removeFolderFromProfiles(profiles, name));
        setStatus(`フォルダ「${name}」を削除しました（中の接続はフォルダの外に移しました）`);
      }
    },
    [profiles, save, setStatus]
  );

  const moveProfile = useCallback(
    async (id: string, folder: string, beforeId?: string | null) => {
      // 最後の接続を移したフォルダも空のフォルダとして残す
      setFolderOrder(orderedFolderNames(profiles, getFolderOrder()));
      const next = moveProfileToFolder(profiles, id, folder, beforeId);
      if (next !== profiles) await save(next);
    },
    [profiles, save]
  );

  return { createFolder, renameFolder, deleteFolder, moveProfile };
}
