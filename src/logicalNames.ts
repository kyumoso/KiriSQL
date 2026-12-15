import type { TableMeta } from "./types";

/**
 * 列名 → 論理名の対応表。
 *
 * 同じ列名（id や name など）がテーブルごとに違う論理名を持つことがあるので、
 * 列名だけで引くと「customers.id」に「注文ID」が付くような取り違えが起きる。
 * - 全テーブル共通の表（globalLogicalMap）には、論理名が 1 通りに決まる列だけ入れる
 * - 結果ごとの表（logicalMapForSql）は、その SQL の FROM / JOIN に出てくるテーブルを
 *   先に見て、出てこない列だけ共通の表で補う
 */

/** 論理名が全テーブルで 1 通りに決まる列だけを入れた表（小文字キー） */
export function globalLogicalMap(tables: TableMeta[]): Record<string, string> {
  const seen = new Map<string, string | null>();
  for (const t of tables) {
    for (const c of t.columns) {
      if (!c.logicalComment) continue;
      const key = c.name.toLowerCase();
      const prev = seen.get(key);
      if (prev === undefined) seen.set(key, c.logicalComment);
      else if (prev !== null && prev !== c.logicalComment) seen.set(key, null);
    }
  }
  const map: Record<string, string> = {};
  for (const [k, v] of seen) if (v) map[k] = v;
  return map;
}

const IDENT = String.raw`(?:` + "`[^`]+`" + String.raw`|"[^"]+"|\[[^\]]+\]|[A-Za-z_\u0080-￿][\w$\u0080-￿]*)`;
const TABLE_REF = new RegExp(
  String.raw`\b(?:FROM|JOIN|UPDATE|INTO)\s+(${IDENT}(?:\s*\.\s*${IDENT})?)`,
  "gi"
);

function unquote(s: string): string {
  const t = s.trim();
  if ((t.startsWith("`") && t.endsWith("`")) || (t.startsWith('"') && t.endsWith('"'))) return t.slice(1, -1);
  if (t.startsWith("[") && t.endsWith("]")) return t.slice(1, -1);
  return t;
}

/** SQL の FROM / JOIN などに出てくるテーブル名を出てくる順に返す（"schema.table" は分けて返す） */
export function referencedTables(sql: string): { schema: string | null; name: string }[] {
  // コメントと文字列リテラルの中は見ない
  const cleaned = sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .replace(/'(?:[^'\\]|\\.|'')*'/g, "''");
  const out: { schema: string | null; name: string }[] = [];
  for (const m of cleaned.matchAll(TABLE_REF)) {
    const parts = m[1].split(/\s*\.\s*/).map(unquote);
    const ref = parts.length === 2 ? { schema: parts[0], name: parts[1] } : { schema: null, name: parts[0] };
    if (!out.some((r) => r.name.toLowerCase() === ref.name.toLowerCase() && r.schema === ref.schema)) out.push(ref);
  }
  return out;
}

/**
 * 結果 1 つぶんの対応表。SQL で参照しているテーブルの列を優先し（先に出てくるテーブルが勝つ）、
 * 参照テーブルに無い列（別名や式）は共通の表で補う。
 */
export function logicalMapForSql(
  tables: TableMeta[],
  sql: string | null | undefined,
  fallback: Record<string, string>,
  activeSchema?: string | null
): Record<string, string> {
  if (!sql) return fallback;
  const refs = referencedTables(sql);
  if (refs.length === 0) return fallback;
  const map: Record<string, string> = { ...fallback };
  const fromRefs: Record<string, string> = {};
  for (const ref of refs) {
    const lname = ref.name.toLowerCase();
    const candidates = tables.filter((t) => t.name.toLowerCase() === lname);
    const table =
      candidates.find((t) => ref.schema && t.schema.toLowerCase() === ref.schema.toLowerCase()) ??
      candidates.find((t) => !ref.schema && activeSchema && t.schema.toLowerCase() === activeSchema.toLowerCase()) ??
      candidates[0];
    if (!table) continue;
    for (const c of table.columns) {
      const key = c.name.toLowerCase();
      if (key in fromRefs) continue;
      // 参照テーブルの列は論理名が無くても「無い」で確定させる（他テーブルの論理名を借りない）
      fromRefs[key] = c.logicalComment ?? "";
    }
  }
  for (const [k, v] of Object.entries(fromRefs)) {
    if (v) map[k] = v;
    else delete map[k];
  }
  return map;
}
