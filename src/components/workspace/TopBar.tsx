import type React from "react";
import {
  Activity,
  ArrowLeftRight,
  ChevronDown,
  Clock,
  Database,
  Ellipsis,
  FileDown,
  FileInput,
  FilePlus,
  FileText,
  FolderOpen,
  GitBranch,
  GitCompare,
  Network,
  Play,
  RefreshCw,
  Replace,
  Search,
  Sparkles,
  TableProperties,
  Users,
  Wrench,
} from "lucide-react";
import { LockToggleIcon } from "./LockToggleIcon";

export type SchemaDocFormat = "xlsx" | "md" | "html" | "er-html" | "er-xlsx";

interface Props {
  hasProfile: boolean;
  hasSession: boolean;
  /** 実行中のクエリ一覧を出せる接続か（MySQL / PostgreSQL に接続中） */
  canListProcesses: boolean;
  hasConnectedProfiles: boolean;
  isReadOnly: boolean;
  docMenuOpen: boolean;
  moreMenuOpen: boolean;
  toolsMenuOpen: boolean;
  onToggleToolsMenu: () => void;
  onToggleDocMenu: () => void;
  onToggleMoreMenu: () => void;
  onCloseMenu: () => void;

  onNewSql: () => void;
  onOpenSql: () => void;
  onOpenBatchRun: () => void;
  onOpenConnections: () => void;
  onOpenTableSearch: () => void;
  onRefreshSchema: () => void;
  onToggleReadOnly: () => void;
  onOpenDummy: () => void;
  onOpenHistory: () => void;
  onOpenProcesses: () => void;
  onOpenPrivileges: () => void;
  onOpenDataDiff: () => void;
  onOpenMigration: () => void;
  onExportSchemaDoc: (fmt: SchemaDocFormat) => void;
  onOpenEr: () => void;
  onOpenCompare: () => void;
  onOpenDump: () => void;
  onOpenCsv: () => void;
  onOpenTableImport: () => void;
  onOpenNewTable: () => void;
  onToggleSidebar: () => void;
  onToggleInspector: () => void;
  onCheckUpdates: () => void;
  onOpenSettings: () => void;
  onOpenHelp: () => void;
}

/** 画面最上部のツールバー（左: よく使う操作 / 右: 出力系とメニュー） */
export function TopBar(p: Props) {
  /** メニュー項目を押したら、処理を実行してメニューを閉じる */
  const menuItem = (fn: () => void) => () => {
    fn();
    p.onCloseMenu();
  };

  return (
    <header className="global-top-bar">
      <div className="top-bar-group">
        <button className="top-btn" title="新規SQL (⌘T)" onClick={p.onNewSql}>
          <FilePlus size={14} className="ico-amber" /> <span className="top-btn-label">新規SQL</span>
        </button>
        <button className="top-btn" title="SQLファイルを開く (⌘O)" onClick={p.onOpenSql}>
          <FolderOpen size={14} className="ico-amber" /> <span className="top-btn-label">開く</span>
        </button>
        <button className="top-btn" title="DB接続 (⌘K)" onClick={p.onOpenConnections}>
          <Database size={14} className="ico-blue" /> <span className="top-btn-label">DB接続</span>
        </button>
        <button
          className="top-btn"
          title="全スキーマ・全接続からテーブルを検索 (⌘P)"
          disabled={!p.hasConnectedProfiles}
          onClick={p.onOpenTableSearch}
        >
          <Search size={14} className="ico-blue" /> <span className="top-btn-label">テーブル検索</span>
        </button>
        <button className="top-btn" title="スキーマ情報を再取得" disabled={!p.hasSession} onClick={p.onRefreshSchema}>
          <RefreshCw size={14} className="ico-teal" /> <span className="top-btn-label">再取得</span>
        </button>
        <span className="bar-sep" />
        <button
          className={`top-btn ${p.isReadOnly ? "ro-active" : ""}`}
          title={p.isReadOnly ? "保護ロック中 (クリックで解除)" : "保護ロック"}
          disabled={!p.hasProfile}
          onClick={p.onToggleReadOnly}
        >
          <LockToggleIcon locked={p.isReadOnly} />
          <span className="top-btn-label">保護ロック</span>
        </button>
        <button className="top-btn" title="SQL履歴" onClick={p.onOpenHistory}>
          <Clock size={14} className="ico-slate" /> <span className="top-btn-label">SQL履歴</span>
        </button>
      </div>

      <div className="top-bar-group">
        <div className="dropdown-anchor">
          <button
            className={`top-btn ${p.toolsMenuOpen ? "menu-open" : ""}`}
            title="比較・移行・データ投入などのツール"
            onClick={(e) => {
              e.stopPropagation();
              p.onToggleToolsMenu();
            }}
          >
            <Wrench size={14} className="ico-slate" /> <span className="top-btn-label">ツール</span>
            <ChevronDown size={12} className="top-btn-caret" />
          </button>
          {p.toolsMenuOpen && (
            <div className="popup-menu right-align tools-menu" onClick={(e) => e.stopPropagation()}>
              <div className="popup-head">比較・移行</div>
              <ToolItem icon={<ArrowLeftRight size={14} className="ico-blue" />} label="データ比較..." disabled={!p.hasSession} onClick={menuItem(p.onOpenDataDiff)} />
              <ToolItem icon={<GitCompare size={14} className="ico-blue" />} label="SQLの比較実行 (処理前/処理後)..." hint="⇧⌘D" disabled={!p.hasSession} onClick={menuItem(p.onOpenCompare)} />
              <ToolItem icon={<GitBranch size={14} className="ico-purple" />} label="移行DDL..." disabled={!p.hasSession} onClick={menuItem(p.onOpenMigration)} />
              <div className="popup-sep" />
              <div className="popup-head">データの投入・出力</div>
              <ToolItem icon={<Play size={13} className="ico-green" />} label="フォルダ / 大容量SQLを一括実行..." hint="⇧⌘O" disabled={!p.hasProfile} onClick={menuItem(p.onOpenBatchRun)} />
              <ToolItem icon={<FileInput size={14} className="ico-green" />} label="CSV / Excel をテーブルに取り込み..." disabled={!p.hasSession} onClick={menuItem(p.onOpenTableImport)} />
              <ToolItem icon={<Sparkles size={14} className="ico-purple" />} label="ダミーデータ投入..." disabled={!p.hasSession} onClick={menuItem(p.onOpenDummy)} />
              <ToolItem icon={<FileDown size={14} className="ico-teal" />} label="SQLダンプ出力 (mysqldump互換)..." hint="⇧⌘B" disabled={!p.hasSession} onClick={menuItem(p.onOpenDump)} />
              <ToolItem icon={<Replace size={14} className="ico-slate" />} label="CSV / TSV ⇔ INSERT 文 変換..." hint="⌥⌘I" onClick={menuItem(p.onOpenCsv)} />
              <div className="popup-sep" />
              <div className="popup-head">テーブル構造</div>
              <ToolItem icon={<Network size={14} className="ico-purple" />} label="ER図タブを開く" hint="⌘G" disabled={!p.hasSession} onClick={menuItem(p.onOpenEr)} />
              <ToolItem icon={<TableProperties size={14} className="ico-teal" />} label="新しいテーブルを作成..." disabled={!p.hasSession} onClick={menuItem(p.onOpenNewTable)} />
              <div className="popup-sep" />
              <div className="popup-head">サーバー</div>
              <ToolItem
                icon={<Activity size={14} className="ico-amber" />}
                label="実行中のクエリ一覧 / 停止..."
                disabled={!p.canListProcesses}
                title={p.canListProcesses ? undefined : "MySQL / PostgreSQL に接続中のときに使えます"}
                onClick={menuItem(p.onOpenProcesses)}
              />
              <ToolItem
                icon={<Users size={14} className="ico-blue" />}
                label="ユーザーと権限の一覧..."
                disabled={!p.canListProcesses}
                title={p.canListProcesses ? undefined : "MySQL / PostgreSQL に接続中のときに使えます"}
                onClick={menuItem(p.onOpenPrivileges)}
              />
            </div>
          )}
        </div>
        <div className="dropdown-anchor">
          <button
            className="top-btn"
            title="定義書出力"
            disabled={!p.hasSession}
            onClick={(e) => {
              e.stopPropagation();
              p.onToggleDocMenu();
            }}
          >
            <FileText size={14} className="ico-teal" /> <span className="top-btn-label">定義書出力</span>
          </button>
          {p.docMenuOpen && (
            <div className="popup-menu right-align" onClick={(e) => e.stopPropagation()}>
              <button className="popup-item" onClick={() => p.onExportSchemaDoc("xlsx")}>
                <span>Excel (.xlsx) テーブル定義書</span>
              </button>
              <button className="popup-item" onClick={() => p.onExportSchemaDoc("md")}>
                <span>Markdown (.md) 定義書</span>
              </button>
              <button className="popup-item" onClick={() => p.onExportSchemaDoc("html")}>
                <span>HTML (.html) 定義書</span>
              </button>
              <div className="popup-sep" />
              <button className="popup-item" onClick={() => p.onExportSchemaDoc("er-html")}>
                <span>ER図 HTML (.html)</span>
              </button>
              <button className="popup-item" onClick={() => p.onExportSchemaDoc("er-xlsx")}>
                <span>ER図 Excel (.xlsx) — マップ＋関連一覧</span>
              </button>
            </div>
          )}
        </div>
        <span className="bar-sep" />
        <div className="dropdown-anchor">
          <button
            className="top-btn"
            title="メニュー"
            onClick={(e) => {
              e.stopPropagation();
              p.onToggleMoreMenu();
            }}
          >
            <Ellipsis size={14} className="ico-blue" /> <span className="top-btn-label">メニュー</span>
          </button>
          {p.moreMenuOpen && (
            <div className="popup-menu right-align" onClick={(e) => e.stopPropagation()}>
              <button className="popup-item" onClick={menuItem(p.onOpenConnections)}>
                <span>データベース接続設定...</span><span className="popup-hint">⌘K</span>
              </button>
              <button className="popup-item" onClick={menuItem(p.onNewSql)}>
                <span>新規SQLシートを作成</span><span className="popup-hint">⌘T</span>
              </button>
              <button className="popup-item" disabled={!p.hasConnectedProfiles} onClick={menuItem(p.onOpenTableSearch)}>
                <span>全スキーマからテーブルを検索...</span><span className="popup-hint">⌘P</span>
              </button>
              <div className="popup-sep" />
              <button className="popup-item" onClick={menuItem(p.onToggleSidebar)}>
                <span>データベースツリーの表示切替</span><span className="popup-hint">F12</span>
              </button>
              <button className="popup-item" onClick={menuItem(p.onToggleInspector)}>
                <span>左下プロパティペインの表示切替</span>
              </button>
              <div className="popup-sep" />
              <button className="popup-item" onClick={menuItem(p.onOpenSettings)}>
                <span>設定...</span><span className="popup-hint">⌘,</span>
              </button>
              <button className="popup-item" onClick={menuItem(p.onCheckUpdates)}>
                <span>アップデートを確認...</span>
              </button>
              <button className="popup-item" onClick={menuItem(p.onOpenHelp)}>
                <span>KiriSQL 操作ガイド...</span><span className="popup-hint">F1</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}

function ToolItem(props: {
  icon: React.ReactNode;
  label: string;
  hint?: string;
  title?: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button className="popup-item tool-item" disabled={props.disabled} title={props.title} onClick={props.onClick}>
      <span className="popup-item-label">
        <span className="tool-item-icon">{props.icon}</span>
        {props.label}
      </span>
      {props.hint && <span className="popup-hint">{props.hint}</span>}
    </button>
  );
}
