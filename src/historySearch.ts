import { stripLiteralsAndComments } from "./sqlSafetyAndBind";
import type { ConnectionProfile, HistoryEntry } from "./types";

/** SQL 履歴の絞り込み */

export type HistoryKind = "read" | "write" | "ddl" | "other";
export type HistoryPeriod = "all" | "today" | "7d" | "30d";
export type HistoryOutcome = "all" | "ok" | "error";

export interface HistoryFilter {
  query: string;
  /** historyConnKey の値。空ならすべての接続 */
  conn: string;
  /** DB 名。null ならすべて、"" は DB 名の記録が無いもの */
  schema: string | null;
  period: HistoryPeriod;
  kind: HistoryKind | "all";
  outcome: HistoryOutcome;
}

export interface HistoryQuery {
  include: string[];
  exclude: string[];
}

/** 空白区切りの語に分ける。`-語` は除外、"..." は空白を含む語 */
export function parseHistoryQuery(query: string): HistoryQuery {
  const out: HistoryQuery = { include: [], exclude: [] };
  for (const m of query.toLowerCase().matchAll(/(-?)(?:"([^"]+)"|(\S+))/g)) {
    const word = m[2] ?? m[3];
    // 入力の途中の - や " だけの語は無視する
    if (!word || word === '"' || word === "-") continue;
    (m[1] ? out.exclude : out.include).push(word);
  }
  return out;
}

/** 接続を見分ける値。古い履歴には接続の ID が無いので、同じ名前の接続があればそれとみなす */
export function historyConnKey(h: HistoryEntry, profiles: ConnectionProfile[]): string {
  if (h.profileId) return h.profileId;
  return profiles.find((p) => p.name === h.profileName)?.id ?? `name:${h.profileName}`;
}

export function historyKind(h: HistoryEntry): HistoryKind {
  const sql = stripLiteralsAndComments(h.sql, h.engine).replace(/^[\s(;]+/, "");
  const first = /^[A-Za-z]+/.exec(sql)?.[0].toUpperCase() ?? "";
  if (first === "WITH") return /\b(?:INSERT|UPDATE|DELETE|MERGE|REPLACE\s+INTO)\b/i.test(sql) ? "write" : "read";
  if (/^(?:SELECT|SHOW|EXPLAIN|DESC|DESCRIBE|VALUES|TABLE)$/.test(first)) return "read";
  if (/^(?:INSERT|UPDATE|DELETE|REPLACE|MERGE|TRUNCATE|LOAD|COPY)$/.test(first)) return "write";
  if (/^(?:CREATE|ALTER|DROP|RENAME|GRANT|REVOKE|COMMENT)$/.test(first)) return "ddl";
  return "other";
}

/** 期間の始まり（履歴の時刻と同じ書き方の文字列）。「7日」は今日を含む 7 日間 */
export function periodStart(period: HistoryPeriod, now: Date): string {
  if (period === "all") return "";
  const days = { today: 1, "7d": 7, "30d": 30 }[period];
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function filterHistory(
  items: HistoryEntry[],
  f: HistoryFilter,
  profiles: ConnectionProfile[],
  now: Date
): HistoryEntry[] {
  const { include, exclude } = parseHistoryQuery(f.query);
  const from = periodStart(f.period, now);
  return items.filter((h) => {
    if (f.conn && historyConnKey(h, profiles) !== f.conn) return false;
    if (f.schema !== null && (h.schema ?? "") !== f.schema) return false;
    if (from && h.timestamp < from) return false;
    if (f.outcome !== "all" && h.isError !== (f.outcome === "error")) return false;
    if (f.kind !== "all" && historyKind(h) !== f.kind) return false;
    const text = h.sql.toLowerCase();
    return include.every((w) => text.includes(w)) && !exclude.some((w) => text.includes(w));
  });
}

/** 一致した語に色を付けるため、文字列を分ける */
export function splitMatches(text: string, words: string[]): { text: string; hit: boolean }[] {
  if (words.length === 0) return [{ text, hit: false }];
  const esc = [...words].sort((a, b) => b.length - a.length).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return text
    .split(new RegExp(`(${esc.join("|")})`, "gi"))
    .map((t, i) => ({ text: t, hit: i % 2 === 1 }))
    .filter((p) => p.text !== "");
}
