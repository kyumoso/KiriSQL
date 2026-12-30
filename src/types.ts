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
  /** 接続一覧で入れるフォルダ名。空・未設定ならフォルダに入れない */
  folder?: string;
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
  /** 列ごとの DB 上の型名（"VARCHAR" "INT4" など。分からない列は空文字）。右寄せやコピー時の数値判定に使う */
  columnTypes?: string[];
}

/** EXPLAIN の結果。MySQL / PostgreSQL では JSON 形式の実行計画も付く（ツリー表示用） */
export interface ExplainResult extends QueryResult {
  planFormat?: "mysql" | "postgresql" | null;
  planJson?: string | null;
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
  /** 行を Rust 側にも保管しているときの ID（コピー・ファイル出力で行を送り返さずに済む） */
  resultId?: string;
  /** 実行したときの DB / スキーマ（結果を編集するとき、どのテーブルの行かを決めるのに使う） */
  schema?: string;
}

/** 結果グリッドの編集を反映する 1 文 */
export interface ResultEditStatement {
  sql: string;
  /** UPDATE / DELETE。ちょうど 1 行に当たらなければ全部取り消す */
  expectOneRow: boolean;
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

/** ユーザーが保存した「よく使うSQL」（config_dir/snippets.json） */
export interface SqlSnippet {
  id: string;
  /** 一覧と補完に出る名前 */
  name: string;
  /** 補足メモ（任意） */
  description: string;
  sql: string;
  /** 最終更新（UNIX ミリ秒） */
  updatedAt: number;
}

export interface HistoryEntry {
  id: string;
  /** 最後に実行した時刻 (YYYY-MM-DD HH:MM:SS) */
  timestamp: string;
  profileName: string;
  /** v1.3.6 までの履歴では null */
  profileId: string | null;
  /** 実行したときの DB（PostgreSQL はスキーマ）。v1.3.6 までの履歴では null */
  schema: string | null;
  /** 同じ接続・同じ DB で、同じ SQL を実行した回数 */
  runCount: number;
  engine: DbEngine;
  sql: string;
  status: string;
  isError: boolean;
  executionTimeMs: number;
}

export interface XlsxSheetInput {
  sheetTitle: string;
  columns: string[];
  /** 列の型名。文字列型の列は数字だけの値でも文字列で書く */
  columnTypes?: string[];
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
  /** ピン留めした結果（保存しない。アプリを閉じると消える） */
  pinnedResults?: import("./resultCompare").PinnedResult[];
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

/** 識別カラーの並び（接続設定・設定画面の表示順） */
export const COLOR_KEYS = ["green", "amber", "red", "blue", "purple", "teal", "pink"] as const;
export type ColorKey = (typeof COLOR_KEYS)[number];

export const COLOR_NAMES: Record<ColorKey, string> = {
  blue: "ブルー",
  green: "グリーン",
  amber: "アンバー",
  red: "レッド",
  purple: "パープル",
  teal: "ティール",
  pink: "ピンク",
};

export function colorHex(key: ColorKey): string {
  return COLOR_TAG_MAP[key];
}

/** 識別カラー「自動」のときに使う、環境区分ごとの色（設定画面で変更できる） */
export type EnvColors = Record<EnvTag, ColorKey>;

export const DEFAULT_ENV_COLORS: EnvColors = { dev: "green", staging: "amber", prod: "red" };

const ENV_TAGS: EnvTag[] = ["dev", "staging", "prod"];

/** 保存済みの値を補い、知らない色は既定に戻す */
export function normalizeEnvColors(v: Partial<Record<string, string>> | null | undefined): EnvColors {
  const out = { ...DEFAULT_ENV_COLORS };
  for (const env of ENV_TAGS) {
    const c = v?.[env];
    if (c && (COLOR_KEYS as readonly string[]).includes(c)) out[env] = c as ColorKey;
  }
  return out;
}

/** 接続の色。識別カラーが「自動」なら環境区分の色を使う */
export function resolveProfileAccent(
  p: ConnectionProfile,
  envColors: EnvColors = DEFAULT_ENV_COLORS
): string {
  const tag = (p.colorTag || "").trim().toLowerCase();
  if (tag.startsWith("#")) return tag;
  if (COLOR_TAG_MAP[tag]) return COLOR_TAG_MAP[tag];
  return COLOR_TAG_MAP[envColors[p.environment] ?? "blue"] ?? "#2563eb";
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
  /** エディタ上部に桁数ルーラーを出す */
  showRuler: boolean;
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
    /** 本番以外の接続でも、UPDATE / DELETE の前に対象の行を確認する */
    confirmDmlEverywhere: boolean;
  };
  updates: {
    /** 起動時に新しいバージョンを確認する */
    checkOnStartup: boolean;
  };
  /** 識別カラー「自動」のときの、環境区分ごとの色 */
  envColors: EnvColors;
}

/** UPDATE / DELETE の対象になる行を、実行前に調べた結果（1 文分） */
export interface DmlPreviewItem {
  /** 実行される文の中で何番目か（0 始まり） */
  statementIndex: number;
  kind: "update" | "delete";
  /** 条件に当たる行数。数えられなかったときは null */
  count: number | null;
  /** MySQL の結合を含む文で、件数が結合したあとの行数になっている */
  joined: boolean;
  limited: boolean;
  /** 前にある更新文の結果を含んでいない */
  afterWrites: boolean;
  columns: string[];
  rows: (string | null)[][];
  changedColumns: string[];
  /** 確認できなかった理由 */
  unavailable: string | null;
}

export interface DmlPreviewResponse {
  items: DmlPreviewItem[];
  /** 数が多いため調べなかった UPDATE / DELETE の数 */
  skipped: number;
}

/** 「連携を確認」の結果 */
export interface OnePasswordCheck {
  cliPath: string;
  version: string;
  vaults: string[];
}

/** CSV / Excel 取り込み: 読み込んだファイル */
export interface ImportSource {
  kind: "text" | "workbook";
  text: string | null;
  encoding: string | null;
  sheets: { name: string; rows: string[][] }[];
}

export interface ImportRowError {
  rowIndex: number;
  message: string;
}

export interface ImportReport {
  inserted: number;
  failedCount: number;
  errors: ImportRowError[];
  rolledBack: boolean;
  cancelled: boolean;
}

export interface ImportProgressEvent {
  jobId: string;
  processed: number;
  total: number;
  failed: number;
}

/** サーバー上の接続（MySQL: PROCESSLIST / PostgreSQL: pg_stat_activity の1行） */
export interface ServerProcess {
  /** MySQL: 接続ID / PostgreSQL: PID */
  id: number;
  user: string;
  host: string;
  database: string | null;
  /** MySQL: Command (Query / Sleep …) / PostgreSQL: state (active / idle …) */
  command: string;
  /** MySQL: State / PostgreSQL: 待機イベント */
  state: string | null;
  timeSec: number | null;
  query: string | null;
  application: string | null;
  isIdle: boolean;
  /** 一覧の取得に使った接続そのもの */
  isSelf: boolean;
  /** このアプリのタブ接続なら、そのタブID */
  tabId: string | null;
}

export interface ServerProcessList {
  processes: ServerProcess[];
  isReadOnly: boolean;
}

/** ストアドプロシージャ・関数・シーケンス（サイドバーの一覧用） */
export interface RoutineMeta {
  schema: string;
  name: string;
  kind: "PROCEDURE" | "FUNCTION" | "SEQUENCE" | string;
  /** PostgreSQL の引数（同名の関数を見分けるのにも使う）。MySQL は null */
  arguments: string | null;
  /** 関数の戻り値の型 */
  returns: string | null;
  comment: string | null;
}

/** ユーザー（PostgreSQL はロール） */
export interface DbUser {
  name: string;
  /** MySQL の接続元ホスト（PostgreSQL・MariaDB のロールは null） */
  host: string | null;
  attributes: string[];
  memberOf: string[];
}

export interface DbGrant {
  /** MySQL は user@host */
  grantee: string;
  /** GLOBAL / DATABASE / SCHEMA / TABLE / VIEW / SEQUENCE / COLUMN */
  level: string;
  object: string;
  privileges: string[];
  grantable: boolean;
}

export interface DbPrivilegeList {
  users: DbUser[];
  grants: DbGrant[];
  notes: string[];
  truncated: boolean;
}
