import { api } from "../api";
import type { SchemaDocFormat } from "../components/workspace/TopBar";
import { useSetStatus } from "../context/StatusContext";
import { generateInteractiveErHtml, generateSchemaHtml, generateSchemaMarkdown } from "../schemaDocExport";
import type { ConnectionProfile, SchemaSnapshot, SqlTabDoc } from "../types";

interface Args {
  activeTab: SqlTabDoc;
  activeProfile: ConnectionProfile | null;
  activeSession: SchemaSnapshot | null;
  updateActiveTab: (patch: Partial<SqlTabDoc>) => void;
  /** 読み込んだSQLを新しいタブで開く */
  openSqlInNewTab: (sql: string, title: string, filePath: string) => void;
}

/** ファイルの読み書きを伴う操作（SQLファイルを開く・保存、テーブル定義書の出力） */
export function useFileActions({ activeTab, activeProfile, activeSession, updateActiveTab, openSqlInNewTab }: Args) {
  const setStatus = useSetStatus();

  const openSqlFile = async () => {
    const picked = await api.openFileDialog([{ name: "SQL", extensions: ["sql", "txt"] }]);
    if (typeof picked !== "string") return;
    try {
      const sizeBytes = await api.getFileSize(picked);
      const limitBytes = 2 * 1024 * 1024;
      if (sizeBytes > limitBytes) {
        const mb = (sizeBytes / (1024 * 1024)).toFixed(2);
        const ok = window.confirm(
          `選択したファイルは約 ${mb} MB あります。\nエディタに読み込むと動作が重くなるため、上部バーの「一括実行」から直接流すことをおすすめします。\n\nこのままエディタで開きますか？`
        );
        if (!ok) {
          setStatus(`大容量SQL (${mb} MB) は「一括実行」から直接実行できます。`);
          return;
        }
      }
      const content = await api.readTextFile(picked);
      openSqlInNewTab(content, picked.split("/").pop() || "Query.sql", picked);
    } catch (e) {
      setStatus(`ファイル読込エラー: ${String(e)}`);
    }
  };

  const saveSqlFile = async () => {
    if (activeTab.kind !== "sql") return;
    const existingPath = activeTab.filePath;
    if (existingPath) {
      try {
        await api.writeTextFile(existingPath, activeTab.sql);
        updateActiveTab({ isDirty: false });
        setStatus(`上書き保存完了: ${existingPath.split("/").pop()}`);
      } catch (e) {
        setStatus(`保存エラー: ${String(e)}`);
      }
      return;
    }
    const defaultName = activeTab.title.endsWith(".sql") ? activeTab.title : `${activeTab.title}.sql`;
    const path = await api.saveFileDialog(defaultName, [{ name: "SQL", extensions: ["sql"] }]);
    if (!path) return;
    await api.writeTextFile(path, activeTab.sql);
    updateActiveTab({
      title: path.split("/").pop() || activeTab.title,
      filePath: path,
      isDirty: false,
    });
    setStatus(`SQL保存完了: ${path.split("/").pop()}`);
  };

  const exportSchemaDoc = async (fmt: SchemaDocFormat) => {
    if (!activeProfile || !activeSession) return;
    const dbName = activeProfile.name;
    if (fmt === "er-html") {
      const path = await api.saveFileDialog(`${dbName} ER図.html`, [{ name: "HTML", extensions: ["html"] }]);
      if (!path) return;
      try {
        const html = generateInteractiveErHtml({
          dbName,
          tables: activeSession.tables,
          indexes: activeSession.indexes ?? [],
        });
        await api.writeTextFile(path, html);
        setStatus(`ER図 (HTML) を出力しました: ${path.split("/").pop()}`);
      } catch (e) {
        setStatus(`ER図HTML出力エラー: ${String(e)}`);
      }
      return;
    }
    if (fmt === "er-xlsx") {
      const path = await api.saveFileDialog(`${dbName} ER図.xlsx`, [{ name: "Excel", extensions: ["xlsx"] }]);
      if (!path) return;
      try {
        await api.exportErXlsx(path, dbName, activeSession.tables);
        setStatus(`ER図 (Excel) を出力しました: ${path.split("/").pop()}`);
      } catch (e) {
        setStatus(`ER図Excel出力エラー: ${String(e)}`);
      }
      return;
    }
    const path = await api.saveFileDialog(`${dbName}_テーブル定義書.${fmt}`, [
      { name: fmt.toUpperCase(), extensions: [fmt] },
    ]);
    if (!path) return;
    try {
      if (fmt === "xlsx") {
        await api.exportSchemaDocXlsx(path, dbName, activeSession.tables);
      } else if (fmt === "md") {
        await api.writeTextFile(path, generateSchemaMarkdown(dbName, activeSession.tables));
      } else {
        await api.writeTextFile(path, generateSchemaHtml(dbName, activeSession.tables));
      }
      setStatus(`テーブル定義書 (.${fmt}) を出力しました: ${path.split("/").pop()}`);
    } catch (e) {
      setStatus(`定義書出力エラー: ${String(e)}`);
    }
  };

  return { openSqlFile, saveSqlFile, exportSchemaDoc };
}
