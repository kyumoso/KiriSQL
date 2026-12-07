import type { DbEngine } from "../../types";

/** 接続状態のピル表示（接続中... / 接続中 / 接続中·保護 / 未接続） */
export function ConnectionStatusPill({
  busy,
  connected,
  readOnly,
}: {
  busy: boolean;
  connected: boolean;
  readOnly: boolean;
}) {
  const cls = busy ? "connecting" : connected ? "connected" : "disconnected";
  const label = busy ? "接続中..." : connected ? (readOnly ? "接続中·保護" : "接続中") : "未接続";
  return <span className={`tree-status-pill ${cls}`}>{label}</span>;
}

/** 接続アイコン右下の状態ドットのクラス */
export function statusDotClass(busy: boolean, connected: boolean): string {
  return `db-status-dot ${busy ? "busy" : connected ? "on" : "off"}`;
}

export function engineLabel(engine: DbEngine): string {
  return engine === "mysql" ? "MySQL / MariaDB" : engine === "postgresql" ? "PostgreSQL" : "SQLite";
}
