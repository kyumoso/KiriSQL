import React, { useCallback, useMemo, useRef, useState } from "react";
import { api } from "./api";
import { BindParamsModal } from "./components/BindParamsModal";
import { ConnectionModal } from "./components/ConnectionModal";
import { ConnectionExportModal, ConnectionImportModal } from "./components/ConnectionShareModals";
import { CsvInsertModal } from "./components/CsvInsertModal";
import { TableImportModal } from "./components/TableImportModal";
import { DataDiffModal } from "./components/DataDiffModal";
import { DummyDataModal } from "./components/DummyDataModal";
import { ErDiagramPane } from "./components/ErDiagramPane";
import { HistoryModal } from "./components/HistoryModal";
import { ProcessListModal } from "./components/ProcessListModal";
import { globalLogicalMap } from "./logicalNames";
import { recordRecentConnection } from "./recentConnections";
import { StartPanel } from "./components/workspace/StartPanel";
import { TableDesignerModal } from "./components/TableDesignerModal";
import { PrivilegesModal } from "./components/PrivilegesModal";
import { MigrationDdlModal } from "./components/MigrationDdlModal";
import { ResultPane } from "./components/ResultPane";
import { SnippetsModal } from "./components/SnippetsModal";
import { SettingsModal, type SettingsCategory } from "./components/SettingsModal";
import { EnvColorsContext } from "./context/EnvColorsContext";
import { SqlBatchRunModal } from "./components/SqlBatchRunModal";
import { SqlCompareModal } from "./components/SqlCompareModal";
import { SqlDumpModal } from "./components/SqlDumpModal";
import { SqlEditorPane, type SqlEditorHandle } from "./components/SqlEditorPane";
import { SqlSafetyModal } from "./components/SqlSafetyModal";
import { TableEditorPane } from "./components/TableEditorPane";
import { TableSearchModal } from "./components/TableSearchModal";
import { DatabaseSidebar } from "./components/sidebar/DatabaseSidebar";
import { ConnectionComboBar } from "./components/workspace/ConnectionComboBar";
import { DocTabBar } from "./components/workspace/DocTabBar";
import { QueryToolbar } from "./components/workspace/QueryToolbar";
import { StatusBar } from "./components/workspace/StatusBar";
import { TableContextMenu } from "./components/workspace/TableContextMenu";
import { TopBar } from "./components/workspace/TopBar";
import { WindowResizeEdges } from "./components/workspace/WindowResizeEdges";
import { ConnectionsProvider, useConnections } from "./context/ConnectionsContext";
import { StatusProvider, useSetStatus } from "./context/StatusContext";
import { formatBasicSql } from "./excelClipboard";
import { useAppMenu } from "./hooks/useAppMenu";
import { useAppUpdater } from "./hooks/useAppUpdater";
import { UpdateModal } from "./components/UpdateModal";
import { useConnectionSharing } from "./hooks/useConnectionSharing";
import { useFileActions } from "./hooks/useFileActions";
import { useGlobalShortcuts } from "./hooks/useGlobalShortcuts";
import { useModals } from "./hooks/useModals";
import { useSqlSnippets } from "./hooks/useSqlSnippets";
import { snippetSourceSql } from "./sqlSnippets";
import { usePopupMenus } from "./hooks/usePopupMenus";
import { useSchemaTreeState } from "./hooks/useSchemaTreeState";
import { useAppSettings } from "./hooks/useAppSettings";
import { useSplitLayout } from "./hooks/useSplitLayout";
import { useSqlExecution } from "./hooks/useSqlExecution";
import { useThemeMode } from "./hooks/useThemeMode";
import { useWorkspaceTabs } from "./hooks/useWorkspaceTabs";
import {
  resolveProfileAccent,
  type ConnectionProfile,
  type HistoryEntry,
  type SchemaSnapshot,
  type TableMeta,
} from "./types";

/*
 * App の構成
 *
 *   <StatusProvider>          … ステータスバーのメッセージ (context/StatusContext)
 *     <ConnectionsProvider>   … 接続プロファイルと接続中セッション (context/ConnectionsContext)
 *       <Workspace />         … 画面全体。状態は hooks/ のカスタムフックに分けてあり、
 *                               ここではそれらをつないで各コンポーネントへ渡すだけ
 *
 * 画面の部品:
 *   TopBar / DatabaseSidebar / DocTabBar / ConnectionComboBar / QueryToolbar / StatusBar
 *   （components/workspace, components/sidebar）
 */

const EMPTY_TABLES: TableMeta[] = [];

export const App: React.FC = () => (
  <StatusProvider>
    <ConnectionsProvider>
      <Workspace />
    </ConnectionsProvider>
  </StatusProvider>
);

const Workspace: React.FC = () => {
  const setStatus = useSetStatus();
  const { themeMode, setThemeMode, dark } = useThemeMode();
  const {
    settings: appSettings,
    saveSettings: saveAppSettings,
    loaded: appSettingsLoaded,
  } = useAppSettings();
  const { profiles, sessions, connectedProfiles, connectProfile, refreshSchema, toggleReadOnly, saveProfiles } =
    useConnections();

  // 設定画面: 開く分類と、識別カラーの環境区分を変えたときの接続への反映
  const [settingsCategory, setSettingsCategory] = useState<SettingsCategory | undefined>(undefined);
  const openSettings = (category?: SettingsCategory) => {
    setSettingsCategory(category);
    modals.openModal("settings");
  };
  const tabs = useWorkspaceTabs();
  const { activeTab, updateActiveTab } = tabs;
  const tree = useSchemaTreeState();
  const layout = useSplitLayout();
  const popups = usePopupMenus();
  const modals = useModals();
  const { checkForUpdates, updateDialog, installUpdate, closeUpdateDialog } = useAppUpdater(
    appSettingsLoaded ? appSettings.updates.checkOnStartup : null
  );
  const sharing = useConnectionSharing();
  const editorRef = useRef<SqlEditorHandle | null>(null);

  const [cursorPos, setCursorPos] = useState<{ line: number; col: number }>({ line: 1, col: 1 });
  const [dumpPreselect, setDumpPreselect] = useState<string | null>(null);
  const [importPreselect, setImportPreselect] = useState<string | null>(null);
  /** テーブル設計画面の対象（table が null なら新しいテーブル） */
  const [designTarget, setDesignTarget] = useState<{
    profileId: string;
    table: { schema: string; name: string } | null;
  } | null>(null);
  const [dummyPreselect, setDummyPreselect] = useState<string | null>(null);
  const [historyItems, setHistoryItems] = useState<HistoryEntry[]>([]);
  const sqlSnippets = useSqlSnippets();
  /** スニペット画面を「エディタの SQL を保存」で開いたときの SQL（一覧として開いたときは null） */
  const [snippetSaveSql, setSnippetSaveSql] = useState<string | null>(null);

  // アクティブタブに紐づく接続
  const activeProfile = useMemo(() => {
    if (!activeTab?.boundProfileId) return null;
    return profiles.find((p) => p.id === activeTab.boundProfileId) ?? null;
  }, [activeTab, profiles]);

  const activeSession = useMemo(() => {
    if (!activeProfile) return null;
    return sessions[activeProfile.id] ?? null;
  }, [activeProfile, sessions]);

  const activeReadOnly = activeSession?.isReadOnly ?? activeProfile?.isReadOnly ?? false;
  const activeAccent = activeProfile ? resolveProfileAccent(activeProfile, appSettings.envColors) : undefined;

  // カラム名 → 論理名（結果ペイン等のヘッダ表示用）。テーブルによって論理名が違う列名は入れない
  const columnLogicalMap = useMemo(
    () => (activeSession ? globalLogicalMap(activeSession.tables) : {}),
    [activeSession]
  );

  /**
   * 接続して、アクティブタブの接続先にする。接続できたらツリーを展開する。
   * 成功時はスキーマ、失敗・キャンセル時は null を返す。
   */
  const connectAndBind = useCallback(
    async (profile: ConnectionProfile): Promise<SchemaSnapshot | null> => {
      const result = await connectProfile(profile);
      if (result.status === "cancelled") return null;
      if (result.status === "connected") {
        recordRecentConnection(profile.id);
        const schema = result.snapshot.activeSchema;
        tree.expandNodes([`conn:${profile.id}`, `sc:${profile.id}:${schema}`, `tbls:${profile.id}:${schema}`]);
      }
      // 接続に失敗しても、選んだ接続先にはタブを紐づける
      updateActiveTab({ boundProfileId: profile.id });
      return result.status === "connected" ? result.snapshot : null;
    },
    [connectProfile, tree.expandNodes, updateActiveTab]
  );

  const exec = useSqlExecution({
    activeTab,
    activeProfile,
    activeSession,
    ensureConnected: connectAndBind,
    patchTab: tabs.patchTab,
    updateActiveTab,
    editorRef,
    confirmDmlEverywhere: appSettings.execution.confirmDmlEverywhere,
  });

  // ---- タブ操作 ----

  /** 新しいSQLタブを開く。接続先を省略するとアクティブタブと同じ接続になる */
  const openSqlTab = (sql = "", title?: string, boundProfileId?: string | null, filePath?: string | null) =>
    tabs.addSqlTab({
      sql,
      title,
      boundProfileId: boundProfileId !== undefined ? boundProfileId : activeProfile?.id ?? null,
      filePath,
    });

  const openTableEditor = (profileId: string, tbl: TableMeta) => {
    tree.addRecentTable(profileId, tbl.name);
    tabs.openTableTab(profileId, tbl);
  };

  const openSelectTab = (profileId: string, tbl: TableMeta) => {
    const sess = sessions[profileId];
    const ref =
      tbl.schema && tbl.schema !== "main" && tbl.schema !== sess?.activeSchema
        ? `${tbl.schema}.${tbl.name}`
        : tbl.name;
    openSqlTab(`SELECT\n    *\nFROM ${ref}\nLIMIT 200;`, tbl.name, profileId);
  };

  const openErTab = (profileId?: string | null) => {
    const pid = profileId ?? activeProfile?.id ?? null;
    if (!pid || !sessions[pid]) {
      setStatus("データベース未接続のため ER 図を開けません。");
      return;
    }
    const prof = profiles.find((p) => p.id === pid);
    tabs.openErTab(pid, `ER図 (${prof?.name ?? "DB"})`);
  };

  const closeTab = (id: string) => {
    const closing = tabs.tabs.find((t) => t.id === id);
    if (!tabs.closeTab(id)) return;
    if (closing?.boundProfileId) {
      api.closeTabConnection(closing.boundProfileId, closing.id).catch(() => {});
    }
    exec.forgetTab(id);
  };

  const files = useFileActions({
    activeTab,
    activeProfile,
    activeSession,
    updateActiveTab,
    openSqlInNewTab: (sql, title, filePath) => openSqlTab(sql, title, undefined, filePath),
  });

  // ---- モーダルを開く ----

  const openTableSearch = () => modals.openModal("tableSearch");
  const openDump = (preselect: string | null) => {
    setDumpPreselect(preselect);
    modals.openModal("dump");
  };
  /** CSV / Excel 取り込み。preselect は "schema.table" */
  const openTableImport = (preselect: string | null) => {
    if (!activeSession) {
      setStatus("接続してから CSV / Excel の取り込みを開いてください。");
      return;
    }
    setImportPreselect(preselect);
    modals.openModal("tableImport");
  };
  const openDummy = (preselect: string | null) => {
    setDummyPreselect(preselect);
    modals.openModal("dummy");
  };
  const openHistory = async () => {
    const list = await api.loadHistory().catch(() => []);
    setHistoryItems(list);
    modals.openModal("history");
  };
  const openSnippets = () => {
    setSnippetSaveSql(null);
    modals.openModal("snippets");
  };
  /** エディタの選択範囲（無ければ全体）をスニペットとして保存する画面を開く */
  const saveSnippetFromEditor = () => {
    if (activeTab.kind !== "sql") {
      setStatus("SQL タブを開いてから保存してください。");
      return;
    }
    const ed = editorRef.current;
    const doc = ed?.getText() ?? activeTab.sql;
    const sel = ed?.getSelection() ?? { start: 0, end: 0 };
    const sqlText = snippetSourceSql(doc, sel.start, sel.end);
    if (!sqlText) {
      setStatus("保存する SQL がありません。エディタに SQL を書くか選択してください。");
      return;
    }
    setSnippetSaveSql(sqlText);
    modals.openModal("snippets");
  };
  /** スニペットをエディタに挿入。SQL タブ以外ではそのSQLで新規タブを開く */
  const insertSnippet = (sqlText: string, name?: string) => {
    if (activeTab.kind === "sql" && editorRef.current) editorRef.current.insertSnippet(sqlText);
    else openSqlTab(sqlText, name);
  };
  const openHelp = () => {
    api.openHelpHtml().catch((err) => setStatus(`ヘルプ起動エラー: ${String(err)}`));
  };
  /** F9 / 整形ボタン / 右クリック: 選択範囲があればそこだけ、なければ全文を整形 */
  const formatActiveSql = () => {
    const fmt = (sql: string) => formatBasicSql(sql, appSettings.format);
    if (editorRef.current) editorRef.current.formatSql(fmt);
    else updateActiveTab({ sql: fmt(activeTab.sql) });
  };

  // ---- キーボードショートカットとネイティブメニュー ----

  useGlobalShortcuts({
    onOpenTableSearch: openTableSearch,
    onToggleSidebar: layout.toggleSidebar,
    onOpenHelp: openHelp,
    onEscape: () => modals.closeModal("tableSearch"),
    onClosePopups: popups.closeAll,
  });

  useAppMenu({
    new_sql: () => openSqlTab(),
    open_sql: () => files.openSqlFile(),
    batch_run_files: () => {
      if (activeProfile) modals.openModal("batchRun");
      else setStatus("接続先を選択してからフォルダ/ファイル一括実行を開いてください。");
    },
    save_sql: () => files.saveSqlFile(),
    import_table_data: () => openTableImport(null),
    open_conn: () => modals.openModal("connections"),
    import_conn: () => void sharing.pickImportFile(),
    export_conn: () => sharing.openExport(),
    search_tables: openTableSearch,
    toggle_tree: layout.toggleSidebar,
    open_er: () => openErTab(),
    theme_system: () => setThemeMode("system"),
    theme_light: () => setThemeMode("light"),
    theme_dark: () => setThemeMode("dark"),
    check_updates: () => void checkForUpdates(false),
    open_settings: () => openSettings(),
    open_snippets: openSnippets,
    save_snippet: saveSnippetFromEditor,
  });

  const ctxMenu = popups.ctxMenu;

  return (
    <EnvColorsContext.Provider value={appSettings.envColors}>
    <div className="app-shell">
      <TopBar
        hasProfile={!!activeProfile}
        hasSession={!!activeSession}
        canListProcesses={!!activeSession && activeProfile?.engine !== "sqlite"}
        hasConnectedProfiles={connectedProfiles.length > 0}
        isReadOnly={!!(activeSession?.isReadOnly ?? activeProfile?.isReadOnly)}
        docMenuOpen={popups.openMenu === "doc"}
        moreMenuOpen={popups.openMenu === "more"}
        toolsMenuOpen={popups.openMenu === "tools"}
        onToggleToolsMenu={() => popups.toggleMenu("tools")}
        onToggleDocMenu={() => popups.toggleMenu("doc")}
        onToggleMoreMenu={() => popups.toggleMenu("more")}
        onCloseMenu={popups.closeMenu}
        onNewSql={() => openSqlTab()}
        onOpenSql={files.openSqlFile}
        onOpenBatchRun={() => modals.openModal("batchRun")}
        onOpenConnections={() => modals.openModal("connections")}
        onOpenTableSearch={openTableSearch}
        onRefreshSchema={() => refreshSchema(activeProfile?.id)}
        onToggleReadOnly={() => activeProfile && toggleReadOnly(activeProfile)}
        onOpenDummy={() => openDummy(null)}
        onOpenHistory={openHistory}
        onOpenProcesses={() => modals.openModal("processes")}
        onOpenPrivileges={() => modals.openModal("privileges")}
        onOpenDataDiff={() => modals.openModal("dataDiff")}
        onOpenMigration={() => modals.openModal("migration")}
        onExportSchemaDoc={(fmt) => {
          popups.closeMenu();
          void files.exportSchemaDoc(fmt);
        }}
        onOpenEr={() => openErTab()}
        onOpenCompare={() => modals.openModal("compare")}
        onOpenDump={() => openDump(null)}
        onOpenCsv={() => modals.openModal("csv")}
        onOpenTableImport={() => openTableImport(null)}
        onOpenNewTable={() => activeProfile && setDesignTarget({ profileId: activeProfile.id, table: null })}
        onToggleSidebar={layout.toggleSidebar}
        onToggleInspector={() => tree.setInspectorVisible((v) => !v)}
        onCheckUpdates={() => void checkForUpdates(false)}
        onOpenSettings={() => openSettings()}
        onOpenHelp={openHelp}
      />

      <div className="workspace-body">
        {layout.sidebarVisible && (
          <DatabaseSidebar
            width={layout.sidebarWidth}
            tree={tree}
            onHide={() => layout.setSidebarVisible(false)}
            onStartResize={layout.startSidebarDrag}
            onOpenTableSearch={openTableSearch}
            onOpenConnections={() => modals.openModal("connections")}
            onInsertColumn={(name) => editorRef.current?.insertAtCursor(name)}
            editorRef={editorRef}
            onToast={setStatus}
            onConnect={connectAndBind}
            onUseProfile={(pid) => updateActiveTab({ boundProfileId: pid })}
            onOpenTableEditor={openTableEditor}
            onOpenEr={openErTab}
            onOpenContextMenu={popups.setCtxMenu}
            onOpenSqlInNewTab={(sql, title, pid) => openSqlTab(sql, title, pid)}
            onExportProfiles={(ids) => sharing.openExport({ selectedIds: ids })}
          />
        )}

        <main className="right-workspace">
          <DocTabBar
            tabs={tabs.tabs}
            activeTabId={activeTab.id}
            sidebarVisible={layout.sidebarVisible}
            onShowSidebar={() => layout.setSidebarVisible(true)}
            onSelectTab={tabs.setActiveTabId}
            onCloseTab={closeTab}
            onAddTab={() => openSqlTab()}
          />

          {activeTab.kind === "er" && activeProfile && activeSession ? (
            <ErDiagramPane
              dbName={activeProfile.name}
              tables={activeSession.tables}
              indexes={activeSession.indexes ?? []}
              activeSchema={activeSession.activeSchema}
              onOpenTableEditor={(tbl) => openTableEditor(activeProfile.id, tbl)}
              onToast={setStatus}
            />
          ) : activeTab.kind === "table" && activeTab.tableMeta && activeProfile && activeSession ? (
            <TableEditorPane
              profileId={activeProfile.id}
              connectionName={activeProfile.name}
              engine={activeProfile.engine}
              activeSchema={activeSession.activeSchema}
              isReadOnly={activeSession.isReadOnly}
              table={activeTab.tableMeta}
              allTables={activeSession.tables}
              indexes={(activeSession.indexes ?? []).filter(
                (ix) =>
                  ix.tableName.toLowerCase() === activeTab.tableMeta!.name.toLowerCase() &&
                  (!ix.schema || !activeTab.tableMeta!.schema || ix.schema.toLowerCase() === activeTab.tableMeta!.schema.toLowerCase())
              )}
              triggers={(activeSession.triggers ?? []).filter(
                (tr) =>
                  tr.tableName.toLowerCase() === activeTab.tableMeta!.name.toLowerCase() &&
                  (!tr.schema || !activeTab.tableMeta!.schema || tr.schema.toLowerCase() === activeTab.tableMeta!.schema.toLowerCase())
              )}
              columnLogicalMap={columnLogicalMap}
              onToast={setStatus}
              onOpenSqlInNewTab={(sqlStr) => openSqlTab(sqlStr, activeTab.tableMeta?.name)}
              onOpenRelatedTable={(relName) => {
                const found = activeSession.tables.find(
                  (t) =>
                    t.name.toLowerCase() === relName.toLowerCase() ||
                    `${t.schema}.${t.name}`.toLowerCase() === relName.toLowerCase()
                );
                if (found) openTableEditor(activeProfile.id, found);
              }}
            />
          ) : (
            <>
              <ConnectionComboBar
                activeProfile={activeProfile}
                activeSession={activeSession}
                open={popups.openMenu === "connDrop"}
                onToggle={() => popups.toggleMenu("connDrop")}
                onClose={popups.closeMenu}
                onPickProfile={(p) => {
                  if (sessions[p.id]) updateActiveTab({ boundProfileId: p.id });
                  else connectAndBind(p);
                }}
                onOpenConnections={() => modals.openModal("connections")}
              />

              <QueryToolbar
                editorRef={editorRef}
                hasProfile={!!activeProfile}
                hasSession={!!activeSession}
                isExecuting={exec.isExecuting}
                inTransaction={!!exec.txState?.inTransaction}
                execMode={exec.execMode}
                runMenuOpen={popups.openMenu === "runDrop"}
                rollbackOnError={exec.rollbackOnError}
                onToggleRunMenu={() => popups.toggleMenu("runDrop")}
                moreMenuOpen={popups.openMenu === "editorMore"}
                onToggleMoreMenu={() => popups.toggleMenu("editorMore")}
                onCloseMenu={popups.closeMenu}
                onChangeExecMode={(m) => {
                  exec.setExecMode(m);
                  popups.closeMenu();
                }}
                onChangeRollbackOnError={exec.changeRollbackOnError}
                onOpenSql={files.openSqlFile}
                onSaveSql={files.saveSqlFile}
                onExecute={exec.execute}
                onCancelExecution={exec.cancelExecution}
                onOpenCsv={() => modals.openModal("csv")}
                onExplain={exec.explain}
                onOpenCompare={() => modals.openModal("compare")}
                onCommit={() => exec.runTxCommand("COMMIT;")}
                onRollback={() => exec.runTxCommand("ROLLBACK;")}
                onFormat={formatActiveSql}
                onOpenEr={() => openErTab()}
                onOpenDump={() => openDump(null)}
                onOpenSnippets={openSnippets}
                onSaveSnippet={saveSnippetFromEditor}
              />

              {/* Upper SQL Editor + Draggable Horizontal Splitter + Lower Result Pane */}
              <div className="editor-result-split" ref={layout.splitContainerRef}>
                <div
                  className="editor-pane-wrap"
                  style={{ flex: `0 0 ${Math.round(layout.editorRatio * 100)}%` }}
                >
                  <SqlEditorPane
                    value={activeTab.sql}
                    engine={activeProfile?.engine ?? "mysql"}
                    tables={activeSession?.tables ?? EMPTY_TABLES}
                    dark={dark}
                    accentColor={activeAccent}
                    errorLocation={activeTab.errorLocation}
                    onChange={(next) => updateActiveTab({ sql: next, errorLocation: null, isDirty: true })}
                    onExecute={exec.execute}
                    onFormat={formatActiveSql}
                    onCursorChange={(line, col) => setCursorPos({ line, col })}
                    editorRef={editorRef}
                    editorSettings={appSettings.editor}
                    snippets={sqlSnippets.snippets}
                  />
                </div>
                <div className="h-splitter" onMouseDown={layout.startEditorSplitDrag} />
                <div className="result-pane-wrap">
                  {connectedProfiles.length === 0 && activeTab.lastBatch.length === 0 && !exec.progress ? (
                    <StartPanel
                      profiles={profiles}
                      onConnect={(p) => void connectAndBind(p)}
                      onOpenConnections={() => modals.openModal("connections")}
                      onOpenSql={files.openSqlFile}
                      onOpenHelp={openHelp}
                    />
                  ) : (
                  <ResultPane
                    batch={activeTab.lastBatch}
                    totalMs={activeTab.lastTotalMs}
                    progress={exec.progress}
                    batchMeta={exec.txState}
                    columnLogicalMap={columnLogicalMap}
                    engine={activeProfile?.engine ?? "mysql"}
                    profileId={activeProfile?.id ?? null}
                    tabId={activeTab.id}
                    connectionName={activeProfile?.name ?? null}
                    isReadOnly={activeReadOnly}
                    tables={activeSession?.tables ?? []}
                    explainResult={exec.explainResult}
                    onRequestExplain={exec.explain}
                    onRollbackTx={() => exec.runTxCommand("ROLLBACK;")}
                    onCancelExecution={exec.cancelExecution}
                    onToast={setStatus}
                    onReloadCurrentQuery={exec.refetchResult}
                    pinnedResults={activeTab.pinnedResults ?? []}
                    onPinnedChange={(next) => updateActiveTab({ pinnedResults: next })}
                  />
                  )}
                </div>
              </div>
            </>
          )}
        </main>
      </div>

      <StatusBar
        cursorPos={cursorPos}
        sqlDelimiter={exec.sqlDelimiter}
        delimMenuOpen={popups.openMenu === "delim"}
        onToggleDelimMenu={() => popups.toggleMenu("delim")}
        onChangeDelimiter={(val) => {
          exec.changeDelimiter(val);
          popups.closeMenu();
        }}
      />

      {ctxMenu && (
        <TableContextMenu
          menu={ctxMenu}
          isFavorite={tree.favorites.includes(ctxMenu.table.name)}
          onClose={() => popups.setCtxMenu(null)}
          onOpenTableEditor={() => openTableEditor(ctxMenu.profileId, ctxMenu.table)}
          onOpenSelect={() => openSelectTab(ctxMenu.profileId, ctxMenu.table)}
          onToggleFavorite={() => tree.toggleFavorite(ctxMenu.table.name)}
          onOpenDummy={() => openDummy(ctxMenu.table.name)}
          onOpenDataDiff={() => modals.openModal("dataDiff")}
          onOpenDump={() => openDump(ctxMenu.table.name)}
          onOpenCsv={() => modals.openModal("csv")}
          onOpenTableImport={() => openTableImport(`${ctxMenu.table.schema}.${ctxMenu.table.name}`)}
          onOpenDesigner={() =>
            setDesignTarget({
              profileId: ctxMenu.profileId,
              table: { schema: ctxMenu.table.schema, name: ctxMenu.table.name },
            })
          }
        />
      )}

      {/* Modals */}
      {modals.isOpen("dataDiff") && activeProfile && activeSession && (
        <DataDiffModal
          profileId={activeProfile.id}
          engine={activeProfile.engine}
          isReadOnly={activeSession.isReadOnly}
          tables={activeSession.tables}
          onClose={() => modals.closeModal("dataDiff")}
          onToast={setStatus}
        />
      )}

      {modals.isOpen("migration") && activeProfile && activeSession && (
        <MigrationDdlModal
          dbName={activeProfile.name}
          engine={activeProfile.engine}
          tables={activeSession.tables}
          onClose={() => modals.closeModal("migration")}
          onOpenSqlInNewTab={(sqlStr) => openSqlTab(sqlStr, "Migration_DDL")}
          onToast={setStatus}
        />
      )}

      {modals.isOpen("dummy") && activeProfile && activeSession && (
        <DummyDataModal
          profileId={activeProfile.id}
          engine={activeProfile.engine}
          isReadOnly={activeSession.isReadOnly}
          environment={activeProfile.environment}
          tables={activeSession.tables}
          preselectTableName={dummyPreselect}
          onClose={() => modals.closeModal("dummy")}
          onOpenSqlInNewTab={(sqlStr) => openSqlTab(sqlStr, "Dummy_Insert")}
          onToast={setStatus}
        />
      )}

      {modals.isOpen("connections") && (
        <ConnectionModal
          profiles={profiles}
          initialSelectedId={activeProfile?.id ?? null}
          onClose={() => modals.closeModal("connections")}
          onSaveProfiles={saveProfiles}
          onConnect={async (p) => {
            await connectAndBind(p);
          }}
          onRequestImport={() => void sharing.pickImportFile()}
          onRequestExport={(list, selectedIds) => sharing.openExport({ profiles: list, selectedIds })}
          onePasswordEnabled={appSettings.onePassword.enabled}
          onOpenSettings={() => openSettings("onePassword")}
          onOpenColorSettings={() => openSettings("connections")}
        />
      )}

      {modals.isOpen("settings") && (
        <SettingsModal
          settings={appSettings}
          themeMode={themeMode}
          onChangeTheme={setThemeMode}
          onCheckUpdates={() => void checkForUpdates(false)}
          onePasswordProfileCount={profiles.filter((p) => p.onePasswordRef?.trim()).length}
          onSave={saveAppSettings}
          initialCategory={settingsCategory}
          onClose={() => modals.closeModal("settings")}
        />
      )}

      {/* 接続設定ファイル (.kiri) の書き出し・読み込み（接続設定ダイアログより手前に出す） */}
      {sharing.exportModalProps && <ConnectionExportModal {...sharing.exportModalProps} />}
      {sharing.importModalProps && <ConnectionImportModal {...sharing.importModalProps} />}

      <TableSearchModal
        open={modals.isOpen("tableSearch")}
        connectedProfiles={connectedProfiles}
        sessions={sessions}
        activeProfileId={activeProfile?.id}
        onClose={() => modals.closeModal("tableSearch")}
        onOpenTable={openTableEditor}
        onOpenSelect={openSelectTab}
        onOpenConnectionSettings={() => modals.openModal("connections")}
      />

      {modals.isOpen("csv") && (
        <CsvInsertModal
          profileId={activeProfile?.id ?? null}
          isReadOnly={activeReadOnly}
          environment={activeProfile?.environment}
          tables={activeSession?.tables ?? []}
          engine={activeProfile?.engine ?? "mysql"}
          onClose={() => modals.closeModal("csv")}
          onOpenSqlInNewTab={(sqlStr) => openSqlTab(sqlStr, "CSV_Insert")}
          onToast={setStatus}
        />
      )}

      {modals.isOpen("tableImport") && activeProfile && activeSession && (
        <TableImportModal
          profileId={activeProfile.id}
          isReadOnly={activeReadOnly}
          environment={activeProfile.environment}
          engine={activeProfile.engine}
          tables={activeSession.tables}
          preselectTable={importPreselect}
          onClose={() => modals.closeModal("tableImport")}
          onToast={setStatus}
        />
      )}

      {modals.isOpen("batchRun") && activeProfile && (
        <SqlBatchRunModal
          profile={activeProfile}
          session={activeSession}
          tabId={activeTab.id}
          defaultRollbackOnError={exec.rollbackOnError}
          onEnsureConnected={() => connectAndBind(activeProfile)}
          onRollbackTx={() => exec.runTxCommand("ROLLBACK;")}
          onCommitTx={() => exec.runTxCommand("COMMIT;")}
          onUpdateTxMeta={exec.applyFileBatchTxMeta}
          onToast={setStatus}
          onClose={() => modals.closeModal("batchRun")}
        />
      )}

      {modals.isOpen("dump") && activeProfile && activeSession && (
        <SqlDumpModal
          profile={activeProfile}
          tables={activeSession.tables}
          preselectTableName={dumpPreselect}
          onClose={() => modals.closeModal("dump")}
          onToast={setStatus}
        />
      )}

      {modals.isOpen("compare") && activeProfile && (
        <SqlCompareModal
          profileId={activeProfile.id}
          profileName={activeProfile.name}
          sqlText={activeTab.sql}
          onClose={() => modals.closeModal("compare")}
        />
      )}

      {modals.isOpen("snippets") && (
        <SnippetsModal
          snippets={sqlSnippets.snippets}
          initialSql={snippetSaveSql}
          onSave={sqlSnippets.upsertSnippet}
          onDelete={sqlSnippets.deleteSnippet}
          onInsert={(sqlText) => insertSnippet(sqlText)}
          onOpenInNewTab={(sqlText, name) => openSqlTab(sqlText, name)}
          onToast={setStatus}
          onClose={() => {
            modals.closeModal("snippets");
            setSnippetSaveSql(null);
          }}
        />
      )}

      {modals.isOpen("history") && (
        <HistoryModal
          items={historyItems}
          onClose={() => modals.closeModal("history")}
          profiles={profiles}
          activeProfileId={activeProfile?.id ?? null}
          onOpenSql={(sql) => openSqlTab(sql)}
          onInsertSql={(sql) => {
            if (activeTab.kind === "sql" && editorRef.current) editorRef.current.insertAtCursor(sql);
            else openSqlTab(sql);
          }}
          onToast={setStatus}
        />
      )}

      {modals.isOpen("processes") && activeProfile && activeSession && activeProfile.engine !== "sqlite" && (
        <ProcessListModal
          profile={activeProfile}
          isReadOnly={activeReadOnly}
          tabTitles={Object.fromEntries(tabs.tabs.map((t) => [t.id, t.title]))}
          onOpenSql={(sql) => {
            openSqlTab(sql);
            modals.closeModal("processes");
          }}
          onClose={() => modals.closeModal("processes")}
        />
      )}

      {designTarget && profiles.find((p) => p.id === designTarget.profileId) && sessions[designTarget.profileId] && (
        <TableDesignerModal
          profile={profiles.find((p) => p.id === designTarget.profileId)!}
          target={designTarget.table}
          defaultSchema={sessions[designTarget.profileId].activeSchema}
          isReadOnly={
            sessions[designTarget.profileId].isReadOnly ||
            !!profiles.find((p) => p.id === designTarget.profileId)?.isReadOnly
          }
          onOpenSql={(sql, title) => {
            openSqlTab(sql, title, designTarget.profileId);
            setDesignTarget(null);
          }}
          onExecuted={() => void refreshSchema(designTarget.profileId)}
          onToast={setStatus}
          onClose={() => setDesignTarget(null)}
        />
      )}

      {modals.isOpen("privileges") && activeProfile && activeSession && activeProfile.engine !== "sqlite" && (
        <PrivilegesModal
          profile={activeProfile}
          onToast={setStatus}
          onClose={() => modals.closeModal("privileges")}
        />
      )}

      {/* Bind Parameter Input Modal (:param / @param) */}
      {exec.pendingBind && (
        <BindParamsModal
          params={exec.pendingBind.params}
          initialValues={exec.pendingBind.values}
          onCancel={exec.cancelBind}
          onApply={exec.applyBindValues}
        />
      )}

      {/* SQL Safety Guard Confirmation Modal */}
      {exec.pendingSafety && activeProfile && (
        <SqlSafetyModal
          profile={activeProfile}
          reasons={exec.pendingSafety.assessment.reasons}
          statements={exec.pendingSafety.targets}
          preview={exec.pendingSafety.preview}
          onCancel={exec.cancelSafety}
          onConfirm={exec.confirmSafety}
        />
      )}

      {updateDialog && (
        <UpdateModal state={updateDialog} onInstall={() => void installUpdate()} onClose={closeUpdateDialog} />
      )}

      <WindowResizeEdges />
    </div>
    </EnvColorsContext.Provider>
  );
};

export default App;
