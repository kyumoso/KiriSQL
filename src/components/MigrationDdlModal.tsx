import React, { useState } from "react";
import { Copy, FolderOpen, Save, X } from "lucide-react";
import { api } from "../api";
import { quoteIdent, quoteQualifiedTable } from "../excelClipboard";
import type { DbEngine, TableMeta } from "../types";

interface MigrationDdlModalProps {
  dbName: string;
  engine: DbEngine;
  tables: TableMeta[];
  onClose: () => void;
  onOpenSqlInNewTab: (sql: string) => void;
  onToast: (msg: string) => void;
}

export const MigrationDdlModal: React.FC<MigrationDdlModalProps> = ({
  dbName,
  engine,
  tables,
  onClose,
  onOpenSqlInNewTab,
  onToast,
}) => {
  const [ddlOutput, setDdlOutput] = useState<string>("");
  const [status, setStatus] = useState<string>(
    "現在のスキーマをスナップショット保存し、別環境や過去版スナップショットと比較して移行DDLを生成します。"
  );

  const handleSaveSnapshot = async () => {
    const path = await api.saveFileDialog(`${dbName}_schema_snapshot.json`, [
      { name: "JSON", extensions: ["json"] },
    ]);
    if (!path) return;
    await api.writeTextFile(path, JSON.stringify(tables, null, 2));
    setStatus(`現在スキーマ (${tables.length}テーブル) を保存しました: ${path.split("/").pop()}`);
  };

  const handleCompareWithSnapshot = async () => {
    const picked = await api.openFileDialog([{ name: "JSON", extensions: ["json"] }]);
    if (typeof picked !== "string") return;
    try {
      const raw = await api.readTextFile(picked);
      const parsed: unknown = JSON.parse(raw);
      if (
        !Array.isArray(parsed) ||
        !parsed.every(
          (item) =>
            item &&
            typeof item === "object" &&
            typeof (item as TableMeta).name === "string" &&
            Array.isArray((item as TableMeta).columns)
        )
      ) {
        setStatus("スナップショットJSONの形式が不正です（KiriSQLで保存したスキーマJSONを選択してください）。");
        return;
      }
      const baseline = parsed as TableMeta[];
      const baseMap = new Map<string, TableMeta>();
      baseline.forEach((t) => baseMap.set(`${t.schema}.${t.name}`.toLowerCase(), t));
      const curMap = new Map<string, TableMeta>();
      tables.forEach((t) => curMap.set(`${t.schema}.${t.name}`.toLowerCase(), t));

      const stmts: string[] = [];
      stmts.push(`-- Migration DDL (Baseline: ${picked.split("/").pop()} -> Current: ${dbName})`);

      // Added or modified tables
      for (const [key, cur] of curMap.entries()) {
        const qTbl = quoteQualifiedTable(
          cur.schema && cur.schema !== "main" ? `${cur.schema}.${cur.name}` : cur.name,
          engine
        );
        const old = baseMap.get(key);
        if (!old) {
          const cols = cur.columns
            .map(
              (c) =>
                `    ${quoteIdent(c.name, engine)} ${c.dataType}${
                  c.isNullable ? "" : " NOT NULL"
                }`
            )
            .join(",\n");
          stmts.push(`\n-- New table: ${cur.name}\nCREATE TABLE ${qTbl} (\n${cols}\n);`);
        } else {
          const oldCols = new Map(old.columns.map((c) => [c.name.toLowerCase(), c]));
          const curCols = new Map(cur.columns.map((c) => [c.name.toLowerCase(), c]));
          for (const c of cur.columns) {
            const oc = oldCols.get(c.name.toLowerCase());
            if (!oc) {
              stmts.push(
                `ALTER TABLE ${qTbl} ADD COLUMN ${quoteIdent(c.name, engine)} ${c.dataType}${
                  c.isNullable ? "" : " NOT NULL"
                };`
              );
            } else if (oc.dataType.toLowerCase() !== c.dataType.toLowerCase()) {
              if (engine === "postgresql") {
                stmts.push(
                  `ALTER TABLE ${qTbl} ALTER COLUMN ${quoteIdent(c.name, engine)} TYPE ${c.dataType};`
                );
              } else if (engine === "sqlite") {
                stmts.push(
                  `-- SQLite は型変更 (MODIFY COLUMN) 非対応のためテーブル再作成が必要です: ${qTbl}.${quoteIdent(c.name, engine)} (${oc.dataType} -> ${c.dataType})`
                );
              } else {
                stmts.push(
                  `ALTER TABLE ${qTbl} MODIFY COLUMN ${quoteIdent(c.name, engine)} ${c.dataType}${
                    c.isNullable ? "" : " NOT NULL"
                  };`
                );
              }
            }
          }
          for (const oc of old.columns) {
            if (!curCols.has(oc.name.toLowerCase())) {
              stmts.push(
                `ALTER TABLE ${qTbl} DROP COLUMN ${quoteIdent(oc.name, engine)};`
              );
            }
          }
        }
      }

      // Dropped tables
      for (const [key, old] of baseMap.entries()) {
        if (!curMap.has(key)) {
          const qTbl = quoteQualifiedTable(
            old.schema && old.schema !== "main" ? `${old.schema}.${old.name}` : old.name,
            engine
          );
          stmts.push(`-- Dropped table\n-- DROP TABLE IF EXISTS ${qTbl};`);
        }
      }

      const out = stmts.join("\n");
      setDdlOutput(out);
      setStatus(`差分解析完了: ${stmts.length - 1} 件の変更ステートメントを生成しました。`);
    } catch (e) {
      setStatus(`スナップショット読込エラー: ${String(e)}`);
    }
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card converter-modal">
        <div className="modal-header">
          <h3>スキーマ差分・マイグレーション DDL 生成 — {dbName}</h3>
          <button className="icon-mini-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="conv-toolbar">
          <button className="mini-pill" onClick={handleSaveSnapshot}>
            <Save size={13} /> 現在のスキーマをスナップショット保存 (.json)
          </button>
          <button className="btn-primary" onClick={handleCompareWithSnapshot}>
            <FolderOpen size={13} /> 比較元スナップショットを読み込んで DDL 生成...
          </button>
        </div>

        <div className="conv-pane" style={{ flex: 1, padding: "10px 14px" }}>
          <div className="conv-pane-hdr">
            <span>生成された移行 DDL</span>
            <div className="conv-pane-btns">
              <button
                className="mini-pill"
                onClick={async () => {
                  if (!ddlOutput) return;
                  await navigator.clipboard.writeText(ddlOutput);
                  onToast("移行DDLをコピーしました。");
                }}
              >
                <Copy size={12} /> コピー
              </button>
              <button
                className="mini-pill commit-btn"
                disabled={!ddlOutput}
                onClick={() => {
                  onOpenSqlInNewTab(ddlOutput);
                  onClose();
                }}
              >
                新規SQLタブで開く
              </button>
            </div>
          </div>
          <textarea
            value={ddlOutput}
            onChange={(e) => setDdlOutput(e.target.value)}
            placeholder="スナップショットを比較するとここに ALTER TABLE / CREATE TABLE DDL が生成されます。"
          />
        </div>

        <div className="modal-footer space-between">
          <span className="conv-status">{status}</span>
          <button className="btn-secondary" onClick={onClose}>
            閉じる
          </button>
        </div>
      </div>
    </div>
  );
};
