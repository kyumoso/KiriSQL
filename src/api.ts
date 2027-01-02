import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open, save } from "@tauri-apps/plugin-dialog";
import { getResultRowLimit } from "./resultRowLimit";
import type {
  AppSettings,
  OnePasswordCheck,
  BatchExecutionResponse,
  ConnectionProfile,
  DmlProgressEvent,
  DumpProgressEvent,
  FileBatchExecutionResponse,
  FileBatchProgressEvent,
  HistoryEntry,
  SqlSnippet,
  SchemaSnapshot,
  SqlFileEntry,
  SqlProgressEvent,
  XlsxSheetInput,
} from "./types";

/**
 * エディタの位置は UTF-16 単位、バックエンドは文字（コードポイント）単位なので変換する。
 * 変換しないと、絵文字などがあると後ろの位置がずれて別の文が実行対象になる。
 */
function toBackendSelection(p: { fullText: string; selectedStart: number | null; selectedEnd: number | null }) {
  const conv = (n: number | null) => (n === null ? null : Array.from(p.fullText.slice(0, n)).length);
  return { selectedStart: conv(p.selectedStart), selectedEnd: conv(p.selectedEnd) };
}

export const api = {
  loadProfiles: () => invoke<ConnectionProfile[]>("load_profiles"),
  importLegacyProfiles: () => invoke<ConnectionProfile[]>("import_legacy_profiles"),
  /** 戻り値: OS のキーチェーン等に保存できず、パスワードを保存しなかった接続名の一覧 */
  saveProfiles: (profiles: ConnectionProfile[]) =>
    invoke<string[]>("save_profiles", { profiles }),
  exportConnectionFile: (path: string, profiles: ConnectionProfile[]) =>
    invoke<number>("export_connection_file", { path, profiles }),
  readConnectionFile: (path: string) =>
    invoke<ConnectionProfile[]>("read_connection_file", { path }),
  takePendingOpenFiles: () => invoke<string[]>("take_pending_open_files"),
  /** OS から .kiri ファイルを開くよう渡されたとき（macOS で起動中にダブルクリック等） */
  onOpenKiriFiles: (cb: () => void): Promise<UnlistenFn> =>
    listen("open-kiri-files", () => cb()),
  /** ウィンドウへのファイルのドラッグ&ドロップ（ドロップされたパスを返す） */
  onFileDrop: (cb: (paths: string[]) => void): Promise<UnlistenFn> =>
    getCurrentWebview().onDragDropEvent((e) => {
      if (e.payload.type === "drop") cb(e.payload.paths);
    }),
  loadAppSettings: () => invoke<AppSettings>("load_app_settings"),
  saveAppSettings: (settings: AppSettings) =>
    invoke<void>("save_app_settings", { settings }),
  /** cliPath は画面で入力中の値（空なら自動で探す） */
  checkOnePassword: (cliPath: string) =>
    invoke<OnePasswordCheck>("check_onepassword", { cliPath }),
  loadHistory: () => invoke<HistoryEntry[]>("load_history"),
  loadSnippets: () => invoke<SqlSnippet[]>("load_snippets"),
  saveSnippets: (snippets: SqlSnippet[]) => invoke<void>("save_snippets", { snippets }),
  connectDatabase: (profile: ConnectionProfile) =>
    invoke<SchemaSnapshot>("connect_database", { profile }),
  testConnection: (profile: ConnectionProfile) =>
    invoke<string>("test_connection", { profile }),
  cancelSqlBatch: (tabId: string) =>
    invoke<void>("cancel_sql_batch", { tabId }),
  disconnectDatabase: (profileId: string) =>
    invoke<void>("disconnect_database", { profileId }),
  refreshSchema: (profileId: string) =>
    invoke<SchemaSnapshot>("refresh_schema", { profileId }),
  switchSchema: (profileId: string, schemaName: string) =>
    invoke<string>("switch_schema", { profileId, schemaName }),
  setReadOnly: (profileId: string, isReadOnly: boolean) =>
    invoke<boolean>("set_read_only", { profileId, isReadOnly }),
  fetchTableDdl: (profileId: string, schema: string, tableName: string) =>
    invoke<string>("fetch_table_ddl", { profileId, schema, tableName }),
  executeSqlBatch: (params: {
    profileId: string;
    tabId: string;
    fullText: string;
    selectedStart: number | null;
    selectedEnd: number | null;
    mode: "caret" | "from_caret" | "all" | "procedure";
    stopOnError: boolean;
    rollbackOnError?: boolean;
    /** 取得上限を個別に指定する（0 = 上限なし）。省略時はアプリ共通の設定を使う */
    maxRows?: number;
  }) =>
    // 取得上限は省略時はアプリ共通の設定（メニュー / 打ち切りバナーから変更）を渡す
    invoke<BatchExecutionResponse>("execute_sql_batch", {
      ...params,
      ...toBackendSelection(params),
      maxRows: params.maxRows ?? getResultRowLimit(),
    }),
  /** 選択範囲・キャレット位置・実行モードから決まる「これから実行される文」だけを返す（実行はしない） */
  resolveSqlTargets: (params: {
    engine: import("./types").DbEngine;
    fullText: string;
    selectedStart: number | null;
    selectedEnd: number | null;
    mode: "caret" | "from_caret" | "all" | "procedure";
  }) => invoke<string[]>("resolve_sql_targets", { ...params, ...toBackendSelection(params) }),
  /** UPDATE / DELETE の対象になる行の件数と先頭の数行を調べる（更新はしない） */
  previewDml: (params: { profileId: string; tabId: string; statements: string[] }) =>
    invoke<import("./types").DmlPreviewResponse>("preview_dml", params),
  /** OS のクリップボードの文字（無ければ空文字） */
  readClipboardText: () => invoke<string>("read_clipboard_text"),
  listSqlFilesInDir: (dirPath: string) =>
    invoke<SqlFileEntry[]>("list_sql_files_in_dir", { dirPath }),
  statSqlFiles: (paths: string[]) =>
    invoke<SqlFileEntry[]>("stat_sql_files", { paths }),
  executeSqlFilesBatch: (params: {
    profileId: string;
    tabId: string;
    filePaths: string[];
    stopOnError: boolean;
    rollbackOnError?: boolean;
    jobId: string;
  }) => invoke<FileBatchExecutionResponse>("execute_sql_files_batch", params),
  cancelFileBatch: () => invoke<void>("cancel_file_batch"),
  closeTabConnection: (profileId: string, tabId: string) =>
    invoke<void>("close_tab_connection", { profileId, tabId }),
  executeDmlBatch: (profileId: string, statements: string[], jobId?: string) =>
    invoke<number>("execute_dml_batch", { profileId, statements, jobId: jobId ?? null }),
  /** 結果グリッドの編集を、その結果を取り出したタブの接続で反映する */
  applyResultEdits: (profileId: string, tabId: string, statements: import("./types").ResultEditStatement[]) =>
    invoke<{ applied: number; inTransaction: boolean }>("apply_result_edits", { profileId, tabId, statements }),
  executeExplain: (profileId: string, sql: string) =>
    invoke<import("./types").ExplainResult>("execute_explain", { profileId, sql }),
  /** 実行中のクエリ一覧（MySQL / PostgreSQL のみ） */
  /** テーブル設計画面用に、既存テーブルの列定義を ALTER に使える形で読む */
  fetchTableDesign: (profileId: string, schema: string, table: string) =>
    invoke<import("./tableDesign").TableDesign>("fetch_table_design", { profileId, schema, table }),
  /** スキーマのストアドプロシージャ・関数・シーケンス（SQLite は空） */
  listRoutines: (profileId: string, schema: string) =>
    invoke<import("./types").RoutineMeta[]>("list_routines", { profileId, schema }),
  fetchRoutineDdl: (r: import("./types").RoutineMeta, profileId: string) =>
    invoke<string>("fetch_routine_ddl", {
      profileId,
      schema: r.schema,
      name: r.name,
      kind: r.kind,
      arguments: r.arguments,
    }),
  /** ユーザー（ロール）と権限の一覧（見るだけ） */
  listDbPrivileges: (profileId: string) =>
    invoke<import("./types").DbPrivilegeList>("list_db_privileges", { profileId }),
  listServerProcesses: (profileId: string) =>
    invoke<import("./types").ServerProcessList>("list_server_processes", { profileId }),
  /** terminate = false: クエリだけ停止 / true: 接続ごと切断。保護ロック中はエラー */
  killServerProcess: (profileId: string, processId: number, terminate: boolean) =>
    invoke<string>("kill_server_process", { profileId, processId, terminate }),
  generateSqlDump: (params: {
    profileId: string;
    tables: [string, string][];
    includeStructure: boolean;
    includeData: boolean;
    includeDrop: boolean;
    disableFk: boolean;
    wrapTransaction: boolean;
    bulkInsert: boolean;
    outputPath: string;
  }) => invoke<string>("generate_sql_dump", params),
  exportXlsx: (
    path: string,
    sheets: XlsxSheetInput[],
    includeLogicalHeaders: boolean
  ) => invoke<void>("export_xlsx", { path, sheets, includeLogicalHeaders }),
  exportSchemaDocXlsx: (
    path: string,
    dbName: string,
    tables: import("./types").TableMeta[]
  ) => invoke<void>("export_schema_doc_xlsx", { path, dbName, tables }),
  exportErXlsx: (
    path: string,
    dbName: string,
    tables: import("./types").TableMeta[]
  ) => invoke<void>("export_er_xlsx", { path, dbName, tables }),
  exportDelimited: (
    path: string,
    columns: string[],
    rows: (string | null)[][],
    isTsv: boolean
  ) => invoke<void>("export_delimited", { path, columns, rows, isTsv }),
  /** 行を Rust 側に保管している結果のコピー（result_store.rs）。保管が無ければ RESULT_NOT_STORED を含むエラー */
  copyResult: (request: {
    resultId: string;
    rowIndices: number[] | null;
    colIndices: number[] | null;
    edits: [number, number, string | null][];
    insertedRows: (string | null)[][];
    format: string;
    engine: import("./types").DbEngine;
    tableName: string | null;
    keyColumns: string[];
    logicalHeaders: string[];
    includeLogicalRow: boolean;
  }) => invoke<{ rows: number; cols: number }>("copy_result", { request }),
  exportXlsxStored: (
    path: string,
    sheets: { sheetTitle: string; resultId: string; logicalHeaders: string[] }[],
    includeLogicalHeaders: boolean
  ) => invoke<void>("export_xlsx_stored", { path, sheets, includeLogicalHeaders }),
  exportDelimitedStored: (path: string, resultId: string, isTsv: boolean) =>
    invoke<void>("export_delimited_stored", { path, resultId, isTsv }),
  getFileSize: (path: string) => invoke<number>("get_file_size", { path }),
  readTextFile: (path: string) => invoke<string>("read_text_file", { path }),
  loadImportFile: (path: string) =>
    invoke<import("./types").ImportSource>("load_import_file", { path }),
  importTableRows: (params: {
    profileId: string;
    jobId: string;
    schema: string;
    table: string;
    columns: string[];
    rows: (string | null)[][];
    skipErrors: boolean;
  }) => invoke<import("./types").ImportReport>("import_table_rows", params),
  cancelTableImport: (jobId: string) => invoke<void>("cancel_table_import", { jobId }),
  onTableImportProgress: (
    cb: (ev: import("./types").ImportProgressEvent) => void
  ): Promise<UnlistenFn> =>
    listen<import("./types").ImportProgressEvent>("table-import-progress", (e) => cb(e.payload)),
  writeTextFile: (path: string, content: string) =>
    invoke<void>("write_text_file", { path, content }),
  openHelpHtml: () => invoke<void>("open_help_html"),
  onAppMenu: (cb: (actionId: string) => void): Promise<UnlistenFn> =>
    listen<string>("app-menu", (e) => cb(e.payload)),
  onSqlProgress: (cb: (ev: SqlProgressEvent) => void): Promise<UnlistenFn> =>
    listen<SqlProgressEvent>("sql-progress", (e) => cb(e.payload)),
  onFileBatchProgress: (cb: (ev: FileBatchProgressEvent) => void): Promise<UnlistenFn> =>
    listen<FileBatchProgressEvent>("file-batch-progress", (e) => cb(e.payload)),
  onDumpProgress: (cb: (ev: DumpProgressEvent) => void): Promise<UnlistenFn> =>
    listen<DumpProgressEvent>("dump-progress", (e) => cb(e.payload)),
  runDataDiff: (request: import("./dataDiff").DataDiffRequest) =>
    invoke<import("./dataDiff").DataDiffResponse>("run_data_diff", { request }),
  cancelDataDiff: (jobId: string) => invoke<void>("cancel_data_diff", { jobId }),
  dataDiffSqlText: (diffId: string) => invoke<string>("data_diff_sql_text", { diffId }),
  applyDataDiff: (profileId: string, diffId: string, jobId: string) =>
    invoke<number>("apply_data_diff", { profileId, diffId, jobId }),
  releaseDataDiff: () => invoke<void>("release_data_diff"),
  onDataDiffProgress: (cb: (ev: import("./dataDiff").DataDiffProgress) => void): Promise<UnlistenFn> =>
    listen<import("./dataDiff").DataDiffProgress>("data-diff-progress", (e) => cb(e.payload)),
  onDmlProgress: (cb: (ev: DmlProgressEvent) => void): Promise<UnlistenFn> =>
    listen<DmlProgressEvent>("dml-progress", (e) => cb(e.payload)),
  openFileDialog: (filters?: { name: string; extensions: string[] }[]) =>
    open({ multiple: false, filters }),
  openMultiFilesDialog: (filters?: { name: string; extensions: string[] }[]) =>
    open({ multiple: true, filters }),
  openDirectoryDialog: () => open({ directory: true, multiple: false }),
  saveFileDialog: (
    defaultPath: string,
    filters?: { name: string; extensions: string[] }[]
  ) => save({ defaultPath, filters }),
};

/** Rust 側に結果の行が残っていないときのエラー文言（result_store.rs の NOT_FOUND と同じ） */
export const RESULT_NOT_STORED = "結果がアプリ内に残っていません";
