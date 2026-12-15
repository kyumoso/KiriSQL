/**
 * テーブル設計画面の DDL 組み立て（CREATE TABLE / ALTER TABLE）。
 * 既存テーブルの定義は Rust の fetch_table_design（src-tauri/src/table_design.rs）で読み、
 * 画面で編集した内容との差分から ALTER を作る。ここは画面から独立した純粋な関数だけ置く。
 */
import type { DbEngine } from "./types";

export interface DesignColumn {
  name: string;
  dataType: string;
  nullable: boolean;
  /** 既定値の SQL 式（文字列は引用符付き）。空・null なら既定値なし */
  defaultExpr: string | null;
  /** MySQL の AUTO_INCREMENT */
  autoIncrement: boolean;
  /** PostgreSQL の IDENTITY ("ALWAYS" / "BY DEFAULT") */
  identity: string | null;
  /** MySQL の EXTRA の残り（ON UPDATE など）。そのまま残す */
  extra: string | null;
  /** MySQL の列の照合順序（表の既定と違うときだけ） */
  collation: string | null;
  comment: string | null;
  isPrimaryKey: boolean;
  /** 生成列。画面では編集させない */
  generated: boolean;
}

export interface TableDesign {
  schema: string;
  name: string;
  comment: string | null;
  columns: DesignColumn[];
  primaryKeyName: string | null;
}

/** 画面で編集中の列。origName が null なら新しく追加した列 */
export interface EditColumn extends DesignColumn {
  key: string;
  origName: string | null;
}

export interface EditTable {
  schema: string;
  name: string;
  comment: string;
  columns: EditColumn[];
}

export interface DdlOutput {
  statements: string[];
  /** 実行前に読んでほしい注意（データが消える・DB の制約で一部できない など） */
  warnings: string[];
}

export const qi = (name: string, engine: DbEngine) =>
  engine === "mysql" ? "`" + name.replace(/`/g, "``") + "`" : '"' + name.replace(/"/g, '""') + '"';

export const lit = (v: string, engine: DbEngine) =>
  engine === "mysql"
    ? "'" + v.replace(/\\/g, "\\\\").replace(/'/g, "''").replace(/\r/g, "\\r").replace(/\n/g, "\\n") + "'"
    : "'" + v.replace(/'/g, "''") + "'";

const tableRef = (schema: string, name: string, engine: DbEngine) =>
  schema && engine !== "sqlite" ? `${qi(schema, engine)}.${qi(name, engine)}` : qi(name, engine);

const blank = (s: string | null | undefined) => !s || !s.trim();
const sameText = (a: string | null | undefined, b: string | null | undefined) => (a ?? "").trim() === (b ?? "").trim();
const sameType = (a: string, b: string) => a.trim().toLowerCase().replace(/\s+/g, " ") === b.trim().toLowerCase().replace(/\s+/g, " ");

/** 型の候補（入力欄の補完用） */
export const TYPE_SUGGESTIONS: Record<DbEngine, string[]> = {
  mysql: [
    "int", "bigint", "smallint", "tinyint(1)", "decimal(10,2)", "double", "varchar(255)", "char(10)", "text",
    "mediumtext", "longtext", "date", "datetime", "timestamp", "time", "json", "blob", "enum('a','b')",
  ],
  postgresql: [
    "integer", "bigint", "smallint", "numeric(10,2)", "double precision", "boolean", "varchar(255)",
    "character varying(255)", "char(10)", "text", "date", "timestamp", "timestamptz", "time", "uuid", "jsonb",
    "bytea",
  ],
  sqlite: ["INTEGER", "REAL", "TEXT", "BLOB", "NUMERIC"],
};

/** MySQL の列定義（CREATE と MODIFY / CHANGE で共通） */
function mysqlColumnDef(c: DesignColumn): string {
  let s = `${qi(c.name, "mysql")} ${c.dataType.trim()}`;
  if (c.collation) s += ` COLLATE ${c.collation}`;
  s += c.nullable ? " NULL" : " NOT NULL";
  if (!blank(c.defaultExpr)) s += ` DEFAULT ${c.defaultExpr!.trim()}`;
  if (c.autoIncrement) s += " AUTO_INCREMENT";
  if (c.extra) s += ` ${c.extra}`;
  if (!blank(c.comment)) s += ` COMMENT ${lit(c.comment!, "mysql")}`;
  return s;
}

function pgColumnDef(c: DesignColumn): string {
  let s = `${qi(c.name, "postgresql")} ${c.dataType.trim()}`;
  if (c.identity) s += ` GENERATED ${c.identity} AS IDENTITY`;
  else if (!blank(c.defaultExpr)) s += ` DEFAULT ${c.defaultExpr!.trim()}`;
  if (!c.nullable) s += " NOT NULL";
  return s;
}

function sqliteColumnDef(c: DesignColumn, inlinePk: boolean): string {
  let s = `${qi(c.name, "sqlite")} ${c.dataType.trim()}`;
  if (inlinePk) s += " PRIMARY KEY" + (c.autoIncrement ? " AUTOINCREMENT" : "");
  if (!c.nullable && !inlinePk) s += " NOT NULL";
  if (!blank(c.defaultExpr)) s += ` DEFAULT ${c.defaultExpr!.trim()}`;
  return s;
}

/** 入力の誤り（空の名前・重複など）。空配列なら DDL を作れる */
export function validateDesign(t: EditTable): string[] {
  const errs: string[] = [];
  if (blank(t.name)) errs.push("テーブル名を入力してください。");
  if (t.columns.length === 0) errs.push("列を 1 つ以上追加してください。");
  const seen = new Set<string>();
  t.columns.forEach((c, i) => {
    if (blank(c.name)) errs.push(`${i + 1} 行目: 列名を入力してください。`);
    else {
      const k = c.name.trim().toLowerCase();
      if (seen.has(k)) errs.push(`列名「${c.name}」が重複しています。`);
      seen.add(k);
    }
    if (blank(c.dataType)) errs.push(`${c.name || `${i + 1} 行目`}: 型を入力してください。`);
  });
  return errs;
}

export function buildCreateTable(engine: DbEngine, t: EditTable): DdlOutput {
  const cols = t.columns.map((c) => ({ ...c, name: c.name.trim() }));
  const pk = cols.filter((c) => c.isPrimaryKey);
  const ref = tableRef(t.schema, t.name.trim(), engine);
  const statements: string[] = [];
  const warnings: string[] = [];
  if (engine === "mysql") {
    const lines = cols.map((c) => "    " + mysqlColumnDef(c));
    if (pk.length) lines.push(`    PRIMARY KEY (${pk.map((c) => qi(c.name, engine)).join(", ")})`);
    let s = `CREATE TABLE ${ref} (\n${lines.join(",\n")}\n)`;
    if (!blank(t.comment)) s += ` COMMENT=${lit(t.comment, engine)}`;
    statements.push(s + ";");
    if (cols.some((c) => c.autoIncrement && !c.isPrimaryKey))
      warnings.push("AUTO_INCREMENT の列は主キー（またはインデックス）にする必要があります。");
  } else if (engine === "postgresql") {
    const lines = cols.map((c) => "    " + pgColumnDef(c));
    if (pk.length) lines.push(`    PRIMARY KEY (${pk.map((c) => qi(c.name, engine)).join(", ")})`);
    statements.push(`CREATE TABLE ${ref} (\n${lines.join(",\n")}\n);`);
    if (!blank(t.comment)) statements.push(`COMMENT ON TABLE ${ref} IS ${lit(t.comment, engine)};`);
    for (const c of cols)
      if (!blank(c.comment)) statements.push(`COMMENT ON COLUMN ${ref}.${qi(c.name, engine)} IS ${lit(c.comment!, engine)};`);
  } else {
    // SQLite: 主キーが 1 列ならその列に PRIMARY KEY を付ける（INTEGER なら rowid の別名になる）
    const inline = pk.length === 1 ? pk[0].name : null;
    const lines = cols.map((c) => "    " + sqliteColumnDef(c, c.name === inline));
    if (pk.length > 1) lines.push(`    PRIMARY KEY (${pk.map((c) => qi(c.name, engine)).join(", ")})`);
    statements.push(`CREATE TABLE ${ref} (\n${lines.join(",\n")}\n);`);
    if (!blank(t.comment) || cols.some((c) => !blank(c.comment)))
      warnings.push("SQLite にはコメントが無いため、論理名は保存されません。");
  }
  return { statements, warnings };
}

/** 既存テーブル（orig）と編集後（next）の差分から ALTER 文を作る */
export function buildAlterTable(engine: DbEngine, orig: TableDesign, next: EditTable): DdlOutput {
  const statements: string[] = [];
  const warnings: string[] = [];
  const newName = next.name.trim();
  const renamedTable = newName !== orig.name;
  const origRef = tableRef(orig.schema, orig.name, engine);
  const ref = tableRef(orig.schema, newName, engine);
  const origByName = new Map(orig.columns.map((c) => [c.name, c] as const));
  const kept = next.columns.filter((c) => c.origName !== null && origByName.has(c.origName));
  const keptNames = new Set(kept.map((c) => c.origName!));
  const dropped = orig.columns.filter((c) => !keptNames.has(c.name));
  const added = next.columns.filter((c) => c.origName === null || !origByName.has(c.origName));
  const pkBefore = orig.columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
  const pkAfter = next.columns.filter((c) => c.isPrimaryKey).map((c) => c.name.trim());
  // 主キーの列が改名されただけなら付け替えは要らない
  const pkAfterOrigNames = next.columns
    .filter((c) => c.isPrimaryKey)
    .map((c) => (c.origName && origByName.has(c.origName) ? c.origName : `\u0000new:${c.name}`));
  const pkChanged = pkBefore.join("\u0000") !== pkAfterOrigNames.join("\u0000");

  if (dropped.length)
    warnings.push(`列 ${dropped.map((c) => c.name).join(", ")} を削除します。中のデータは元に戻せません。`);

  if (engine === "mysql") {
    const clauses: string[] = [];
    if (renamedTable) statements.push(`RENAME TABLE ${origRef} TO ${ref};`);
    for (const c of dropped) clauses.push(`DROP COLUMN ${qi(c.name, engine)}`);
    if (pkChanged && pkBefore.length) clauses.push("DROP PRIMARY KEY");

    // 並べ替え: 元の並びを最も多く保てる列（最長増加部分列）はそのまま、それ以外の列だけ位置を指定する
    const origIndex = new Map(orig.columns.map((c, i) => [c.name, i] as const));
    const stay = longestIncreasing(kept.map((c) => origIndex.get(c.origName!)!)).map((i) => kept[i].origName!);
    const stays = new Set(stay);
    let prevNew: string | null = null; // 編集後の並びで直前の列（新しい名前）
    for (const c of next.columns) {
      const name = c.name.trim();
      const pos = prevNew === null ? " FIRST" : ` AFTER ${qi(prevNew, engine)}`;
      const def = mysqlColumnDef({ ...c, name });
      if (c.origName === null || !origByName.has(c.origName)) {
        clauses.push(`ADD COLUMN ${def}${pos}`);
      } else {
        const o = origByName.get(c.origName)!;
        const moved = !stays.has(c.origName);
        const changed =
          !sameType(o.dataType, c.dataType) ||
          o.nullable !== c.nullable ||
          !sameText(o.defaultExpr, c.defaultExpr) ||
          o.autoIncrement !== c.autoIncrement ||
          !sameText(o.comment, c.comment) ||
          !sameText(o.extra, c.extra) ||
          !sameText(o.collation, c.collation);
        if (name !== o.name) clauses.push(`CHANGE COLUMN ${qi(o.name, engine)} ${def}${moved ? pos : ""}`);
        else if (changed || moved) clauses.push(`MODIFY COLUMN ${def}${moved ? pos : ""}`);
        if (!sameType(o.dataType, c.dataType))
          warnings.push(`列 ${o.name} の型を ${o.dataType} → ${c.dataType} に変えます。入らない値は切り詰め・エラーになります。`);
      }
      prevNew = name;
    }
    if (pkChanged && pkAfter.length) clauses.push(`ADD PRIMARY KEY (${pkAfter.map((n) => qi(n, engine)).join(", ")})`);
    if (!sameText(orig.comment, next.comment)) clauses.push(`COMMENT = ${lit(next.comment ?? "", engine)}`);
    if (clauses.length) statements.push(`ALTER TABLE ${ref}\n    ${clauses.join(",\n    ")};`);
    return { statements, warnings };
  }

  if (engine === "postgresql") {
    const q = (n: string) => qi(n, engine);
    if (renamedTable) statements.push(`ALTER TABLE ${origRef} RENAME TO ${q(newName)};`);
    if (pkChanged && pkBefore.length) {
      statements.push(`ALTER TABLE ${ref} DROP CONSTRAINT ${q(orig.primaryKeyName || `${orig.name}_pkey`)};`);
    }
    for (const c of dropped) statements.push(`ALTER TABLE ${ref} DROP COLUMN ${q(c.name)};`);
    for (const c of kept) {
      const o = origByName.get(c.origName!)!;
      const name = c.name.trim();
      if (name !== o.name) statements.push(`ALTER TABLE ${ref} RENAME COLUMN ${q(o.name)} TO ${q(name)};`);
      const col = `ALTER TABLE ${ref} ALTER COLUMN ${q(name)}`;
      if (!sameType(o.dataType, c.dataType)) {
        statements.push(`${col} TYPE ${c.dataType.trim()} USING ${q(name)}::${c.dataType.trim()};`);
        warnings.push(`列 ${o.name} の型を ${o.dataType} → ${c.dataType} に変えます。変換できない値があるとエラーになります。`);
      }
      if ((o.identity ?? "") !== (c.identity ?? "")) {
        if (o.identity) statements.push(`${col} DROP IDENTITY IF EXISTS;`);
        if (c.identity) statements.push(`${col} ADD GENERATED ${c.identity} AS IDENTITY;`);
      }
      if (!c.identity && !sameText(o.defaultExpr, c.defaultExpr)) {
        statements.push(blank(c.defaultExpr) ? `${col} DROP DEFAULT;` : `${col} SET DEFAULT ${c.defaultExpr!.trim()};`);
      }
      if (o.nullable !== c.nullable && !c.isPrimaryKey) statements.push(`${col} ${c.nullable ? "DROP" : "SET"} NOT NULL;`);
      if (!sameText(o.comment, c.comment))
        statements.push(`COMMENT ON COLUMN ${ref}.${q(name)} IS ${blank(c.comment) ? "NULL" : lit(c.comment!, engine)};`);
    }
    for (const c of added) {
      statements.push(`ALTER TABLE ${ref} ADD COLUMN ${pgColumnDef({ ...c, name: c.name.trim() })};`);
      if (!blank(c.comment))
        statements.push(`COMMENT ON COLUMN ${ref}.${q(c.name.trim())} IS ${lit(c.comment!, engine)};`);
    }
    if (pkChanged && pkAfter.length) statements.push(`ALTER TABLE ${ref} ADD PRIMARY KEY (${pkAfter.map(q).join(", ")});`);
    if (!sameText(orig.comment, next.comment))
      statements.push(`COMMENT ON TABLE ${ref} IS ${blank(next.comment) ? "NULL" : lit(next.comment, engine)};`);
    // 既存の列の並べ替えは PostgreSQL ではできない
    const origOrder = orig.columns.filter((c) => keptNames.has(c.name)).map((c) => c.name);
    const newOrder = kept.map((c) => c.origName!);
    if (origOrder.join("\u0000") !== newOrder.join("\u0000"))
      warnings.push("PostgreSQL では既存の列の並び順は変えられないため、並べ替えは反映しません（追加した列は末尾に入ります）。");
    else if (added.some((c) => next.columns.indexOf(c) < next.columns.length - added.length))
      warnings.push("PostgreSQL では列は末尾にしか追加できないため、追加した列は末尾に入ります。");
    return { statements, warnings };
  }

  // SQLite: 名前の変更・列の追加と削除だけ。型や制約の変更はテーブルの作り直しが必要
  const q = (n: string) => qi(n, engine);
  if (renamedTable) statements.push(`ALTER TABLE ${origRef} RENAME TO ${q(newName)};`);
  for (const c of kept) {
    const o = origByName.get(c.origName!)!;
    const name = c.name.trim();
    if (name !== o.name) statements.push(`ALTER TABLE ${ref} RENAME COLUMN ${q(o.name)} TO ${q(name)};`);
    if (!sameType(o.dataType, c.dataType) || o.nullable !== c.nullable || !sameText(o.defaultExpr, c.defaultExpr))
      warnings.push(`SQLite では列 ${o.name} の型・NULL・既定値は変更できません（テーブルの作り直しが必要です）。この変更は反映しません。`);
  }
  for (const c of dropped) statements.push(`ALTER TABLE ${ref} DROP COLUMN ${q(c.name)};`);
  for (const c of added) {
    if (c.isPrimaryKey) warnings.push(`SQLite では主キーの列 ${c.name} を後から追加できません。`);
    statements.push(`ALTER TABLE ${ref} ADD COLUMN ${sqliteColumnDef({ ...c, name: c.name.trim() }, false)};`);
  }
  if (pkChanged) warnings.push("SQLite では主キーを変更できません（テーブルの作り直しが必要です）。この変更は反映しません。");
  return { statements, warnings };
}

/** 最長増加部分列の位置（並べ替えで動かさなくてよい列を決めるのに使う） */
function longestIncreasing(a: number[]): number[] {
  const tails: number[] = [];
  const prev: number[] = new Array(a.length).fill(-1);
  for (let i = 0; i < a.length; i++) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (a[tails[mid]] < a[i]) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const out: number[] = [];
  for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = prev[i]) out.push(i);
  return out.reverse();
}

/** 既存テーブルの定義を編集用の形にする */
export function toEditTable(d: TableDesign): EditTable {
  return {
    schema: d.schema,
    name: d.name,
    comment: d.comment ?? "",
    columns: d.columns.map((c, i) => ({ ...c, key: `c${i}`, origName: c.name })),
  };
}

let keySeq = 0;
export function newEditColumn(engine: DbEngine, isFirst: boolean): EditColumn {
  keySeq++;
  if (isFirst) {
    return {
      key: `n${Date.now()}-${keySeq}`,
      origName: null,
      name: "id",
      dataType: engine === "mysql" ? "bigint" : engine === "postgresql" ? "bigint" : "INTEGER",
      nullable: false,
      defaultExpr: null,
      autoIncrement: engine === "mysql",
      identity: engine === "postgresql" ? "BY DEFAULT" : null,
      extra: null,
      collation: null,
      comment: "ID",
      isPrimaryKey: true,
      generated: false,
    };
  }
  return {
    key: `n${Date.now()}-${keySeq}`,
    origName: null,
    name: "",
    dataType: engine === "sqlite" ? "TEXT" : "varchar(255)",
    nullable: true,
    defaultExpr: null,
    autoIncrement: false,
    identity: null,
    extra: null,
    collation: null,
    comment: null,
    isPrimaryKey: false,
    generated: false,
  };
}
