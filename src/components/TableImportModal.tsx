import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Database, FileSpreadsheet, FolderOpen, Lock, Save, Square, X } from "lucide-react";
import { api } from "../api";
import {
  autoMapColumns,
  failedRowsCsv,
  findIssues,
  isRequiredColumn,
  parseDelimitedText,
  prepareImport,
  splitHeader,
  type DelimiterChoice,
} from "../tableImport";
import type { DbEngine, EnvTag, ImportReport, ImportSource, TableMeta } from "../types";

interface Props {
  profileId: string;
  isReadOnly: boolean;
  environment?: EnvTag;
  engine: DbEngine;
  tables: TableMeta[];
  /** "schema.table" */
  preselectTable?: string | null;
  onClose: () => void;
  onToast: (msg: string) => void;
}

const PREVIEW_ROWS = 200;
const tableKey = (t: TableMeta) => `${t.schema}.${t.name}`;

/** CSV / TSV / Excel を既存テーブルへ直接取り込むダイアログ */
export const TableImportModal: React.FC<Props> = ({
  profileId,
  isReadOnly,
  environment,
  engine,
  tables,
  preselectTable,
  onClose,
  onToast,
}) => {
  const targetTables = useMemo(() => tables.filter((t) => t.tableType !== "VIEW"), [tables]);
  const [inputMode, setInputMode] = useState<"file" | "paste">("file");
  const [source, setSource] = useState<ImportSource | null>(null);
  const [fileName, setFileName] = useState("");
  const [pasteText, setPasteText] = useState("");
  const [sheetIdx, setSheetIdx] = useState(0);
  const [delimiter, setDelimiter] = useState<DelimiterChoice>("auto");
  const [firstRowHeader, setFirstRowHeader] = useState(true);
  const [selectedKey, setSelectedKey] = useState<string>(
    preselectTable && targetTables.some((t) => tableKey(t) === preselectTable) ? preselectTable : ""
  );
  const [mapping, setMapping] = useState<(number | null)[]>([]);
  const [emptyAsNull, setEmptyAsNull] = useState(true);
  const [nullWordAsNull, setNullWordAsNull] = useState(true);
  const [skipErrors, setSkipErrors] = useState(false);
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState<{ processed: number; total: number; failed: number } | null>(null);
  const [report, setReport] = useState<ImportReport | null>(null);
  const [message, setMessage] = useState("");
  const [prodArmed, setProdArmed] = useState(false);
  const jobIdRef = useRef("");
  const startRef = useRef(0);

  const table = targetTables.find((t) => tableKey(t) === selectedKey) ?? null;

  useEffect(() => {
    let un: (() => void) | undefined;
    api
      .onTableImportProgress((ev) => {
        if (ev.jobId === jobIdRef.current) setProgress(ev);
      })
      .then((u) => (un = u))
      .catch(() => {});
    return () => un?.();
  }, []);

  // 読み込んだ表 (見出し・データ行)
  const matrix = useMemo<string[][]>(() => {
    if (inputMode === "paste") return pasteText.trim() ? parseDelimitedText(pasteText, delimiter) : [];
    if (!source) return [];
    if (source.kind === "workbook") return source.sheets[sheetIdx]?.rows ?? [];
    return parseDelimitedText(source.text ?? "", delimiter);
  }, [inputMode, pasteText, source, sheetIdx, delimiter]);
  const src = useMemo(() => splitHeader(matrix, firstRowHeader), [matrix, firstRowHeader]);

  // 表やテーブルが変わったら列の対応を作り直す
  const headerSig = src.headers.join("\u0001");
  useEffect(() => {
    setMapping(table ? autoMapColumns(table.columns, src.headers, firstRowHeader) : []);
    setReport(null);
    setProdArmed(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey, headerSig, firstRowHeader]);

  const prepared = useMemo(
    () =>
      table
        ? prepareImport(src, table.columns, mapping, engine, { emptyAsNull, nullWordAsNull })
        : null,
    [table, src, mapping, engine, emptyAsNull, nullWordAsNull]
  );
  // 取り込む内容が変わったら前回の結果は消す
  useEffect(() => setReport(null), [prepared]);
  const issues = useMemo(() => (prepared ? findIssues(prepared, engine) : { issues: [], total: 0 }), [prepared, engine]);
  const issueMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const i of issues.issues) if (i.row < PREVIEW_ROWS) m.set(`${i.row}:${i.col}`, i.message);
    return m;
  }, [issues]);
  const issueRows = useMemo(() => new Set(issues.issues.map((i) => i.row)).size, [issues]);
  const missingRequired = table
    ? table.columns.filter((c, i) => mapping[i] == null && isRequiredColumn(c, engine)).map((c) => c.name)
    : [];
  const rowCount = prepared?.rows.length ?? 0;
  const mappedCount = prepared?.columns.length ?? 0;

  const pickFile = async () => {
    const picked = await api.openFileDialog([
      { name: "CSV / Excel", extensions: ["csv", "tsv", "txt", "xlsx", "xlsm", "xls", "ods"] },
    ]);
    if (typeof picked !== "string") return;
    try {
      const s = await api.loadImportFile(picked);
      setSource(s);
      setSheetIdx(s.kind === "workbook" ? Math.max(0, s.sheets.findIndex((sh) => sh.rows.length > 0)) : 0);
      setFileName(picked.split(/[\\/]/).pop() ?? picked);
      setMessage("");
    } catch (e) {
      setMessage(`読み込みエラー: ${String(e)}`);
    }
  };

  const runImport = async () => {
    if (!table || !prepared || rowCount === 0 || isReadOnly) return;
    if (environment === "prod" && !prodArmed) {
      setProdArmed(true);
      return;
    }
    setProdArmed(false);
    setReport(null);
    setMessage("");
    const jobId = crypto.randomUUID();
    jobIdRef.current = jobId;
    startRef.current = Date.now();
    setProgress({ processed: 0, total: rowCount, failed: 0 });
    setImporting(true);
    try {
      const r = await api.importTableRows({
        profileId,
        jobId,
        schema: table.schema,
        table: table.name,
        columns: prepared.columns.map((c) => c.name),
        rows: prepared.rows,
        skipErrors,
      });
      setReport(r);
      const sec = ((Date.now() - startRef.current) / 1000).toFixed(1);
      if (r.cancelled) setMessage("中断しました。取り込みは取り消され、テーブルは元のままです。");
      else if (r.rolledBack)
        setMessage("エラーがあったため取り込みを取り消しました。テーブルは元のままです。");
      else {
        const msg = `${table.name} へ ${r.inserted.toLocaleString()} 行を取り込みました${
          r.failedCount ? `（${r.failedCount.toLocaleString()} 行はエラーで飛ばしました）` : ""
        } (${sec} 秒)`;
        setMessage(msg);
        onToast(msg);
      }
    } catch (e) {
      setMessage(`取り込みエラー: ${String(e)}`);
    } finally {
      setImporting(false);
      setProgress(null);
    }
  };

  const failedList = report && prepared
    ? report.errors.map((e) => ({ line: prepared.lines[e.rowIndex] ?? e.rowIndex + 1, message: e.message }))
    : [];

  const saveFailedRows = async () => {
    if (!failedList.length) return;
    const path = await api.saveFileDialog(`${table?.name ?? "import"}_errors.csv`, [
      { name: "CSV", extensions: ["csv"] },
    ]);
    if (!path) return;
    await api.writeTextFile(path, failedRowsCsv(src.headers, src, failedList));
    setMessage(`失敗した行を保存しました: ${path.split(/[\\/]/).pop()}`);
  };

  const pct = progress && progress.total > 0 ? Math.round((progress.processed / progress.total) * 100) : 0;
  // 取り込み済みのまま押し直すと二重に入るので、内容を変えるまで押せなくする
  const alreadyImported = !!report && !report.rolledBack;
  const canImport = !!table && rowCount > 0 && mappedCount > 0 && !isReadOnly && !importing && !alreadyImported;

  const footerNote = isReadOnly
    ? "保護ロック中のため取り込めません。ロックを外すと取り込めます。"
    : message ||
      (table && rowCount > 0
        ? `${rowCount.toLocaleString()} 行 × ${mappedCount} 列を取り込みます` +
          (prepared?.blankRows ? `（空行 ${prepared.blankRows} 行は除外）` : "")
        : "取り込むファイルと取り込み先テーブルを選んでください");

  return (
    <div className="modal-backdrop">
      <div className="modal-card converter-modal imp-modal">
        <div className="modal-header">
          <h3>CSV / Excel をテーブルに取り込み</h3>
          <button className="icon-mini-btn" disabled={importing} onClick={onClose} aria-label="閉じる">
            <X size={16} />
          </button>
        </div>

        <div className="conv-options">
          <div className="seg-group">
            <button className={inputMode === "file" ? "active" : ""} disabled={importing} onClick={() => setInputMode("file")}>
              ファイル
            </button>
            <button className={inputMode === "paste" ? "active" : ""} disabled={importing} onClick={() => setInputMode("paste")}>
              貼り付け
            </button>
          </div>
          {inputMode === "file" && (
            <>
              <button className="mini-pill" disabled={importing} onClick={pickFile}>
                <FolderOpen size={12} /> ファイルを選ぶ...
              </button>
              {fileName ? (
                <span className="imp-file">
                  <FileSpreadsheet size={13} /> {fileName}
                  {source?.encoding && <span className="imp-chip">{source.encoding}</span>}
                </span>
              ) : (
                <span className="imp-muted">CSV / TSV / Excel (.xlsx .xls .ods)</span>
              )}
              {source?.kind === "workbook" && (
                <select value={sheetIdx} disabled={importing} onChange={(e) => setSheetIdx(Number(e.target.value))}>
                  {source.sheets.map((s, i) => (
                    <option key={s.name} value={i}>
                      シート: {s.name} ({s.rows.length}行)
                    </option>
                  ))}
                </select>
              )}
            </>
          )}
          {(inputMode === "paste" || source?.kind === "text") && (
            <select value={delimiter} disabled={importing} onChange={(e) => setDelimiter(e.target.value as DelimiterChoice)}>
              <option value="auto">区切り: 自動</option>
              <option value="comma">区切り: カンマ</option>
              <option value="tab">区切り: タブ</option>
              <option value="semicolon">区切り: セミコロン</option>
            </select>
          )}
          <label>
            <input type="checkbox" checked={firstRowHeader} disabled={importing} onChange={(e) => setFirstRowHeader(e.target.checked)} />
            1行目は見出し
          </label>
        </div>

        <div className="conv-options">
          <span className="imp-label">取り込み先</span>
          <select className="imp-table-select" value={selectedKey} disabled={importing} onChange={(e) => setSelectedKey(e.target.value)}>
            <option value="">テーブルを選択...</option>
            {targetTables.map((t) => (
              <option key={tableKey(t)} value={tableKey(t)}>
                {t.schema}.{t.name}
                {t.logicalComment ? ` — ${t.logicalComment}` : ""}
              </option>
            ))}
          </select>
          <label>
            <input type="checkbox" checked={emptyAsNull} disabled={importing} onChange={(e) => setEmptyAsNull(e.target.checked)} />
            空欄は NULL
          </label>
          <label>
            <input type="checkbox" checked={nullWordAsNull} disabled={importing} onChange={(e) => setNullWordAsNull(e.target.checked)} />
            「NULL」は NULL
          </label>
          <span className="imp-label">エラー行</span>
          <div className="seg-group">
            <button className={!skipErrors ? "active" : ""} disabled={importing} onClick={() => setSkipErrors(false)} title="1行でも失敗したら全部取り消します">
              全部取り消す
            </button>
            <button className={skipErrors ? "active" : ""} disabled={importing} onClick={() => setSkipErrors(true)} title="失敗した行だけ飛ばして、残りを取り込みます">
              飛ばして続ける
            </button>
          </div>
        </div>

        {inputMode === "paste" && (
          <textarea
            className="imp-paste"
            value={pasteText}
            disabled={importing}
            onChange={(e) => setPasteText(e.target.value)}
            placeholder={"Excel のセル範囲をコピーして貼り付けるか、CSV / TSV を入力してください\ncode\tname\n0001\t東京営業部"}
          />
        )}

        <div className="imp-body">
          <div className="imp-map">
            <div className="imp-pane-hdr">列の対応 {table && <span className="imp-muted">{mappedCount} / {table.columns.length} 列</span>}</div>
            {!table ? (
              <div className="imp-empty">取り込み先テーブルを選ぶと、列の対応がここに出ます</div>
            ) : (
              <div className="imp-map-list">
                {table.columns.map((c, i) => {
                  const required = isRequiredColumn(c, engine);
                  const unmappedRequired = required && mapping[i] == null;
                  return (
                    <div key={c.name} className={`imp-map-row${unmappedRequired ? " warn" : ""}`}>
                      <div className="imp-map-col">
                        <div className="imp-col-name">
                          {c.isPrimaryKey && <span className="imp-chip">PK</span>}
                          {c.name}
                          {required && <span className="imp-req" title="NOT NULL・既定値なし">必須</span>}
                        </div>
                        <div className="imp-col-sub">
                          {c.dataType}
                          {c.logicalComment ? ` · ${c.logicalComment}` : ""}
                        </div>
                      </div>
                      <select
                        value={mapping[i] ?? ""}
                        disabled={importing}
                        onChange={(e) => {
                          const v = e.target.value === "" ? null : Number(e.target.value);
                          setMapping((prev) => prev.map((m, k) => (k === i ? v : m)));
                        }}
                      >
                        <option value="">（取り込まない）</option>
                        {src.headers.map((h, hi) => (
                          <option key={hi} value={hi}>
                            {h}
                          </option>
                        ))}
                      </select>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="imp-preview">
            <div className="imp-pane-hdr">
              プレビュー
              {prepared && rowCount > 0 && (
                <span className="imp-muted">
                  先頭 {Math.min(PREVIEW_ROWS, rowCount).toLocaleString()} / {rowCount.toLocaleString()} 行
                </span>
              )}
              {issues.total > 0 && (
                <span className="imp-warn-text">
                  <AlertTriangle size={12} /> 要確認 {issueRows.toLocaleString()} 行（{issues.total.toLocaleString()} セル）
                </span>
              )}
              {missingRequired.length > 0 && (
                <span className="imp-warn-text">必須列が未対応: {missingRequired.join(", ")}</span>
              )}
            </div>
            {prepared && rowCount > 0 && mappedCount > 0 ? (
              <div className="imp-grid-wrap">
                <table className="imp-grid">
                  <thead>
                    <tr>
                      <th className="imp-line">行</th>
                      {prepared.columns.map((c) => (
                        <th key={c.name}>{c.name}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {prepared.rows.slice(0, PREVIEW_ROWS).map((r, ri) => (
                      <tr key={ri}>
                        <td className="imp-line">{prepared.lines[ri]}</td>
                        {r.map((v, ci) => {
                          const issue = issueMap.get(`${ri}:${ci}`);
                          return (
                            <td key={ci} className={issue ? "bad" : v === null ? "null" : ""} title={issue ?? undefined}>
                              {v === null ? "NULL" : v}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="imp-empty">
                {matrix.length === 0
                  ? "ファイルを選ぶか貼り付けると、取り込む内容がここに出ます"
                  : !table
                  ? "取り込み先テーブルを選んでください"
                  : "取り込む列がありません。左で列を対応させてください"}
              </div>
            )}
          </div>
        </div>

        {report && (report.failedCount > 0 || !report.rolledBack) && (
          <div className={`imp-result${report.rolledBack ? " bad" : ""}`}>
            <div className="imp-result-head">
              {report.rolledBack ? <AlertTriangle size={14} /> : <CheckCircle2 size={14} />}
              <span>
                {report.cancelled
                  ? "中断しました（取り込みは取り消し済み）"
                  : report.rolledBack
                  ? `${failedList[0]?.line ?? "?"} 行目でエラーになったため、全部取り消しました`
                  : `${report.inserted.toLocaleString()} 行を取り込みました` +
                    (report.failedCount ? ` · ${report.failedCount.toLocaleString()} 行はエラーで飛ばしました` : "")}
              </span>
              {failedList.length > 0 && (
                <button className="mini-pill" onClick={saveFailedRows}>
                  <Save size={12} /> 失敗した行を CSV で保存
                </button>
              )}
            </div>
            {failedList.length > 0 && (
              <div className="imp-errors">
                {failedList.slice(0, 200).map((f, i) => (
                  <div key={i} className="imp-error-row">
                    <span className="imp-line">{f.line} 行目</span>
                    <span>{f.message}</span>
                  </div>
                ))}
                {report.failedCount > failedList.length && (
                  <div className="imp-muted">ほか {(report.failedCount - failedList.length).toLocaleString()} 行</div>
                )}
              </div>
            )}
          </div>
        )}

        {progress && (
          <div className="modal-progress-box">
            <div className="modal-progress-head">
              <span className="modal-progress-title">{table?.name} へ取り込み中...</span>
              <span className="modal-progress-pct">{pct}%</span>
            </div>
            <div className="modal-progress-track">
              <div className="modal-progress-fill" style={{ width: `${pct}%` }} />
            </div>
            <div className="modal-progress-meta">
              <span>
                {progress.processed.toLocaleString()} / {progress.total.toLocaleString()} 行
                {progress.failed ? ` · エラー ${progress.failed.toLocaleString()} 行` : ""}
              </span>
            </div>
          </div>
        )}

        <div className="modal-footer space-between">
          <span className={`conv-status${isReadOnly ? " imp-locked" : ""}`}>
            {isReadOnly && <Lock size={12} />} {prodArmed ? "本番環境です。内容を確認して、もう一度押すと取り込みます。" : footerNote}
          </span>
          <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
            {importing ? (
              <button className="btn-danger" onClick={() => void api.cancelTableImport(jobIdRef.current)}>
                <Square size={12} /> 中断
              </button>
            ) : (
              <>
                <button className={prodArmed ? "btn-danger" : "btn-primary"} disabled={!canImport} onClick={runImport}>
                  <Database size={13} />
                  {prodArmed ? "本番に取り込む" : alreadyImported ? "取り込み済み" : `取り込む (${rowCount.toLocaleString()}行)`}
                </button>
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
