import type React from "react";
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
  Download,
  Ellipsis,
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
  RotateCcw,
  Save,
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
  /** 右端「その他」メニュー */
  moreMenuOpen: boolean;
  onToggleMoreMenu: () => void;
  onCloseMenu: () => void;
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
  /** メニュー項目を押したら、処理を実行してメニューを閉じる */
  const menuItem = (fn: () => void) => () => {
    p.onCloseMenu();
    fn();
  };
  return (
    <div className="a5-query-icon-bar">
      <button className="icon-mini-btn" title="SQLをファイルへ保存 (⌘S)" onClick={p.onSaveSql}>
        <Save size={14} className="ico-blue" />
      </button>
      <button className="icon-mini-btn" title="よく使うSQL (スニペット) を開く (⌘J)" onClick={p.onOpenSnippets}>
        <LibraryBig size={14} className="ico-purple" />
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
      <button
        className="qtb-btn"
        title="EXPLAIN 実行計画を取得 (⌘E)"
        disabled={!p.hasProfile}
        onClick={p.onExplain}
      >
        <HelpCircle size={14} className="ico-purple" />
        <span className="qtb-label">実行計画</span>
      </button>
      <span className="bar-sep" />
      <button
        className="qtb-btn"
        title="コミット (COMMIT)"
        disabled={!p.hasSession || p.isExecuting}
        onClick={p.onCommit}
      >
        <CheckCircle2 size={14} className="ico-green" />
        <span className="qtb-label">コミット</span>
      </button>
      <button
        className="qtb-btn"
        title="ロールバック (ROLLBACK)"
        disabled={!p.hasSession || p.isExecuting}
        onClick={p.onRollback}
      >
        <RotateCcw size={14} className="ico-crimson" />
        <span className="qtb-label">ロールバック</span>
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
      <span className="bar-sep" />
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
      <button className="qtb-btn" title="SQL自動整形 (F9)" onClick={p.onFormat}>
        <AlignLeft size={14} className="ico-blue" />
        <span className="qtb-label">整形</span>
      </button>
      <div className="dropdown-anchor qtb-more">
        <button
          className={`icon-mini-btn ${p.moreMenuOpen ? "menu-open" : ""}`}
          title="その他の操作"
          onClick={(e) => {
            e.stopPropagation();
            p.onToggleMoreMenu();
          }}
        >
          <Ellipsis size={14} className="ico-slate" />
        </button>
        {p.moreMenuOpen && (
          <div className="popup-menu right-align tools-menu" onClick={(e) => e.stopPropagation()}>
            <MoreItem icon={<FolderOpen size={14} className="ico-amber" />} label="SQLファイルを開く..." hint="⌘O" onClick={menuItem(p.onOpenSql)} />
            <MoreItem icon={<BookmarkPlus size={14} className="ico-teal" />} label="選択中のSQLをスニペットに保存..." hint="⇧⌘J" onClick={menuItem(p.onSaveSnippet)} />
            <div className="popup-sep" />
            <MoreItem icon={<Hash size={14} className="ico-green" />} label="選択行のコメント切替" hint="⌘/" onClick={menuItem(() => editor()?.toggleComment())} />
            <MoreItem icon={<IndentIncrease size={14} className="ico-slate" />} label="インデントを増やす" hint="Tab" onClick={menuItem(() => editor()?.indent())} />
            <MoreItem icon={<IndentDecrease size={14} className="ico-slate" />} label="インデントを減らす" hint="⇧Tab" onClick={menuItem(() => editor()?.outdent())} />
            <div className="popup-sep" />
            <MoreItem icon={<GitCompare size={14} className="ico-blue" />} label="SQLの比較実行 (処理前/処理後)..." hint="⇧⌘D" disabled={!p.hasSession} onClick={menuItem(p.onOpenCompare)} />
            <MoreItem icon={<ArrowLeftRight size={14} className="ico-green" />} label="CSV / TSV ⇔ INSERT 文 変換..." hint="⌥⌘I" onClick={menuItem(p.onOpenCsv)} />
            <MoreItem icon={<Network size={14} className="ico-purple" />} label="ER図タブを開く" hint="⌘G" disabled={!p.hasSession} onClick={menuItem(p.onOpenEr)} />
            <MoreItem icon={<Download size={14} className="ico-teal" />} label="SQLダンプ出力..." hint="⇧⌘B" disabled={!p.hasSession} onClick={menuItem(p.onOpenDump)} />
          </div>
        )}
      </div>
    </div>
  );
}

function MoreItem(props: {
  icon: React.ReactNode;
  label: string;
  hint?: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button className="popup-item tool-item" disabled={props.disabled} onClick={props.onClick}>
      <span className="popup-item-label">
        <span className="tool-item-icon">{props.icon}</span>
        {props.label}
      </span>
      {props.hint && <span className="popup-hint">{props.hint}</span>}
    </button>
  );
}
