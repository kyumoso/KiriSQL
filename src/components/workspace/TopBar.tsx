import {
  ArrowLeftRight,
  Clock,
  Database,
  Ellipsis,
  FilePlus,
  FileText,
  FolderOpen,
  GitBranch,
  Play,
  RefreshCw,
  Search,
  Sparkles,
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
        <button
          className="top-btn"
          title="フォルダ内の .sql を名前順に一括実行 / 大容量SQLファイルを直接実行"
          disabled={!p.hasProfile}
          onClick={p.onOpenBatchRun}
        >
          <Play size={13} className="ico-green" /> <span className="top-btn-label">一括実行</span>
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
        <button className="top-btn" title="ダミーデータ投入" disabled={!p.hasSession} onClick={p.onOpenDummy}>
          <Sparkles size={14} className="ico-purple" /> <span className="top-btn-label">ダミー投入</span>
        </button>
        <button className="top-btn" title="SQL履歴" onClick={p.onOpenHistory}>
          <Clock size={14} className="ico-slate" /> <span className="top-btn-label">SQL履歴</span>
        </button>
      </div>

      <div className="top-bar-group">
        <button className="top-btn" title="データ比較" disabled={!p.hasSession} onClick={p.onOpenDataDiff}>
          <ArrowLeftRight size={14} className="ico-blue" /> <span className="top-btn-label">データ比較</span>
        </button>
        <button className="top-btn" title="移行DDL" disabled={!p.hasSession} onClick={p.onOpenMigration}>
          <GitBranch size={14} className="ico-purple" /> <span className="top-btn-label">移行DDL</span>
        </button>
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
              <button className="popup-item" disabled={!p.hasSession} onClick={menuItem(p.onOpenEr)}>
                <span>ER図タブを開く</span><span className="popup-hint">⌘G</span>
              </button>
              <button className="popup-item" disabled={!p.hasProfile} onClick={menuItem(p.onOpenBatchRun)}>
                <span>フォルダ / 大容量SQLを一括実行...</span><span className="popup-hint">⇧⌘O</span>
              </button>
              <button className="popup-item" disabled={!p.hasSession} onClick={menuItem(p.onOpenCompare)}>
                <span>SQLの比較実行 (処理前/処理後)...</span><span className="popup-hint">⇧⌘D</span>
              </button>
              <button className="popup-item" disabled={!p.hasSession} onClick={menuItem(p.onOpenDump)}>
                <span>SQLダンプ出力 (mysqldump互換)...</span><span className="popup-hint">⇧⌘B</span>
              </button>
              <button
                className="popup-item"
                disabled={!p.canListProcesses}
                title={p.canListProcesses ? undefined : "MySQL / PostgreSQL に接続中のときに使えます"}
                onClick={menuItem(p.onOpenProcesses)}
              >
                <span>実行中のクエリ一覧 / 停止...</span>
              </button>
              <button
                className="popup-item"
                disabled={!p.canListProcesses}
                title={p.canListProcesses ? undefined : "MySQL / PostgreSQL に接続中のときに使えます"}
                onClick={menuItem(p.onOpenPrivileges)}
              >
                <span>ユーザーと権限の一覧...</span>
              </button>
              <button className="popup-item" onClick={menuItem(p.onOpenCsv)}>
                <span>CSV / TSV ⇔ INSERT 文 変換...</span><span className="popup-hint">⌥⌘I</span>
              </button>
              <button className="popup-item" disabled={!p.hasSession} onClick={menuItem(p.onOpenNewTable)}>
                <span>新しいテーブルを作成...</span>
              </button>
              <button className="popup-item" disabled={!p.hasSession} onClick={menuItem(p.onOpenTableImport)}>
                <span>CSV / Excel をテーブルに取り込み...</span>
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
