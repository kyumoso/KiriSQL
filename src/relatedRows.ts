import { columnKind } from "./columnTypes";
import { escapeSqlStringLiteral, isPureNumericLiteral, quoteIdent } from "./excelClipboard";
import { referencedTables } from "./logicalNames";
import { inferErRelations } from "./schemaDocExport";
import type { DbEngine, TableMeta } from "./types";

/**
 * 結果のセルから、外部キーでつながる行をたどるための対応付け。
 *
 * - parent: セルの列が外部キーのとき、参照先の行（注文の customer_id → その顧客）
 * - child : セルの列が他のテーブルから参照されているとき、参照元の行（顧客の id → その注文）
 *
 * 外部キー制約が無いテーブルでも、ER 図と同じ推定で相手が分かれば「推定」として出す。
 */

export interface TableLink {
  child: TableMeta;
  parent: TableMeta;
  /** 子の列と親の列の組（複合キーなら複数） */
  pairs: { childCol: string; parentCol: string }[];
  inferred: boolean;
}

export interface RelatedRows {
  direction: "parent" | "child";
  table: TableMeta;
  where: string;
  inferred: boolean;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const idOf = (t: TableMeta) => `${t.schema}.${t.name}`;

/** 外部キーの参照先は「テーブル名」か「スキーマ.テーブル名」。名前だけなら同じスキーマを優先する */
function findTable(tables: TableMeta[], ref: string, schema: string): TableMeta | undefined {
  const byName = tables.filter((t) => same(t.name, ref));
  return (
    tables.find((t) => same(idOf(t), ref)) ??
    byName.find((t) => same(t.schema, schema)) ??
    (byName.length === 1 ? byName[0] : undefined)
  );
}

/** スキーマ全体のテーブル同士のつながり。テーブル数が多いと重いので、呼び出し側でメモ化する */
export function buildTableLinks(tables: TableMeta[]): TableLink[] {
  const out: TableLink[] = [];
  for (const child of tables) {
    const groups = new Map<string, typeof child.foreignKeys>();
    for (const fk of child.foreignKeys) {
      const key = `${fk.constraintName}\u0000${fk.targetTable.toLowerCase()}`;
      groups.set(key, [...(groups.get(key) ?? []), fk]);
    }
    for (const fks of groups.values()) {
      const parent = findTable(tables, fks[0].targetTable, child.schema);
      // 複合キーで列の対応が一意に決まらないもの（同じ列が 2 度出てくる）は、違う行を開くので使わない
      if (!parent || new Set(fks.map((f) => f.sourceColumn.toLowerCase())).size !== fks.length) continue;
      const pks = parent.columns.filter((c) => c.isPrimaryKey);
      const pairs = fks.map((f) => ({
        childCol: f.sourceColumn,
        // SQLite は参照先の列を省略でき、その場合は主キーを指す
        parentCol: f.targetColumn || (fks.length === 1 && pks.length === 1 ? pks[0].name : ""),
      }));
      if (pairs.every((p) => p.parentCol)) out.push({ child, parent, pairs, inferred: false });
    }
  }
  const byId = new Map(tables.map((t) => [idOf(t), t]));
  for (const [childId, childCol, parentId, parentCol] of inferErRelations(tables, idOf)) {
    const child = byId.get(childId);
    const parent = byId.get(parentId);
    if (child && parent) out.push({ child, parent, pairs: [{ childCol, parentCol }], inferred: true });
  }
  return out;
}

/** 結果の列がどのテーブルのものか。FROM / JOIN のテーブルのうち 1 つだけがその列を持つときに決まる */
function ownerTable(tables: TableMeta[], sql: string, column: string, activeSchema?: string): TableMeta | null {
  const owners = new Set<TableMeta>();
  for (const ref of referencedTables(sql)) {
    const t = findTable(tables, ref.schema ? `${ref.schema}.${ref.name}` : ref.name, activeSchema ?? "");
    if (t?.columns.some((c) => same(c.name, column))) owners.add(t);
  }
  return owners.size === 1 ? [...owners][0] : null;
}

/** セル 1 つから開ける行の一覧 */
export function relatedRowsOf(args: {
  links: TableLink[];
  tables: TableMeta[];
  sql: string;
  engine: DbEngine;
  activeSchema?: string;
  columns: string[];
  row: (string | null)[];
  col: number;
}): RelatedRows[] {
  const { links, tables, sql, engine, activeSchema, columns, row, col } = args;
  const column = columns[col];
  if (column === undefined || row[col] === null || row[col] === undefined) return [];
  const owner = ownerTable(tables, sql, column, activeSchema);
  if (!owner) return [];

  const out: RelatedRows[] = [];
  const push = (direction: RelatedRows["direction"], link: TableLink) => {
    const table = direction === "parent" ? link.parent : link.child;
    const conds: string[] = [];
    for (const p of link.pairs) {
      const [fromCol, toCol] = direction === "parent" ? [p.childCol, p.parentCol] : [p.parentCol, p.childCol];
      const matches = columns.flatMap((c, i) => (same(c, fromCol) ? [i] : []));
      // 複合キーの残りの列が結果に無い・同名の列が複数あるときは、行を決められない
      const idx = same(fromCol, column) ? col : matches.length === 1 ? matches[0] : -1;
      const v = idx >= 0 ? row[idx] : null;
      if (v === null || v === undefined) return;
      const type = table.columns.find((c) => same(c.name, toCol))?.dataType;
      const lit = columnKind(type) === "numeric" && isPureNumericLiteral(v) ? v : escapeSqlStringLiteral(v, engine);
      conds.push(`${quoteIdent(toCol, engine)} = ${lit}`);
    }
    out.push({ direction, table, where: conds.join(" AND "), inferred: link.inferred });
  };
  for (const link of links) {
    if (link.child === owner && link.pairs.some((p) => same(p.childCol, column))) push("parent", link);
    if (link.parent === owner && link.pairs.some((p) => same(p.parentCol, column))) push("child", link);
  }
  return out;
}
