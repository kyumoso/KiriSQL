import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftRight, Copy, Database, FolderOpen, Save, Square, X } from "lucide-react";
import { api } from "../api";
import { convertCsvToInsert, convertInsertToCsv } from "../excelClipboard";
import type { DbEngine, EnvTag, TableMeta } from "../types";

interface CsvInsertModalProps {
  profileId?: string | null;
  isReadOnly?: boolean;
  environment?: EnvTag;
  tables: TableMeta[];
  engine: DbEngine;
  onClose: () => void;
  onOpenSqlInNewTab: (sql: string) => void;
  onToast?: (msg: string) => void;
}

interface BulkProgressState {
  doneSteps: number;
  totalSteps: number;
  rowsDone: number;
  totalRows: number;
  label: string;
  elapsedSec: number;
}

function splitInsertStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inSingle = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (inSingle && ch === "\\" && i + 1 < sql.length) {
      cur += ch + sql[i + 1];
      i++;
      continue;
    }
    if (ch === "'") {
      if (inSingle && sql[i + 1] === "'") {
        cur += "''";
        i++;
        continue;
      }
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (!inSingle && ch === ";") {
      const trimmed = cur.trim();
      if (trimmed) out.push(`${trimmed};`);
      cur = "";
      continue;
    }
    cur += ch;
  }
  const rest = cur.trim();
  if (rest) out.push(rest);
  return out;
}

export const CsvInsertModal: React.FC<CsvInsertModalProps> = ({
  profileId,
  isReadOnly = false,
  environment,
  tables,
  engine: initialEngine,
  onClose,
  onOpenSqlInNewTab,
  onToast,
}) => {
  const [direction, setDirection] = useState<"csv2sql" | "sql2csv">("csv2sql");
  const [engine, setEngine] = useState<DbEngine>(initialEngine);
  const [selectedTableKey, setSelectedTableKey] = useState<string>("");
  const [tableName, setTableName] = useState<string>(tables[0]?.name ?? "");
  const [style, setStyle] = useState<"bulk" | "single" | "ignore">("bulk");
  const [delimiter, setDelimiter] = useState<"auto" | "comma" | "tab">("auto");
  const [outputTsv, setOutputTsv] = useState<boolean>(false);
  const [firstRowHeader, setFirstRowHeader] = useState<boolean>(true);
  const [emptyAsNull, setEmptyAsNull] = useState<boolean>(true);
  const [autoDetectTypes, setAutoDetectTypes] = useState<boolean>(true);
  const [inputText, setInputText] = useState<string>("");
  const [status, setStatus] = useState<string>("CSV/TSV または INSERT 文を入力してください。");
  const [importing, setImporting] = useState<boolean>(false);
  const [progress, setProgress] = useState<BulkProgressState | null>(null);
  const abortRef = useRef<boolean>(false);
  const startTimeRef = useRef<number>(0);

  useEffect(() => {
    if (!importing) return;
    const timer = window.setInterval(() => {
      setProgress((prev) =>
        prev
          ? { ...prev, elapsedSec: (Date.now() - startTimeRef.current) / 1000 }
          : null
      );
    }, 200);
    return () => window.clearInterval(timer);
  }, [importing]);

  const matchedTable = useMemo(() => {
    if (selectedTableKey) {
      return tables.find((t) => `${t.schema}.${t.name}` === selectedTableKey) ?? null;
    }
    const clean = tableName.trim().replace(/[`"]/g, "").toLowerCase();
    if (!clean) return null;
    return (
      tables.find(
        (t) =>
          t.name.toLowerCase() === clean ||
          `${t.schema}.${t.name}`.toLowerCase() === clean
      ) ?? null
    );
  }, [tables, selectedTableKey, tableName]);

  const converted = useMemo(() => {
    if (!inputText.trim()) return { output: "", summary: "", rowCount: 0 };
    if (direction === "csv2sql") {
      const r = convertCsvToInsert({
        text: inputText,
        tableName,
        engine,
        delimiter,
        style,
        firstRowIsHeader: firstRowHeader,
        emptyAsNull,
        autoDetectTypes,
        matchedTable,
      });
      return {
        output: r.sql,
        summary: `${r.rowCount}行 · ${r.colCount}列 · ${r.summary}`,
        rowCount: r.rowCount,
      };
    } else {
      const r = convertInsertToCsv({
        sql: inputText,
        outputTsv,
        includeHeader: firstRowHeader,
      });
      return {
        output: r.csvText,
        summary: `${r.rowCount}行 · ${r.colCount}列${r.detectedTable ? ` · テーブル: ${r.detectedTable}` : ""}`,
        rowCount: r.rowCount,
      };
    }
  }, [
    inputText,
    direction,
    tableName,
    engine,
    delimiter,
    style,
    firstRowHeader,
    emptyAsNull,
    autoDetectTypes,
    matchedTable,
    outputTsv,
  ]);

  const handleLoadFile = async () => {
    const picked = await api.openFileDialog([
      { name: "CSV/TSV/SQL", extensions: ["csv", "tsv", "sql", "txt"] },
    ]);
    if (typeof picked !== "string") return;
    const content = await api.readTextFile(picked);
    setInputText(content);
    setStatus(`読み込み完了: ${picked.split("/").pop()}`);
  };

  const handleSaveOutput = async () => {
    if (!converted.output) return;
    const ext = direction === "csv2sql" ? "sql" : outputTsv ? "tsv" : "csv";
    const path = await api.saveFileDialog(
      `${(tableName || "converted").replace(/\./g, "_")}.${ext}`,
      [{ name: ext.toUpperCase(), extensions: [ext] }]
    );
    if (!path) return;
    await api.writeTextFile(path, converted.output);
    setStatus(`保存完了: ${path.split("/").pop()}`);
  };

  const handleSwap = () => {
    const prev = converted.output;
    setDirection((d) => (d === "csv2sql" ? "sql2csv" : "csv2sql"));
    if (prev) setInputText(prev);
  };

  const handleDirectImport = async () => {
    if (!profileId || isReadOnly || !converted.output || direction !== "csv2sql") return;
    if (environment === "prod") {
      const ok = window.confirm(
        `本番環境 (prod) のテーブル「${tableName || "対象テーブル"}」へ ${converted.rowCount} 行を直接インポートします。\n実行してもよろしいですか？`
      );
      if (!ok) return;
    }
    const stmts = splitInsertStatements(converted.output);
    if (stmts.length === 0) return;

    const chunkSize = style === "bulk" ? 1 : 50;
    const chunks: string[][] = [];
    for (let i = 0; i < stmts.length; i += chunkSize) {
      chunks.push(stmts.slice(i, i + chunkSize));
    }

    abortRef.current = false;
    startTimeRef.current = Date.now();
    setImporting(true);
    setProgress({
      doneSteps: 0,
      totalSteps: chunks.length,
      rowsDone: 0,
      totalRows: converted.rowCount,
      label: `${tableName || "対象テーブル"} へ一括インポート開始...`,
      elapsedSec: 0,
    });

    let executedStmts = 0;
    try {
      for (let idx = 0; idx < chunks.length; idx++) {
        if (abortRef.current) {
          const msg = `インポートを中断しました (${idx}/${chunks.length} バッチ完了)`;
          setStatus(msg);
          onToast?.(msg);
          return;
        }
        const approxRows = Math.min(
          converted.rowCount,
          Math.round(((idx + 1) / chunks.length) * converted.rowCount)
        );
        setProgress({
          doneSteps: idx,
          totalSteps: chunks.length,
          rowsDone: Math.round((idx / chunks.length) * converted.rowCount),
          totalRows: converted.rowCount,
          label: `バッチ ${idx + 1} / ${chunks.length} を投入中...`,
          elapsedSec: (Date.now() - startTimeRef.current) / 1000,
        });
        await api.executeDmlBatch(profileId, chunks[idx]);
        executedStmts += chunks[idx].length;
        setProgress({
          doneSteps: idx + 1,
          totalSteps: chunks.length,
          rowsDone: approxRows,
          totalRows: converted.rowCount,
          label: `バッチ ${idx + 1} / ${chunks.length} 完了`,
          elapsedSec: (Date.now() - startTimeRef.current) / 1000,
        });
      }
      const elapsed = ((Date.now() - startTimeRef.current) / 1000).toFixed(1);
      const doneMsg = `${tableName} へ ${converted.rowCount} 行 (${executedStmts} 文) を一括インポートしました (${elapsed} 秒)`;
      setStatus(doneMsg);
      onToast?.(doneMsg);
    } catch (e) {
      setStatus(`インポートエラー: ${String(e)}`);
    } finally {
      setImporting(false);
    }
  };

  const pct =
    progress && progress.totalSteps > 0
      ? Math.min(100, Math.round((progress.doneSteps / progress.totalSteps) * 100))
      : 0;

  return (
    <div className="modal-backdrop">
      <div className="modal-card converter-modal">
        <div className="modal-header">
          <h3>CSV / TSV ⇔ INSERT 文 双方向変換・一括インポート</h3>
          <button className="icon-mini-btn" disabled={importing} onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="conv-toolbar">
          <div className="seg-group">
            <button
              className={direction === "csv2sql" ? "active" : ""}
              disabled={importing}
              onClick={() => setDirection("csv2sql")}
            >
              CSV / TSV → INSERT 文
            </button>
            <button
              className={direction === "sql2csv" ? "active" : ""}
              disabled={importing}
              onClick={() => setDirection("sql2csv")}
            >
              INSERT 文 → CSV / TSV
            </button>
          </div>
          <button className="mini-pill" disabled={importing} onClick={handleSwap}>
            <ArrowLeftRight size={13} /> 入出力入替
          </button>
          <select
            value={engine}
            disabled={importing}
            onChange={(e) => setEngine(e.target.value as DbEngine)}
          >
            <option value="mysql">MySQL / MariaDB</option>
            <option value="postgresql">PostgreSQL</option>
            <option value="sqlite">SQLite</option>
          </select>
        </div>

        {direction === "csv2sql" ? (
          <div className="conv-options">
            <select
              value={selectedTableKey}
              disabled={importing}
              onChange={(e) => {
                const k = e.target.value;
                setSelectedTableKey(k);
                const found = tables.find((t) => `${t.schema}.${t.name}` === k);
                if (found) setTableName(found.name);
              }}
            >
              <option value="">接続テーブルから型参照 (未選択)</option>
              {tables.map((t) => (
                <option key={`${t.schema}.${t.name}`} value={`${t.schema}.${t.name}`}>
                  {t.schema}.{t.name}
                  {t.logicalComment ? ` — ${t.logicalComment}` : ""}
                </option>
              ))}
            </select>
            <input
              value={tableName}
              disabled={importing}
              onChange={(e) => setTableName(e.target.value)}
              placeholder="テーブル名"
            />
            <select
              value={style}
              disabled={importing}
              onChange={(e) => setStyle(e.target.value as "bulk" | "single" | "ignore")}
            >
              <option value="bulk">バルク INSERT (200行)</option>
              <option value="single">1行ずつ INSERT</option>
              <option value="ignore">INSERT IGNORE</option>
            </select>
            <select
              value={delimiter}
              disabled={importing}
              onChange={(e) => setDelimiter(e.target.value as "auto" | "comma" | "tab")}
            >
              <option value="auto">区切り: 自動判別</option>
              <option value="comma">区切り: カンマ</option>
              <option value="tab">区切り: タブ</option>
            </select>
            <label>
              <input
                type="checkbox"
                checked={firstRowHeader}
                disabled={importing}
                onChange={(e) => setFirstRowHeader(e.target.checked)}
              />
              1行目ヘッダ
            </label>
            <label>
              <input
                type="checkbox"
                checked={emptyAsNull}
                disabled={importing}
                onChange={(e) => setEmptyAsNull(e.target.checked)}
              />
              空欄NULL
            </label>
            <label>
              <input
                type="checkbox"
                checked={autoDetectTypes}
                disabled={importing}
                onChange={(e) => setAutoDetectTypes(e.target.checked)}
              />
              型自動判定
            </label>
          </div>
        ) : (
          <div className="conv-options">
            <select
              value={outputTsv ? "tsv" : "csv"}
              onChange={(e) => setOutputTsv(e.target.value === "tsv")}
            >
              <option value="csv">出力: CSV (カンマ区切り)</option>
              <option value="tsv">出力: TSV (タブ区切り)</option>
            </select>
            <label>
              <input
                type="checkbox"
                checked={firstRowHeader}
                onChange={(e) => setFirstRowHeader(e.target.checked)}
              />
              ヘッダ行を出力
            </label>
          </div>
        )}

        <div className="conv-split">
          <div className="conv-pane">
            <div className="conv-pane-hdr">
              <span>{direction === "csv2sql" ? "入力: CSV / TSV" : "入力: INSERT 文"}</span>
              <div className="conv-pane-btns">
                <button className="mini-pill" disabled={importing} onClick={handleLoadFile}>
                  <FolderOpen size={12} /> 読込
                </button>
                <button className="mini-pill" disabled={importing} onClick={() => setInputText("")}>
                  クリア
                </button>
              </div>
            </div>
            <textarea
              value={inputText}
              disabled={importing}
              onChange={(e) => setInputText(e.target.value)}
              placeholder={
                direction === "csv2sql"
                  ? "bank_code,branch_code,name\n0001,001,東京営業部"
                  : "INSERT INTO m_bank (bank_code, name) VALUES ('0001', 'みずほ銀行');"
              }
            />
          </div>

          <div className="conv-pane">
            <div className="conv-pane-hdr">
              <span>{direction === "csv2sql" ? "出力: INSERT 文" : "出力: CSV / TSV"}</span>
              <div className="conv-pane-btns">
                <button
                  className="mini-pill"
                  disabled={importing}
                  onClick={async () => {
                    if (!converted.output) return;
                    await navigator.clipboard.writeText(converted.output);
                    setStatus("変換結果をコピーしました。");
                  }}
                >
                  <Copy size={12} /> コピー
                </button>
                <button className="mini-pill" disabled={importing} onClick={handleSaveOutput}>
                  <Save size={12} /> 保存
                </button>
                {direction === "csv2sql" && (
                  <button
                    className="mini-pill"
                    disabled={importing || !converted.output}
                    onClick={() => {
                      if (!converted.output) return;
                      onOpenSqlInNewTab(converted.output);
                      onClose();
                    }}
                  >
                    新規SQLタブで開く
                  </button>
                )}
              </div>
            </div>
            <textarea value={converted.output} readOnly />
          </div>
        </div>

        {progress && (
          <div className="modal-progress-box">
            <div className="modal-progress-head">
              <span className="modal-progress-title">{progress.label}</span>
              <span className="modal-progress-pct">{pct}%</span>
            </div>
            <div className="modal-progress-track">
              <div className="modal-progress-fill" style={{ width: `${pct}%` }} />
            </div>
            <div className="modal-progress-meta">
              <span>
                進捗: {progress.rowsDone.toLocaleString()} / {progress.totalRows.toLocaleString()} 行 (バッチ {progress.doneSteps}/{progress.totalSteps})
              </span>
              <span>経過 {progress.elapsedSec.toFixed(1)} 秒</span>
            </div>
          </div>
        )}

        <div className="modal-footer space-between">
          <span className="conv-status">
            {isReadOnly && direction === "csv2sql"
              ? "保護ロック有効中のため直接インポート不可（SQLタブ出力のみ可能）"
              : status || converted.summary}
          </span>
          <div style={{ display: "flex", gap: "8px", flexShrink: 0 }}>
            {importing ? (
              <button
                className="btn-danger"
                onClick={() => {
                  abortRef.current = true;
                }}
              >
                <Square size={12} /> インポート中断
              </button>
            ) : (
              <>
                {direction === "csv2sql" && profileId && (
                  <button
                    className="btn-primary"
                    disabled={isReadOnly || !converted.output}
                    onClick={handleDirectImport}
                  >
                    <Database size={13} /> DBへ直接一括インポート ({converted.rowCount}行)
                  </button>
                )}
                <button className="btn-secondary" onClick={onClose}>
                  閉じる
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
