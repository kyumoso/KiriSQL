// EXPLAIN の結果（MySQL/MariaDB・PostgreSQL の JSON 形式、SQLite の EXPLAIN QUERY PLAN）を
// 共通のツリー構造に変換する。UI 側（ExplainPlanView）はこのツリーだけを見て描画する。

export type PlanSeverity = "bad" | "warn" | "good";

export interface PlanNode {
  id: string;
  /** 操作名（例: Seq Scan / Nested loop / ORDER BY） */
  label: string;
  /** 対象テーブル（エイリアス付き） */
  relation?: string;
  /** 使用インデックス */
  index?: string;
  /** アクセス方法などの短いバッジ（MySQL の type=ALL など） */
  access?: string;
  /** 条件式などの補足（1 行で表示） */
  detail?: string;
  /** 推定行数 */
  rows?: number;
  /** このノード以下を含む累積コスト */
  totalCost?: number;
  /** このノード自身のコスト（子の分を除く） */
  selfCost?: number;
  severity?: PlanSeverity;
  /** 「全表走査」「filesort」などの注意書き */
  warnings: string[];
  /** 詳細パネルに出すすべての属性 */
  props: [string, string][];
  children: PlanNode[];
}

export interface ParsedPlan {
  source: "mysql" | "postgresql" | "sqlite";
  root: PlanNode;
  /** 計画全体の推定コスト（取れる場合のみ） */
  totalCost?: number;
  /** 重さの比較に使う指標（コストが取れないときは推定行数） */
  heatMetric: "cost" | "rows" | null;
  /** ノード id → 0..1 の重さ（最も重いノードが 1） */
  heat: Map<string, number>;
  /** 最も重いノード */
  hottest?: PlanNode;
  nodeCount: number;
  warningCount: number;
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type JsonObj = { [k: string]: Json };

const isObj = (v: Json | undefined): v is JsonObj =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const toNum = (v: Json | undefined): number | undefined => {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
};

const scalarText = (v: Json): string | null => {
  if (v === null) return "NULL";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v) && v.every((x) => !isObj(x) && !Array.isArray(x))) {
    return v.map((x) => (x === null ? "NULL" : String(x))).join(", ");
  }
  return null;
};

class IdGen {
  private n = 0;
  next() {
    this.n += 1;
    return `n${this.n}`;
  }
}

/* ------------------------------------------------------------------ */
/* PostgreSQL                                                          */
/* ------------------------------------------------------------------ */

const PG_DETAIL_KEYS = [
  "Index Cond",
  "Hash Cond",
  "Merge Cond",
  "Join Filter",
  "Recheck Cond",
  "Filter",
  "Sort Key",
  "Group Key",
  "Cache Key",
  "One-Time Filter",
];

function pgNode(plan: JsonObj, ids: IdGen): PlanNode {
  const type = String(plan["Node Type"] ?? "?");
  const props: [string, string][] = [];
  for (const [k, v] of Object.entries(plan)) {
    if (k === "Plans") continue;
    const t = scalarText(v);
    if (t !== null) props.push([k, t]);
  }

  let label = type;
  const joinType = typeof plan["Join Type"] === "string" ? (plan["Join Type"] as string) : "";
  if (joinType && joinType !== "Inner") label = `${type} (${joinType})`;
  const strategy = typeof plan["Strategy"] === "string" ? (plan["Strategy"] as string) : "";
  if (type === "Aggregate" && strategy && strategy !== "Plain") label = `${type} (${strategy})`;
  const rel = plan["Relation Name"];
  const alias = plan["Alias"];
  let relation: string | undefined;
  if (typeof rel === "string") {
    const schema = typeof plan["Schema"] === "string" ? `${plan["Schema"]}.` : "";
    relation = typeof alias === "string" && alias !== rel ? `${schema}${rel} ${alias}` : `${schema}${rel}`;
  } else if (typeof plan["CTE Name"] === "string") {
    relation = `CTE ${plan["CTE Name"]}`;
  } else if (typeof plan["Function Name"] === "string") {
    relation = `${plan["Function Name"]}()`;
  } else if (typeof alias === "string") {
    relation = alias;
  }
  const index = typeof plan["Index Name"] === "string" ? (plan["Index Name"] as string) : undefined;
  if (typeof plan["Subplan Name"] === "string") label = `${label} — ${plan["Subplan Name"]}`;

  const details: string[] = [];
  for (const k of PG_DETAIL_KEYS) {
    const t = plan[k] === undefined ? null : scalarText(plan[k]);
    if (t) details.push(`${k}: ${t}`);
  }

  const children = Array.isArray(plan["Plans"])
    ? (plan["Plans"] as Json[]).filter(isObj).map((p) => pgNode(p, ids))
    : [];

  const totalCost = toNum(plan["Total Cost"]);
  let selfCost: number | undefined;
  if (totalCost !== undefined) {
    const childSum = children.reduce((s, c) => s + (c.totalCost ?? 0), 0);
    selfCost = Math.max(0, totalCost - childSum);
  }

  const warnings: string[] = [];
  let severity: PlanSeverity | undefined;
  if (type === "Seq Scan" || type === "Parallel Seq Scan") {
    severity = "bad";
    warnings.push("全表走査");
  } else if (/Index (Only )?Scan|Bitmap Index Scan/.test(type)) {
    severity = "good";
  } else if (type === "Sort" || type === "Incremental Sort") {
    severity = "warn";
    warnings.push("ソート");
  } else if (type === "Materialize") {
    severity = "warn";
    warnings.push("一時的に実体化");
  }
  if (typeof plan["Sort Method"] === "string" && /external/i.test(plan["Sort Method"] as string)) {
    severity = "bad";
    warnings.push("ディスクソート");
  }

  return {
    id: ids.next(),
    label,
    relation,
    index,
    detail: details.join("  ·  ") || undefined,
    rows: toNum(plan["Plan Rows"]),
    totalCost,
    selfCost,
    severity,
    warnings,
    props,
    children,
  };
}

function parsePostgres(json: Json, ids: IdGen): PlanNode | null {
  const top = Array.isArray(json) ? json[0] : json;
  if (!isObj(top) || !isObj(top["Plan"])) return null;
  const root = pgNode(top["Plan"], ids);
  for (const [k, v] of Object.entries(top)) {
    if (k === "Plan") continue;
    const t = scalarText(v);
    if (t !== null) root.props.push([k, t]);
  }
  return root;
}

/* ------------------------------------------------------------------ */
/* MySQL / MariaDB                                                     */
/* ------------------------------------------------------------------ */

const MYSQL_LABELS: Record<string, string> = {
  query_block: "クエリブロック",
  nested_loop: "Nested loop（結合）",
  ordering_operation: "ORDER BY",
  grouping_operation: "GROUP BY",
  duplicates_removal: "DISTINCT（重複除去）",
  windowing: "ウィンドウ関数",
  union_result: "UNION",
  query_specifications: "UNION の各 SELECT",
  materialized_from_subquery: "派生テーブル（実体化）",
  materialized: "サブクエリ（実体化）",
  attached_subqueries: "サブクエリ",
  optimized_away_subqueries: "最適化で除去されたサブクエリ",
  order_by_subqueries: "ORDER BY 内のサブクエリ",
  group_by_subqueries: "GROUP BY 内のサブクエリ",
  having_subqueries: "HAVING 内のサブクエリ",
  select_list_subqueries: "SELECT 句のサブクエリ",
  update_value_subqueries: "SET 句のサブクエリ",
  subqueries: "サブクエリ",
  filesort: "ソート（filesort）",
  temporary_table: "一時テーブル",
  read_sorted_file: "ソート済みファイル読込",
  buffer_result: "結果のバッファリング",
  having_condition: "HAVING",
  inputs: "入力",
};

const MYSQL_ACCESS: Record<string, { text: string; severity: PlanSeverity; warn?: string }> = {
  ALL: { text: "全表走査", severity: "bad", warn: "全表走査" },
  index: { text: "インデックス全走査", severity: "warn", warn: "インデックス全走査" },
  range: { text: "範囲検索", severity: "good" },
  ref: { text: "インデックス参照", severity: "good" },
  eq_ref: { text: "一意参照", severity: "good" },
  const: { text: "定数", severity: "good" },
  system: { text: "定数", severity: "good" },
  ref_or_null: { text: "インデックス参照", severity: "good" },
  index_merge: { text: "インデックスマージ", severity: "good" },
  unique_subquery: { text: "一意サブクエリ", severity: "good" },
  index_subquery: { text: "インデックスサブクエリ", severity: "good" },
  fulltext: { text: "全文検索", severity: "good" },
};

/** {table: {...}} のように「オブジェクト 1 つだけを持つ」要素を剥がす */
function unwrapElement(el: JsonObj, ids: IdGen): PlanNode {
  const objKeys = Object.keys(el).filter((k) => isObj(el[k]));
  if (objKeys.length === 1 && !("operation" in el) && !("table_name" in el)) {
    const k = objKeys[0];
    const node = mysqlNode(k, el[k] as JsonObj, ids);
    for (const [sk, sv] of Object.entries(el)) {
      if (sk === k) continue;
      const t = scalarText(sv);
      if (t !== null) node.props.unshift([sk, t]);
    }
    return node;
  }
  return mysqlNode("item", el, ids);
}

function mysqlNode(key: string, obj: JsonObj, ids: IdGen): PlanNode {
  const props: [string, string][] = [];
  const children: PlanNode[] = [];
  const warnings: string[] = [];
  let severity: PlanSeverity | undefined;

  for (const [k, v] of Object.entries(obj)) {
    if (k === "cost_info" && isObj(v)) {
      for (const [ck, cv] of Object.entries(v)) {
        const t = scalarText(cv);
        if (t !== null) props.push([`cost_info.${ck}`, t]);
      }
      continue;
    }
    const t = scalarText(v);
    if (t !== null) {
      props.push([k, t]);
      continue;
    }
    if (isObj(v)) {
      children.push(mysqlNode(k, v, ids));
    } else if (Array.isArray(v)) {
      const items = v.filter(isObj).map((el) => unwrapElement(el, ids));
      if (items.length === 0) continue;
      // 結合・UNION は「まとめ」ノードを挟むと読みやすい。ただし入力（v2 形式）はそのまま子にする
      if (k === "inputs" || k === "query_specifications") {
        children.push(...items);
      } else {
        children.push({
          id: ids.next(),
          label: MYSQL_LABELS[k] ?? k,
          warnings: [],
          props: [],
          children: items,
        });
      }
    }
  }

  const costInfo = isObj(obj["cost_info"]) ? obj["cost_info"] : undefined;
  let label = MYSQL_LABELS[key] ?? key;
  let relation: string | undefined;
  let index: string | undefined;
  let access: string | undefined;
  let rows: number | undefined;
  let totalCost: number | undefined;
  let selfCost: number | undefined;
  const details: string[] = [];

  if (typeof obj["operation"] === "string") {
    // MySQL 8.3+ の explain_json_format_version=2
    label = obj["operation"] as string;
    rows = toNum(obj["estimated_rows"]);
    totalCost = toNum(obj["estimated_total_cost"]);
    if (typeof obj["table_name"] === "string") relation = obj["table_name"] as string;
    if (typeof obj["index_name"] === "string") index = obj["index_name"] as string;
    if (/^Table scan/i.test(label)) {
      severity = "bad";
      warnings.push("全表走査");
    } else if (/^Sort/i.test(label)) {
      severity = "warn";
      warnings.push("ソート");
    } else if (/Index (lookup|range|scan)|Single-row/i.test(label)) {
      severity = "good";
    }
  } else if (key === "table" || typeof obj["table_name"] === "string") {
    label = "テーブル";
    relation = typeof obj["table_name"] === "string" ? (obj["table_name"] as string) : undefined;
    index = typeof obj["key"] === "string" ? (obj["key"] as string) : undefined;
    const at = typeof obj["access_type"] === "string" ? (obj["access_type"] as string) : undefined;
    if (at) {
      const info = MYSQL_ACCESS[at];
      access = info ? `${at}（${info.text}）` : at;
      if (info) {
        severity = info.severity;
        if (info.warn) warnings.push(info.warn);
      }
    }
    if (obj["message"] && typeof obj["message"] === "string") details.push(obj["message"] as string);
    rows = toNum(obj["rows_examined_per_scan"]) ?? toNum(obj["rows"]);
    if (costInfo) {
      const rc = toNum(costInfo["read_cost"]);
      const ec = toNum(costInfo["eval_cost"]);
      if (rc !== undefined || ec !== undefined) selfCost = (rc ?? 0) + (ec ?? 0);
      totalCost = toNum(costInfo["prefix_cost"]);
    }
    // MariaDB 11 以降はテーブルごとの "cost"
    if (selfCost === undefined && toNum(obj["cost"]) !== undefined) selfCost = toNum(obj["cost"]);
  } else if (key === "query_block") {
    const sid = obj["select_id"];
    label = sid !== undefined ? `クエリブロック #${String(sid)}` : "クエリブロック";
    if (costInfo) totalCost = toNum(costInfo["query_cost"]);
    if (totalCost === undefined) totalCost = toNum(obj["cost"]);
  } else if (costInfo) {
    const sc = toNum(costInfo["sort_cost"]);
    if (sc !== undefined) selfCost = sc;
  }

  if (typeof obj["sort_key"] === "string") details.push(`Sort key: ${obj["sort_key"]}`);
  if (typeof obj["attached_condition"] === "string") details.push(`条件: ${obj["attached_condition"]}`);
  if (typeof obj["index_condition"] === "string") details.push(`インデックス条件: ${obj["index_condition"]}`);
  if (typeof obj["condition"] === "string") details.push(`条件: ${obj["condition"]}`);
  if (Array.isArray(obj["ref"])) details.push(`ref: ${scalarText(obj["ref"])}`);

  if (obj["using_filesort"] === true) {
    warnings.push("filesort");
    if (severity !== "bad") severity = "warn";
  }
  if (obj["using_temporary_table"] === true) {
    warnings.push("一時テーブル");
    if (severity !== "bad") severity = "warn";
  }
  if (key === "filesort" || key === "temporary_table") {
    warnings.push(key === "filesort" ? "filesort" : "一時テーブル");
    if (severity !== "bad") severity = "warn";
  }

  return {
    id: ids.next(),
    label,
    relation,
    index,
    access,
    detail: details.join("  ·  ") || undefined,
    rows,
    totalCost,
    selfCost,
    severity,
    warnings,
    props,
    children,
  };
}

function parseMysql(json: Json, ids: IdGen): PlanNode | null {
  if (!isObj(json)) return null;
  if (isObj(json["query_block"])) return mysqlNode("query_block", json["query_block"], ids);
  if (typeof json["operation"] === "string") return mysqlNode("root", json, ids);
  return null;
}

/* ------------------------------------------------------------------ */
/* SQLite (EXPLAIN QUERY PLAN: id / parent / notused / detail)         */
/* ------------------------------------------------------------------ */

function parseSqlite(columns: string[], rows: (string | null)[][], ids: IdGen): PlanNode | null {
  const lower = columns.map((c) => c.toLowerCase());
  const ci = lower.indexOf("id");
  const pi = lower.indexOf("parent");
  const di = lower.indexOf("detail");
  if (ci < 0 || pi < 0 || di < 0 || rows.length === 0) return null;
  const root: PlanNode = { id: ids.next(), label: "QUERY PLAN", warnings: [], props: [], children: [] };
  const byId = new Map<string, PlanNode>();
  for (const r of rows) {
    const detail = r[di] ?? "";
    const node: PlanNode = {
      id: ids.next(),
      label: detail,
      warnings: [],
      props: columns.map((c, i) => [c, r[i] ?? "NULL"] as [string, string]),
      children: [],
    };
    if (/^SCAN\b/i.test(detail)) {
      if (/COVERING INDEX|USING INDEX/i.test(detail)) {
        node.severity = "warn";
        node.warnings.push("インデックス全走査");
      } else {
        node.severity = "bad";
        node.warnings.push("全表走査");
      }
    } else if (/^SEARCH\b/i.test(detail)) {
      node.severity = "good";
    } else if (/USE TEMP B-TREE/i.test(detail)) {
      node.severity = "warn";
      node.warnings.push("一時B-Tree");
    }
    const m = /^(?:SCAN|SEARCH)\s+(?:TABLE\s+)?(\S+)/i.exec(detail);
    if (m) node.relation = m[1];
    const parent = byId.get(r[pi] ?? "");
    (parent ?? root).children.push(node);
    byId.set(r[ci] ?? "", node);
  }
  return root;
}

/* ------------------------------------------------------------------ */

function walk(n: PlanNode, f: (n: PlanNode) => void) {
  f(n);
  for (const c of n.children) walk(c, f);
}

export interface ExplainInput {
  columns: string[];
  rows: (string | null)[][];
  planFormat?: string | null;
  planJson?: string | null;
}

/** EXPLAIN の結果をツリーに変換する。対応していない形式なら null（表で表示する）。 */
export function parseExplain(input: ExplainInput): ParsedPlan | null {
  const ids = new IdGen();
  let root: PlanNode | null = null;
  let source: ParsedPlan["source"] | null = null;
  if (input.planJson && (input.planFormat === "mysql" || input.planFormat === "postgresql")) {
    let json: Json;
    try {
      json = JSON.parse(input.planJson) as Json;
    } catch {
      json = null;
    }
    if (json !== null) {
      root = input.planFormat === "mysql" ? parseMysql(json, ids) : parsePostgres(json, ids);
      source = input.planFormat;
    }
  }
  if (!root) {
    root = parseSqlite(input.columns, input.rows, ids);
    source = root ? "sqlite" : null;
  }
  if (!root || !source) return null;

  // 重さ: 自身のコストがあればそれ、なければ推定行数（行数は全表走査などの行だけで比較）
  const all: PlanNode[] = [];
  walk(root, (n) => all.push(n));
  const hasCost = all.some((n) => n.selfCost !== undefined && n.selfCost > 0);
  const hasRows = all.some((n) => n.rows !== undefined && n.relation !== undefined);
  const heatMetric: ParsedPlan["heatMetric"] = hasCost ? "cost" : hasRows ? "rows" : null;
  const metric = (n: PlanNode): number | undefined =>
    heatMetric === "cost" ? n.selfCost : heatMetric === "rows" && n.relation !== undefined ? n.rows : undefined;
  let max = 0;
  let hottest: PlanNode | undefined;
  for (const n of all) {
    const m = metric(n);
    if (m !== undefined && m > max) {
      max = m;
      hottest = n;
    }
  }
  const heat = new Map<string, number>();
  if (max > 0) {
    for (const n of all) {
      const m = metric(n);
      if (m !== undefined) heat.set(n.id, m / max);
    }
  }

  return {
    source,
    root,
    totalCost: root.totalCost,
    heatMetric,
    heat,
    hottest,
    nodeCount: all.length,
    warningCount: all.filter((n) => n.warnings.length > 0).length,
  };
}

export function formatPlanNumber(n: number | undefined): string {
  if (n === undefined) return "";
  if (Math.abs(n) >= 1000) return Math.round(n).toLocaleString("en-US");
  if (Number.isInteger(n)) return String(n);
  return n.toFixed(2);
}
