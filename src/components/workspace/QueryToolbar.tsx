import type { RefObject } from "react";
import {
  formatResultRowLimit,
  RESULT_ROW_LIMIT_CHOICES,
  useResultRowLimit,
} from "../../resultRowLimit";
import {
  AlignLeft,
  BookmarkPlus,
  ArrowLeftRight,
  CheckCircle2,
  ChevronDown,
  ClipboardPaste,
  Copy,
  Download,
  FolderOpen,
  GitCompare,
  Hash,
  LibraryBig,
  ListFilter,
  Loader2,
  HelpCircle,
  IndentDecrease,
  IndentIncrease,
  Network,
  Redo2,
  RotateCcw,
  Save,
  Scissors,
  Undo2,
} from "lucide-react";
import type { ExecMode } from "../../hooks/useSqlExecution";
import type { SqlEditorHandle } from "../SqlEditorPane";
import { ExecModeIcon } from "./ExecModeIcon";

const EXEC_MODE_MENU: [ExecMode, string][] = [
  ["caret", "キャレット位置 (標準)"],
  ["from_caret", "キャレット位置以降"],
  ["all", "先頭からすべて"],
  ["procedure", "プロシージャ (全体)"],
];

const EXEC_MODE_LABEL = Object.fromEntries(EXEC_MODE_MENU) as Record<ExecMode, string>;

interface Props {
  editorRef: RefObject<SqlEditorHandle | null>;
  hasProfile: boolean;
  hasSession: boolean;
  isExecuting: boolean;
  inTransaction: boolean;
  execMode: ExecMode;
  runMenuOpen: boolean;
  rollbackOnError: boolean;
  onToggleRunMenu: () => void;
  onChangeExecMode: (mode: ExecMode) => void;
  onChangeRollbackOnError: (value: boolean) => void;
  onOpenSql: () => void;
  onSaveSql: () => void;
  onExecute: () => void;
  onCancelExecution: () => void;
  onOpenCsv: () => void;
  onExplain: () => void;
  onOpenCompare: () => void;
  onCommit: () => void;
  onRollback: () => void;
  onFormat: () => void;
  onOpenEr: () => void;
  onOpenDump: () => void;
  /** よく使うSQL（スニペット）一覧 */
  onOpenSnippets: () => void;
  /** エディタの SQL をスニペットとして保存 */
  onSaveSnippet: () => void;
}

/** SQLエディタ上のアイコンツールバー（実行ボタン・編集・トランザクション操作など） */
export function QueryToolbar(p: Props) {
  const editor = () => p.editorRef.current;
  const [rowLimit, setRowLimit] = useResultRowLimit();
  return (
    <div className="a5-query-icon-bar">
      <button className="icon-mini-btn" title="SQLファイルを開く (⌘O)" onClick={p.onOpenSql}>
        <FolderOpen size={14} className="ico-amber" />
      </button>
      <button className="icon-mini-btn" title="SQLをファイルへ保存 (⌘S)" onClick={p.onSaveSql}>
        <Save size={14} className="ico-blue" />
      </button>
      <button className="icon-mini-btn" title="よく使うSQL (スニペット) を開く (⌘J)" onClick={p.onOpenSnippets}>
        <LibraryBig size={14} className="ico-purple" />
      </button>
      <button
        className="icon-mini-btn"
        title="選択中のSQL (未選択なら全体) をスニペットに保存 (⇧⌘J)"
        onClick={p.onSaveSnippet}
      >
        <BookmarkPlus size={14} className="ico-teal" />
      </button>
      <span className="bar-sep" />
      <div className="split-run-wrap">
        <button
          className={`split-run-main${p.isExecuting ? " running" : ""}`}
          disabled={p.isExecuting}
          onClick={p.onExecute}
          title={p.isExecuting ? "実行中..." : `SQL実行: ${EXEC_MODE_LABEL[p.execMode]} (⌘Return / F5)`}
          aria-label={`SQL実行: ${EXEC_MODE_LABEL[p.execMode]}`}
        >
          {p.isExecuting ? (
            // 実行中はモードアイコンを回転する印に替える（文字ラベルが無くても実行中と分かるように）
            <Loader2 size={16} className="exec-running-spin" aria-hidden />
          ) : (
            <ExecModeIcon mode={p.execMode} size={16} />
          )}
        </button>
        <button
          className="split-run-drop"
          disabled={p.isExecuting}
          title={`SQL実行モードを切替 (現在: ${EXEC_MODE_LABEL[p.execMode]})`}
          onClick={(e) => {
            e.stopPropagation();
            p.onToggleRunMenu();
          }}
        >
          <ChevronDown size={11} />
        </button>
        {p.runMenuOpen && (
          <div className="popup-menu left-align exec-mode-menu" onClick={(e) => e.stopPropagation()}>
            {EXEC_MODE_MENU.map(([m, lbl]) => (
              <button
                key={m}
                className={`popup-item ${p.execMode === m ? "selected" : ""}`}
                onClick={() => p.onChangeExecMode(m)}
              >
                <span className="popup-item-label">
                  <span className="popup-check">{p.execMode === m ? "✓" : ""}</span>
                  <ExecModeIcon mode={m} />
                  {lbl}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
      {p.isExecuting && (
        <button
          className="mini-pill danger"
          onClick={p.onCancelExecution}
          title="実行中のSQLを中断して接続をリセットします"
        >
          中断
        </button>
      )}
      <span className="bar-sep" />
      <button className="icon-mini-btn" title="CSV / TSV ⇔ INSERT 文 変換 (⌥⌘I)" onClick={p.onOpenCsv}>
        <ArrowLeftRight size={14} className="ico-green" />
      </button>
      <button
        className="icon-mini-btn"
        title="EXPLAIN 実行計画を取得 (⌘E)"
        disabled={!p.hasProfile}
        onClick={p.onExplain}
      >
        <HelpCircle size={14} className="ico-purple" />
      </button>
      <button
        className="icon-mini-btn"
        title="SQLの比較実行 (処理前/処理後 差分ハイライト)"
        disabled={!p.hasSession}
        onClick={p.onOpenCompare}
      >
        <GitCompare size={14} className="ico-blue" />
      </button>
      <span className="bar-sep" />
      <button className="icon-mini-btn qtb-edit" title="元に戻す (⌘Z)" onClick={() => editor()?.undo()}>
        <Undo2 size={14} className="ico-amber" />
      </button>
      <button className="icon-mini-btn qtb-edit" title="やり直す (⇧⌘Z)" onClick={() => editor()?.redo()}>
        <Redo2 size={14} className="ico-green" />
      </button>
      <button
        className="icon-mini-btn qtb-edit"
        title="切り取り (⌘X)"
        onClick={() => {
          editor()?.focus();
          document.execCommand("cut");
        }}
      >
        <Scissors size={14} className="ico-crimson" />
      </button>
      <button
        className="icon-mini-btn qtb-edit"
        title="コピー (⌘C)"
        onClick={() => {
          editor()?.focus();
          document.execCommand("copy");
        }}
      >
        <Copy size={14} className="ico-slate" />
      </button>
      <button
        className="icon-mini-btn qtb-edit"
        title="貼り付け (⌘V)"
        onClick={async () => {
          const txt = await navigator.clipboard.readText().catch(() => "");
          if (txt) editor()?.insertAtCursor(txt);
        }}
      >
        <ClipboardPaste size={14} className="ico-amber" />
      </button>
      <span className="bar-sep qtb-edit" />
      <button
        className="icon-mini-btn"
        title="コミット (COMMIT)"
        disabled={!p.hasSession || p.isExecuting}
        onClick={p.onCommit}
      >
        <CheckCircle2 size={14} className="ico-green" />
      </button>
      <button
        className="icon-mini-btn"
        title="ロールバック (ROLLBACK)"
        disabled={!p.hasSession || p.isExecuting}
        onClick={p.onRollback}
      >
        <RotateCcw size={14} className="ico-crimson" />
      </button>
      <label
        className={`tx-auto-rb-toggle ${p.rollbackOnError ? "active" : ""}`}
        title="エラーで停止したとき、開いているトランザクションを自動で ROLLBACK します"
      >
        <input
          type="checkbox"
          checked={p.rollbackOnError}
          onChange={(e) => p.onChangeRollbackOnError(e.target.checked)}
        />
        <span className="rb-full">エラー時ROLLBACK</span>
        <span className="rb-short">自動RB</span>
      </label>
      {p.inTransaction && (
        <span className="tx-active-badge" title="このタブでは未コミットのトランザクションが開いています">
          TX 進行中
        </span>
      )}
      <label
        className="row-limit-picker"
        title="SELECT 結果の取得上限（次の実行から反映）。上限なしは件数が多いとメモリを多く使います"
      >
        <ListFilter size={13} className="ico-slate" />
        <select value={rowLimit} onChange={(e) => setRowLimit(Number(e.target.value))}>
          {RESULT_ROW_LIMIT_CHOICES.map((n) => (
            <option key={n} value={n}>
              {formatResultRowLimit(n)}
            </option>
          ))}
        </select>
      </label>
      <span className="bar-sep" />
      <button className="icon-mini-btn" title="SQL自動整形 (F9)" onClick={p.onFormat}>
        <AlignLeft size={14} className="ico-blue" />
      </button>
      <button className="icon-mini-btn qtb-indent" title="選択行のコメント切替 (⌘/)" onClick={() => editor()?.toggleComment()}>
        <Hash size={14} className="ico-green" />
      </button>
      <button className="icon-mini-btn qtb-indent" title="インデントを増やす" onClick={() => editor()?.indent()}>
        <IndentIncrease size={14} className="ico-slate" />
      </button>
      <button className="icon-mini-btn qtb-indent" title="インデントを減らす" onClick={() => editor()?.outdent()}>
        <IndentDecrease size={14} className="ico-slate" />
      </button>
      <button className="icon-mini-btn" title="ER図タブを開く (⌘G)" disabled={!p.hasSession} onClick={p.onOpenEr}>
        <Network size={14} className="ico-purple" />
      </button>
      <button className="icon-mini-btn" title="SQLダンプ出力 (⇧⌘B)" disabled={!p.hasSession} onClick={p.onOpenDump}>
        <Download size={14} className="ico-teal" />
      </button>
    </div>
  );
}
