export type DbEngine = "mysql" | "postgresql" | "sqlite";
export type EnvTag = "dev" | "staging" | "prod";
export type SqlDelimiter = ";" | "/" | "GO";

export interface ConnectionProfile {
  id: string;
  name: string;
  engine: DbEngine;
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  savePassword: boolean;
  sqlitePath: string;
  isReadOnly: boolean;
  environment: EnvTag;
  colorTag: string;
  useSshTunnel: boolean;
  sshHost: string;
  sshPort: number;
  sshUser: string;
  sshIdentityFile: string;
  /** TLS に失敗したとき暗号化なしで再接続するか（未設定は true 扱い。本番タグでは常に再接続しない） */
  allowTlsFallback?: boolean;
  /** サーバー証明書の検証方法（未設定は "noVerify"） */
  tlsMode?: TlsMode;
  /** 証明書の検証に使う CA 証明書ファイル (PEM)。空なら OS が信頼する認証局を使う */
  tlsCaFile?: string;
  /** 1Password のシークレット参照 (op://保管庫/アイテム/フィールド)。空でなければ接続時に 1Password CLI で読み出す */
  onePasswordRef?: string;
}

/** noVerify: 暗号化のみ（証明書は検証しない） / verify: 証明書の認証局とホスト名を検証する */
export type TlsMode = "noVerify" | "verify";

export interface ColumnMeta {
  name: string;
  dataType: string;
  isNullable: boolean;
  defaultValue: string | null;
  isPrimaryKey: boolean;
  logicalComment: string | null;
}

export interface ForeignKeyMeta {
  constraintName: string;
  sourceColumn: string;
  targetTable: string;
  targetColumn: string;
}

export interface TableMeta {
  schema: string;
  name: string;
  tableType: "TABLE" | "VIEW" | string;
  logicalComment: string | null;
  columns: ColumnMeta[];
  foreignKeys: ForeignKeyMeta[];
}

export interface IndexMeta {
  schema: string;
  tableName: string;
  name: string;
  columns: string[];
  isUnique: boolean;
  ddl: string;
}

export interface TriggerMeta {
  schema: string;
  tableName: string;
  name: string;
  timing: string;
  event: string;
  ddl: string;
}

export interface SchemaSnapshot {
  profileId: string;
  activeSchema: string;
  availableSchemas: string[];
  tables: TableMeta[];
  indexes?: IndexMeta[];
  triggers?: TriggerMeta[];
  isReadOnly: boolean;
  /** TLS に失敗し暗号化なしで接続している場合 true */
  tlsDisabled?: boolean;
}

export interface QueryResult {
  columns: string[];
  rows: (string | null)[][];
  affectedRows: number | null;
  statusMessage: string;
  executionTimeMs: number;
  isError: boolean;
  truncated?: boolean;
}

export interface SqlErrorLocation {
  lineNumber: number;
  lineStart: number;
  lineEnd: number;
  tokenStart: number | null;
  tokenEnd: number | null;
  message: string;
}

export interface BatchStatementItem {
  sql: string;
  preview: string;
  result: QueryResult;
}

export type TransactionState = "open" | "closed" | "unknown";

export interface BatchExecutionResponse {
  items: BatchStatementItem[];
  totalMs: number;
  firstError: SqlErrorLocation | null;
  totalStatements?: number;
  stoppedAtIndex?: number | null;
  inTransaction?: boolean;
  transactionState?: TransactionState;
  autoRolledBack?: boolean;
  aborted?: boolean;
}

export interface SqlFileEntry {
  path: string;
  name: string;
  sizeBytes: number;
}

export interface FileBatchItemSummary {
  path: string;
  name: string;
  sizeBytes: number;
  status: "ok" | "error" | "pending" | "aborted" | string;
  statementsTotal: number;
  statementsExecuted: number;
  affectedRows: number;
  elapsedMs: number;
  stoppedAtStatement: number | null;
  errorMessage: string | null;
}

export interface FileBatchProgressEvent {
  jobId: string;
  currentFileIndex: number;
  totalFiles: number;
  currentFileName: string;
  currentStmtIndex: number;
  totalStmtsInFile: number;
  preview: string;
  done: boolean;
}

export interface FileBatchExecutionResponse {
  files: FileBatchItemSummary[];
  totalMs: number;
  totalAffectedRows: number;
  stoppedAtFileIndex: number | null;
  stoppedAtStatement: number | null;
  inTransaction: boolean;
  transactionState: TransactionState;
  autoRolledBack: boolean;
  aborted: boolean;
}

export interface SqlProgressEvent {
  tabId: string;
  currentIndex: number;
  totalCount: number;
  preview: string;
  completedLogs: string[];
  done: boolean;
}

export interface DumpProgressEvent {
  currentIndex: number;
  totalTables: number;
  currentTable: string;
  exportedRows: number;
  done: boolean;
}

export interface DmlProgressEvent {
  jobId: string;
  currentIndex: number;
  totalCount: number;
  preview: string;
  done: boolean;
}

export interface HistoryEntry {
  id: string;
  timestamp: string;
  profileName: string;
  engine: DbEngine;
  sql: string;
  status: string;
  isError: boolean;
  executionTimeMs: number;
}

export interface XlsxSheetInput {
  sheetTitle: string;
  columns: string[];
  logicalHeaders: string[];
  rows: (string | null)[][];
}

export interface SqlTabDoc {
  id: string;
  kind: "sql" | "table" | "er";
  title: string;
  sql: string;
  filePath?: string | null;
  tableMeta?: TableMeta | null;
  boundProfileId: string | null;
  isDirty: boolean;
  lastBatch: BatchStatementItem[];
  lastTotalMs: number;
  errorLocation: SqlErrorLocation | null;
}

export const ENV_META: Record<EnvTag, { label: string; color: string }> = {
  dev: { label: "開発", color: "#1c8c58" },
  staging: { label: "検証", color: "#c97a16" },
  prod: { label: "本番", color: "#d13438" },
};

const COLOR_TAG_MAP: Record<string, string> = {
  blue: "#2d7ff9",
  green: "#1fa368",
  amber: "#d98218",
  red: "#d93b42",
  purple: "#8e5af7",
  teal: "#17a398",
  pink: "#e04f8a",
};

export function resolveProfileAccent(p: ConnectionProfile): string {
  const tag = (p.colorTag || "").trim().toLowerCase();
  if (tag.startsWith("#")) return tag;
  if (COLOR_TAG_MAP[tag]) return COLOR_TAG_MAP[tag];
  return ENV_META[p.environment]?.color ?? "#2563eb";
}

/** 環境設定画面の「1Password」欄 */
export interface OnePasswordSettings {
  /** 接続設定でパスワードの取得元に 1Password を選べるようにする */
  enabled: boolean;
  /** op 実行ファイルの場所。空なら自動で探す */
  cliPath: string;
}

/** SQL エディタの表示 */
export interface EditorSettings {
  /** 文字サイズ (px) */
  fontSize: number;
  /** 右端で折り返す */
  lineWrapping: boolean;
  /** タブ幅（インデントの空白数） */
  tabSize: number;
}

export type KeywordCase = "upper" | "lower" | "keep";

/** SQL 整形 (F9) */
export interface FormatSettings {
  keywordCase: KeywordCase;
  /** AND / OR などを下げる空白数 */
  indentWidth: number;
}

/** アプリ全体の設定（config_dir/settings.json。外観だけは localStorage） */
export interface AppSettings {
  onePassword: OnePasswordSettings;
  editor: EditorSettings;
  format: FormatSettings;
  execution: {
    /** 1 文あたりのタイムアウト秒数。0 なら無制限（MySQL / PostgreSQL） */
    timeoutSecs: number;
  };
  updates: {
    /** 起動時に新しいバージョンを確認する */
    checkOnStartup: boolean;
  };
}

/** 「連携を確認」の結果 */
export interface OnePasswordCheck {
  cliPath: string;
  version: string;
  vaults: string[];
}
