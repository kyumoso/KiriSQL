/** 最近接続した接続の ID（新しい順）。スタート画面の並び順に使う */
const KEY = "kirisql.recentConnections";
const MAX = 20;

export function loadRecentConnectionIds(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function recordRecentConnection(id: string): void {
  try {
    const next = [id, ...loadRecentConnectionIds().filter((x) => x !== id)].slice(0, MAX);
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // 保存できなくても困らない
  }
}

/** 最近使った順（使ったことのない接続はその後ろに元の順で）に並べる */
export function sortByRecent<T extends { id: string }>(items: T[], recent: string[]): T[] {
  const rank = new Map(recent.map((id, i) => [id, i]));
  return items
    .map((it, i) => ({ it, i }))
    .sort((a, b) => (rank.get(a.it.id) ?? MAX + a.i) - (rank.get(b.it.id) ?? MAX + b.i))
    .map((x) => x.it);
}
