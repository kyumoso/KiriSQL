import type { SqlSnippet } from "./types";

/** スニペットの新しいID */
export function newSnippetId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `sn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * `${名前}` / `#{名前}` の入力欄（Tab で順に移動）を含むか。
 * 含むときだけ CodeMirror の snippet として挿入し、それ以外は書いたとおりに挿入する
 * （snippet 構文の `\{` などの解釈で SQL が変わらないように）。
 */
export function hasSnippetPlaceholders(sql: string): boolean {
  return /[$#]\{[^}\n]*\}/.test(sql);
}

/** 一覧の検索。空白区切りの語がすべて「名前・メモ・SQL」のどこかに含まれるもの */
export function filterSnippets(list: SqlSnippet[], query: string): SqlSnippet[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return list;
  return list.filter((s) => {
    const hay = `${s.name}\n${s.description}\n${s.sql}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

/** 名前順（日本語も自然な順）に並べる */
export function sortSnippets(list: SqlSnippet[]): SqlSnippet[] {
  return [...list].sort((a, b) => a.name.localeCompare(b.name, "ja", { numeric: true }));
}

/** 一覧に出す SQL の 1 行目（空行・コメント行を飛ばす） */
export function snippetPreviewLine(sql: string): string {
  const lines = sql.split(/\r?\n/).map((l) => l.trim());
  return lines.find((l) => l && !l.startsWith("--")) ?? lines.find(Boolean) ?? "";
}

/** 選択範囲が無いときに保存候補にする SQL（エディタ全体の前後の空白を落としたもの） */
export function snippetSourceSql(doc: string, selStart: number, selEnd: number): string {
  const sel = selEnd > selStart ? doc.slice(selStart, selEnd) : "";
  return (sel.trim() ? sel : doc).trim();
}
