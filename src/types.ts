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
  return COLOR_TAG_MAP[ENV_DEFAULT_COLOR[p.environment] ?? "blue"];
}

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

/** 識別カラーごとの環境区分（設定画面「識別カラー」で選ぶ）。どの色も開発 / 検証 / 本番のどれか */
export interface ColorLabel {
  color: ColorKey;
  env: EnvTag;
}

export const DEFAULT_COLOR_LABELS: ColorLabel[] = [
  { color: "green", env: "dev" },
  { color: "amber", env: "staging" },
  { color: "red", env: "prod" },
  { color: "blue", env: "dev" },
  { color: "purple", env: "staging" },
  { color: "teal", env: "dev" },
  { color: "pink", env: "staging" },
];

const ENV_TAGS: readonly string[] = ["dev", "staging", "prod"];

/** 保存済みの設定を、全色そろった既定の並びに合わせる */
export function normalizeColorLabels(list: ColorLabel[] | null | undefined): ColorLabel[] {
  return DEFAULT_COLOR_LABELS.map((d) => {
    const hit = list?.find((x) => x.color === d.color);
    if (!hit) return d;
    return { color: d.color, env: ENV_TAGS.includes(hit.env) ? hit.env : d.env };
  });
}

/** 旧データ（識別カラー「自動」）は環境区分から色を決める */
const ENV_DEFAULT_COLOR: Record<EnvTag, ColorKey> = { dev: "green", staging: "amber", prod: "red" };

/** 接続の識別カラー。任意の #rrggbb を指定している接続は null */
export function profileColorKey(p: ConnectionProfile): ColorKey | null {
  const tag = (p.colorTag || "").trim().toLowerCase();
  if (!tag) return ENV_DEFAULT_COLOR[p.environment] ?? "green";
  return (COLOR_KEYS as readonly string[]).includes(tag) ? (tag as ColorKey) : null;
}

/** 接続のラベル（識別カラーに割り当てた環境区分）。任意の #rrggbb を指定した接続は null */
export function profileEnvLabel(
  p: ConnectionProfile,
  labels: ColorLabel[]
): { env: EnvTag; text: string; color: string } | null {
  const key = profileColorKey(p);
  if (!key) return null;
  const env = labels.find((l) => l.color === key)?.env;
  if (!env) return null;
  return { env, text: ENV_META[env].label, color: colorHex(key) };
}

/**
 * 識別カラーに割り当てた環境区分から、接続の environment（本番の安全確認・TLS の判定に使う）を決める。
 */
export function environmentForColor(
  key: ColorKey | null,
  labels: ColorLabel[],
  current: EnvTag
): EnvTag {
  if (!key) return current;
  return labels.find((l) => l.color === key)?.env ?? current;
}

/** ラベル設定が変わったとき、各接続の environment を合わせ直す。変化がなければ null */
export function syncProfileEnvironments(
  profiles: ConnectionProfile[],
  labels: ColorLabel[]
): ConnectionProfile[] | null {
  let changed = false;
  const next = profiles.map((p) => {
    const key = profileColorKey(p);
    if (!key) return p;
    const env = environmentForColor(key, labels, p.environment);
    if (env === p.environment) return p;
    changed = true;
    // 「自動」のままだと environment を変えると色も変わるので、今の色を固定してから変える
    return { ...p, colorTag: key, environment: env };
  });
  return changed ? next : null;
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
  /** 識別カラーごとのラベル名と本番扱い */
  colorLabels: ColorLabel[];
}

/** 「連携を確認」の結果 */
export interface OnePasswordCheck {
  cliPath: string;
  version: string;
  vaults: string[];
}
