import type { IndexMeta, TableMeta } from "./types";

function escMd(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");
}

export function generateSchemaMarkdown(dbName: string, tables: TableMeta[]): string {
  const lines: string[] = [];
  lines.push(`# ${dbName} テーブル定義書`);
  lines.push("");
  lines.push(`出力日時: ${new Date().toLocaleString("ja-JP")} / 対象テーブル数: ${tables.length} 件`);
  lines.push("");
  lines.push("## テーブル一覧");
  lines.push("");
  lines.push("| # | スキーマ | テーブル名 | 論理名 | 種別 | カラム数 |");
  lines.push("| ---: | :--- | :--- | :--- | :--- | ---: |");
  tables.forEach((t, idx) => {
    lines.push(
      `| ${idx + 1} | ${escMd(t.schema || "-")} | ${escMd(t.name)} | ${escMd(t.logicalComment || "")} | ${escMd(t.tableType)} | ${t.columns.length} |`
    );
  });
  lines.push("");

  for (const t of tables) {
    const fq = t.schema && t.schema !== "main" ? `${t.schema}.${t.name}` : t.name;
    lines.push(`## ${fq}${t.logicalComment ? ` (${t.logicalComment})` : ""}`);
    lines.push("");
    lines.push("| # | カラム名 | 論理名 | データ型 | PK | NULL | デフォルト |");
    lines.push("| ---: | :--- | :--- | :--- | :---: | :---: | :--- |");
    t.columns.forEach((c, ci) => {
      lines.push(
        `| ${ci + 1} | ${escMd(c.name)} | ${escMd(c.logicalComment || "")} | \`${escMd(c.dataType)}\` | ${
          c.isPrimaryKey ? "PK" : ""
        } | ${c.isNullable ? "YES" : "NOT NULL"} | ${escMd(c.defaultValue ?? "")} |`
      );
    });
    if (t.foreignKeys.length > 0) {
      lines.push("");
      lines.push("**外部キー**");
      for (const fk of t.foreignKeys) {
        lines.push(`- ${fk.constraintName}: \`${fk.sourceColumn}\` -> \`${fk.targetTable}.${fk.targetColumn}\``);
      }
    }
    lines.push("");
  }
  return lines.join("\n");
}

function escHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function generateSchemaHtml(dbName: string, tables: TableMeta[]): string {
  const indexRows = tables
    .map(
      (t, i) => `<tr>
        <td class="num">${i + 1}</td>
        <td>${escHtml(t.schema || "-")}</td>
        <td><a href="#tbl_${i}">${escHtml(t.name)}</a></td>
        <td class="logic">${escHtml(t.logicalComment || "")}</td>
        <td>${escHtml(t.tableType)}</td>
        <td class="num">${t.columns.length}</td>
      </tr>`
    )
    .join("\n");

  const detailBlocks = tables
    .map((t, i) => {
      const fq = t.schema && t.schema !== "main" ? `${t.schema}.${t.name}` : t.name;
      const colRows = t.columns
        .map(
          (c, ci) => `<tr class="${c.isPrimaryKey ? "pk-row" : !c.isNullable ? "nn-row" : ""}">
            <td class="num">${ci + 1}</td>
            <td><strong>${escHtml(c.name)}</strong></td>
            <td class="logic">${escHtml(c.logicalComment || "")}</td>
            <td><code>${escHtml(c.dataType)}</code></td>
            <td class="ctr">${c.isPrimaryKey ? "PK" : ""}</td>
            <td class="ctr">${c.isNullable ? "YES" : "NOT NULL"}</td>
            <td>${escHtml(c.defaultValue ?? "")}</td>
          </tr>`
        )
        .join("\n");
      return `<section id="tbl_${i}">
        <h2>${escHtml(fq)} <span class="logic">${escHtml(t.logicalComment || "")}</span></h2>
        <table>
          <thead><tr><th>#</th><th>カラム名</th><th>論理名</th><th>データ型</th><th>PK</th><th>NULL</th><th>デフォルト</th></tr></thead>
          <tbody>${colRows}</tbody>
        </table>
      </section>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><title>${escHtml(dbName)} テーブル定義書</title>
<style>
:root { color-scheme: light dark; --bg: #ffffff; --ink: #1b1f24; --accent: #18864b; --h2: #1b4d2e; --border: #b8c2cc; --th-bg: #c6efce; --th-ink: #1b4d2e; --logic: #16794b; --pk-bg: #fff0f2; --nn-bg: #f2f7ff; --link: #0b63c5; }
@media (prefers-color-scheme: dark) { :root { --bg: #11151b; --ink: #e5ebf3; --accent: #35b978; --h2: #7ae2ab; --border: #33404f; --th-bg: #1b3428; --th-ink: #9bf0c0; --logic: #5dd895; --pk-bg: #361d24; --nn-bg: #1a2738; --link: #6ab0ff; } }
body { font-family: -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Yu Gothic UI", sans-serif; margin: 24px; background: var(--bg); color: var(--ink); font-size: 13px; }
a { color: var(--link); }
h1 { border-bottom: 2px solid var(--accent); padding-bottom: 6px; }
h2 { margin-top: 28px; color: var(--h2); }
table { border-collapse: collapse; width: 100%; margin: 10px 0 20px; }
th, td { border: 1px solid var(--border); padding: 5px 8px; text-align: left; }
th { background: var(--th-bg); color: var(--th-ink); }
.num { text-align: right; }
.ctr { text-align: center; }
.logic { color: var(--logic); }
.pk-row { background: var(--pk-bg); }
.nn-row { background: var(--nn-bg); }
code { font-family: ui-monospace, Menlo, monospace; font-size: 12px; }
</style></head>
<body>
<h1>${escHtml(dbName)} テーブル定義書</h1>
<p>出力日時: ${escHtml(new Date().toLocaleString("ja-JP"))} / 対象テーブル数: ${tables.length} 件</p>
<table>
  <thead><tr><th>#</th><th>スキーマ</th><th>テーブル名</th><th>論理名</th><th>種別</th><th>カラム数</th></tr></thead>
  <tbody>${indexRows}</tbody>
</table>
${detailBlocks}
</body></html>`;
}

// MARK: - Interactive ER Diagram HTML Export (Fixed Header + Framed Viewport)

function safeJsonForScript(obj: unknown): string {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function inferErRelations(
  tables: TableMeta[],
  tableIdOf: (t: TableMeta) => string
): [string, string, string, string, string][] {
  const realTables = tables.filter((t) => t.tableType !== "VIEW");
  const pkOwners = new Map<string, { id: string; pkCol: string }[]>();
  for (const t of realTables) {
    const pks = t.columns.filter((c) => c.isPrimaryKey);
    if (pks.length === 1) {
      const pkName = pks[0].name.toLowerCase();
      const id = tableIdOf(t);
      const list = pkOwners.get(pkName) ?? [];
      list.push({ id, pkCol: pks[0].name });
      pkOwners.set(pkName, list);
    }
  }
  const out: [string, string, string, string, string][] = [];
  for (const t of realTables) {
    const srcId = tableIdOf(t);
    const explicitCols = new Set(t.foreignKeys.map((fk) => fk.sourceColumn.toLowerCase()));
    const singlePk = t.columns.filter((x) => x.isPrimaryKey).length === 1;
    for (const c of t.columns) {
      const colLow = c.name.toLowerCase();
      if (explicitCols.has(colLow) || (c.isPrimaryKey && singlePk)) continue;
      if (colLow === "id" || colLow === "del_flg" || colLow === "sort" || colLow === "status") {
        continue;
      }
      const owners = (pkOwners.get(colLow) ?? []).filter((o) => o.id !== srcId);
      if (owners.length === 1) {
        out.push([srcId, c.name, owners[0].id, owners[0].pkCol, "列名一致から推定"]);
        continue;
      }
      if (colLow.endsWith("_id") || colLow.endsWith("_cd") || colLow.endsWith("_code")) {
        let matched: { id: string; pkCol: string } | null = null;
        let ambiguous = false;
        // 「_」の後ろの部分（例: a_b_user_id → b_user_id, user_id, id）が主キー名と一致するかを見る。
        // 主キー名を全部なめるとテーブル数の 2 乗になり、2000 テーブルで 0.3 秒かかっていた。
        for (let p = colLow.indexOf("_"); p >= 0; p = colLow.indexOf("_", p + 1)) {
          const pkKey = colLow.slice(p + 1);
          if (pkKey.length < 4 || pkKey === "id") continue;
          const list = pkOwners.get(pkKey);
          if (list) {
            const valid = list.filter((o) => o.id !== srcId);
            if (valid.length === 1) {
              if (matched && matched.id !== valid[0].id) {
                ambiguous = true;
                break;
              }
              matched = valid[0];
            }
          }
        }
        if (matched && !ambiguous) {
          out.push([srcId, c.name, matched.id, matched.pkCol, "接尾辞一致から推定"]);
        }
      }
    }
  }
  return out;
}

/**
 * 各列の中のテーブルの並び順を、つながっている相手の位置の平均（重心）に近づけて並べ替える。
 * 線の交差と縦方向の長さが減る（Sugiyama 法の重心法を数回くり返す簡易版）。
 */
function orderColumnsByNeighbors(groups: [string, string[]][], neighbors: Map<string, Set<string>>) {
  if (groups.length < 2 || neighbors.size === 0) return;
  const pos = new Map<string, number>();
  const col = new Map<string, number>();
  const refresh = (c: number) => {
    const ids = groups[c][1];
    ids.forEach((id, i) => {
      pos.set(id, ids.length > 1 ? i / (ids.length - 1) : 0.5);
      col.set(id, c);
    });
  };
  groups.forEach((_, c) => refresh(c));
  const sweep = (c: number) => {
    const ids = groups[c][1];
    const key = new Map<string, number>();
    for (const id of ids) {
      let sum = 0;
      let wsum = 0;
      for (const nb of neighbors.get(id) ?? []) {
        const nc = col.get(nb);
        if (nc === undefined || nc === c) continue;
        // 近い列の相手ほど重く見る
        const w = 1 / Math.abs(nc - c);
        sum += (pos.get(nb) ?? 0.5) * w;
        wsum += w;
      }
      key.set(id, wsum > 0 ? sum / wsum : pos.get(id) ?? 0.5);
    }
    const order = new Map(ids.map((id, i) => [id, i]));
    ids.sort((a, b) => key.get(a)! - key.get(b)! || order.get(a)! - order.get(b)!);
    // 位置が変わるのはこの列だけなので、この列だけ更新する（全列を更新すると大きなスキーマで遅い）
    refresh(c);
  };
  for (let it = 0; it < 6; it++) {
    for (let c = 1; c < groups.length; c++) sweep(c);
    for (let c = groups.length - 2; c >= 0; c--) sweep(c);
  }
}

export function buildErColumnGroups(
  tables: TableMeta[],
  tableIdOf: (t: TableMeta) => string
): { cols: [string, string[]][]; vcol: [string, string[]] | null; hub: number } {
  const realTables = tables.filter((t) => t.tableType !== "VIEW");
  const views = tables.filter((t) => t.tableType === "VIEW");
  const degree = new Map<string, number>();
  const idByName = new Map<string, string>();
  for (const t of realTables) {
    const id = tableIdOf(t);
    idByName.set(t.name.toLowerCase(), id);
    idByName.set(`${t.schema}.${t.name}`.toLowerCase(), id);
    degree.set(id, 0);
  }
  // 子 → 親 の参照（自己参照は除く）
  const parentsOf = new Map<string, Set<string>>();
  const neighbors = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    if (!neighbors.has(a)) neighbors.set(a, new Set());
    neighbors.get(a)!.add(b);
  };
  for (const t of realTables) {
    const srcId = tableIdOf(t);
    for (const fk of t.foreignKeys) {
      degree.set(srcId, (degree.get(srcId) ?? 0) + 1);
      const tgtId = idByName.get(fk.targetTable.toLowerCase());
      if (tgtId) degree.set(tgtId, (degree.get(tgtId) ?? 0) + 1);
      if (tgtId && tgtId !== srcId) {
        if (!parentsOf.has(srcId)) parentsOf.set(srcId, new Set());
        parentsOf.get(srcId)!.add(tgtId);
        link(srcId, tgtId);
        link(tgtId, srcId);
      }
    }
  }
  // 列名から推定したリレーションも配置に使う（FK 制約の無いスキーマでも、関連するテーブルを近くに並べるため）。
  // 推定線の表示・非表示で配置が変わらないよう、表示設定にかかわらず常に含める。
  for (const [ch, , pa] of inferErRelations(realTables, tableIdOf)) {
    if (ch === pa) continue;
    if (!parentsOf.has(ch)) parentsOf.set(ch, new Set());
    parentsOf.get(ch)!.add(pa);
    link(ch, pa);
    link(pa, ch);
  }
  const schemas = Array.from(new Set(realTables.map((t) => t.schema || "main")));
  const groups: [string, string[]][] = [];
  let layered = false;
  if (schemas.length > 1) {
    for (const sc of schemas) {
      const ids = realTables.filter((t) => (t.schema || "main") === sc).map(tableIdOf);
      if (ids.length > 0) groups.push([sc, ids]);
    }
  } else {
    const masters: string[] = [];
    const links: string[] = [];
    const trans: string[] = [];
    const others: string[] = [];
    for (const t of realTables) {
      const n = t.name.toLowerCase();
      const id = tableIdOf(t);
      if (n.startsWith("m_") || n.startsWith("mst_") || n.endsWith("_master")) masters.push(id);
      else if (n.startsWith("tl_") || n.startsWith("r_") || n.includes("_rel_") || n.endsWith("_map")) links.push(id);
      else if (n.startsWith("t_") || n.startsWith("tr_") || n.startsWith("trn_")) trans.push(id);
      else others.push(id);
    }
    const pushChunked = (label: string, ids: string[], maxPerCol: number) => {
      if (ids.length === 0) return;
      if (ids.length <= maxPerCol) {
        groups.push([label, ids]);
        return;
      }
      const chunks = Math.ceil(ids.length / maxPerCol);
      const per = Math.ceil(ids.length / chunks);
      for (let i = 0; i < chunks; i++) {
        const slice = ids.slice(i * per, (i + 1) * per);
        if (slice.length > 0) groups.push([`${label} (${i + 1}/${chunks})`, slice]);
      }
    };
    const maxPerCol = realTables.length <= 18 ? 6 : 8;
    if (masters.length > 0 || trans.length > 0) {
      pushChunked("マスタ", masters, maxPerCol);
      pushChunked("トランザクション", trans, maxPerCol);
      pushChunked("紐づけ・中間", links, maxPerCol);
      pushChunked("その他テーブル", others, maxPerCol);
    } else if (neighbors.size > 0) {
      // 名前で分類できないときは、参照の深さで列を分ける（参照される親を左、参照する子を右へ）。
      // 線の多くが隣の列どうしをつなぐ形になり、どこにつながるかを追いやすくなる。
      const rank = new Map<string, number>();
      const visiting = new Set<string>();
      const rankOf = (id: string): number => {
        const known = rank.get(id);
        if (known !== undefined) return known;
        if (visiting.has(id)) return 0; // 循環参照
        visiting.add(id);
        let r = 0;
        for (const p of parentsOf.get(id) ?? []) r = Math.max(r, rankOf(p) + 1);
        visiting.delete(id);
        rank.set(id, r);
        return r;
      };
      for (const t of realTables) {
        const id = tableIdOf(t);
        if (neighbors.has(id)) rankOf(id);
      }
      // 親は子のすぐ左の列まで寄せる（参照されるだけのテーブルが左端に取り残されて線が長くなるのを防ぐ）
      const childrenOf = new Map<string, string[]>();
      for (const [ch, ps] of parentsOf) {
        for (const p of ps) {
          if (!childrenOf.has(p)) childrenOf.set(p, []);
          childrenOf.get(p)!.push(ch);
        }
      }
      const byRankDesc = [...rank.keys()].sort((a, b) => rank.get(b)! - rank.get(a)!);
      for (const id of byRankDesc) {
        const kids = childrenOf.get(id);
        if (!kids || kids.length === 0) continue;
        const limit = Math.min(...kids.map((k) => rank.get(k)!)) - 1;
        if (limit > rank.get(id)!) rank.set(id, limit);
      }
      const layers: string[][] = [];
      const isolated: string[] = [];
      for (const t of realTables) {
        const id = tableIdOf(t);
        if (!neighbors.has(id)) {
          isolated.push(id);
          continue;
        }
        const r = rankOf(id);
        (layers[r] ??= []).push(id);
      }
      const filled = layers.filter((l) => l && l.length > 0);
      filled.forEach((ids, i) => {
        pushChunked(i === 0 ? "参照される側" : `参照する側 (${i})`, ids, maxPerCol);
      });
      pushChunked("関連なし", isolated, maxPerCol);
      layered = true;
    } else {
      pushChunked("テーブル", realTables.map(tableIdOf), maxPerCol);
    }
  }
  if (groups.length >= 3 && !layered) {
    let bestIdx = 0;
    let bestScore = -1;
    groups.forEach(([, ids], idx) => {
      const score = ids.reduce((acc, id) => acc + (degree.get(id) ?? 0), 0);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = idx;
      }
    });
    const mid = Math.floor(groups.length / 2);
    if (bestIdx !== mid) {
      const [hubGroup] = groups.splice(bestIdx, 1);
      groups.splice(mid, 0, hubGroup);
    }
  }
  orderColumnsByNeighbors(groups, neighbors);
  return {
    cols: groups,
    vcol: views.length > 0 ? ["ビュー", views.map(tableIdOf)] : null,
    hub: layered ? 0 : Math.floor(groups.length / 2),
  };
}

export function generateInteractiveErHtml(params: {
  dbName: string;
  tables: TableMeta[];
  indexes?: IndexMeta[];
}): string {
  const { dbName, tables, indexes = [] } = params;
  const multiSchema = new Set(tables.map((t) => t.schema || "main")).size > 1;
  const tableIdOf = (t: TableMeta) =>
    multiSchema && t.schema && t.schema !== "main" ? `${t.schema}.${t.name}` : t.name;
  const idLookup = new Map<string, string>();
  for (const t of tables) {
    const id = tableIdOf(t);
    idLookup.set(t.name.toLowerCase(), id);
    if (t.schema) idLookup.set(`${t.schema}.${t.name}`.toLowerCase(), id);
  }
  const dbObj: Record<string, {
    cols: { n: string; t: string; nn: boolean; df: string | null; cm: string | null; pk: boolean }[];
    fks: { col: string; ref: string; rc: string }[];
    idx: { n: string; c: string[]; uq: boolean }[];
  }> = {};
  const jpMap: Record<string, string> = {};
  const vjMap: Record<string, string> = {};
  for (const t of tables) {
    const id = tableIdOf(t);
    const label = t.logicalComment?.trim() || t.name;
    if (t.tableType === "VIEW") vjMap[id] = label;
    else jpMap[id] = label;
    const tIndexes = indexes
      .filter(
        (ix) =>
          ix.tableName.toLowerCase() === t.name.toLowerCase() &&
          (!ix.schema || !t.schema || ix.schema.toLowerCase() === t.schema.toLowerCase())
      )
      .map((ix) => ({ n: ix.name, c: ix.columns, uq: ix.isUnique }));
    dbObj[id] = {
      cols: t.columns.map((c) => ({
        n: c.name,
        t: c.dataType,
        nn: !c.isNullable,
        df: c.defaultValue,
        cm: c.logicalComment,
        pk: c.isPrimaryKey,
      })),
      fks: t.foreignKeys.map((fk) => ({
        col: fk.sourceColumn,
        ref: idLookup.get(fk.targetTable.toLowerCase()) ?? fk.targetTable,
        rc: fk.targetColumn,
      })),
      idx: tIndexes,
    };
  }
  const inferred = inferErRelations(tables, tableIdOf);
  const { cols, vcol, hub } = buildErColumnGroups(tables, tableIdOf);
  const titleText = `${dbName} ER図`;
  const generatedAt = new Date().toLocaleString("ja-JP");

  return `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(titleText)}</title>
<style>
:root{color-scheme:light;--bg:#ffffff;--outer:#eef1f5;--frame:#f6f8fa;--grid:#d8dfe8;--card:#ffffff;--ink:#111418;--mut:#5b636e;--line:#d5dae0;--ctl-border:#aeb5be;--soft:#f3f5f7;--wire:#b4bcc5;--w0:#3b75c4;--w1:#e07b20;--w2:#8a5cc2;--w3:#1f9e9a;--w4:#9a6b3f;--w5:#c49a00;--w6:#5d6b7a;--accent:#0e6c75;--par:#00a86b;--pard:#00744a;--parbg:#e2f6ed;--parrow:#bdebd6;--chi:#d6336c;--chid:#a3214f;--chibg:#ffe4eb;--chirow:#ffc9d7;--hit:#ffd84a;--mm-card:#cfd7e2;--mm-bg:#ffffff;--shadow:0 10px 28px rgba(17,20,24,.16)}
@media (prefers-color-scheme:dark){
  :root{color-scheme:dark;--bg:#161d25;--outer:#0f141a;--frame:#121820;--grid:#232d38;--card:#1a222c;--ink:#e4eaf1;--mut:#94a1b0;--line:#323d4a;--ctl-border:#425060;--soft:#1d2530;--wire:#556374;--w0:#7aa7e8;--w1:#f0a35c;--w2:#b394e6;--w3:#4fd1c5;--w4:#c99a6e;--w5:#e3c04a;--w6:#9aa8b8;--accent:#55b4bd;--par:#34d399;--pard:#a7f3d0;--parbg:#123026;--parrow:#164234;--chi:#f472b6;--chid:#fbcfe8;--chibg:#351827;--chirow:#4c1d34;--hit:#eab308;--mm-card:#415063;--mm-bg:#161d25;--shadow:0 12px 32px rgba(0,0,0,.52)}
}
*{box-sizing:border-box;min-width:0}
html,body{margin:0;height:100%;overflow:hidden;background:var(--bg);color:var(--ink)}
body{font:14px/1.5 -apple-system,BlinkMacSystemFont,"Hiragino Sans","Yu Gothic UI","Noto Sans JP",sans-serif;display:flex;flex-direction:column}
.mono,code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
.top-fixed{flex:0 0 auto;background:var(--bg);z-index:5;box-shadow:0 1px 0 var(--line)}
.top{padding:12px max(2.2vw,16px) 10px;display:flex;flex-wrap:wrap;gap:10px 24px;align-items:flex-end;justify-content:space-between}
h1{font:800 clamp(20px,2.2vw,28px)/1.12 -apple-system,BlinkMacSystemFont,"Hiragino Sans","Yu Gothic UI",sans-serif;letter-spacing:-.02em;margin:0 0 4px}
.lead{margin:0;color:var(--mut);font-size:13px;max-width:72ch}
.lead b{color:var(--ink);font-weight:700}
.ctl{display:flex;flex-wrap:wrap;gap:8px 10px;align-items:center}
#q{font:inherit;font-size:13.5px;height:34px;width:min(230px,100%);padding:0 10px;border:1px solid var(--ctl-border);border-radius:6px;background:var(--card);color:var(--ink)}
#q:focus-visible,.seg input:focus-visible+span,.chk input:focus-visible,.card:focus-visible,.chip:focus-visible,#x:focus-visible,.zbtn:focus-visible,#wrap:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.seg{display:inline-flex;border:1px solid var(--ctl-border);border-radius:6px;overflow:hidden;background:var(--card)}
.seg label{position:relative}
.seg input{position:absolute;opacity:0;inset:0;margin:0;cursor:pointer}
.seg span{display:flex;align-items:center;height:32px;padding:0 11px;font-size:13px;white-space:nowrap;border-left:1px solid var(--line);color:var(--ink)}
.seg label:first-child span{border-left:0}
.seg input:checked+span{background:var(--ink);color:var(--bg);font-weight:700}
.chk{display:inline-flex;align-items:center;gap:6px;min-height:34px;font-size:13px;white-space:nowrap;cursor:pointer}
.chk input{width:15px;height:15px;accent-color:var(--accent);margin:0}
.zoom-grp{display:inline-flex;align-items:center;border:1px solid var(--ctl-border);border-radius:6px;overflow:hidden;height:34px;background:var(--card)}
.zbtn{border:0;background:transparent;color:var(--ink);height:32px;padding:0 9px;font-size:12.5px;font-weight:600;cursor:pointer;border-left:1px solid var(--line);white-space:nowrap}
.zbtn:first-child{border-left:0}
.zbtn:hover{background:var(--soft)}
.zlbl{font-size:12px;color:var(--mut);padding:0 7px;min-width:44px;text-align:center;user-select:none}
.leg{display:flex;flex-wrap:wrap;gap:6px 18px;padding:7px max(2.2vw,16px);border-top:1px solid var(--line);background:var(--soft);font-size:12px;color:var(--mut)}
.leg span{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.leg svg{flex:none}
.er-frame-outer{flex:1 1 auto;min-height:0;padding:10px max(2.2vw,16px) 12px;display:flex;flex-direction:column;background:var(--outer)}
#wrap{flex:1 1 auto;min-height:0;overflow:hidden;touch-action:none;background-color:var(--frame);background-image:radial-gradient(var(--grid) 1.2px,transparent 1.3px);background-size:24px 24px;border:1px solid var(--line);border-radius:10px;position:relative;cursor:grab;outline:none}
#wrap.panning{cursor:grabbing;user-select:none}
.stage{position:absolute;left:0;top:0;transform-origin:0 0;will-change:transform}
.dg{position:relative;display:grid;grid-auto-flow:column;grid-auto-columns:minmax(204px,max-content);column-gap:76px;align-items:start;width:max-content;padding:28px 36px 48px}
#wires{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:visible}
.col{display:flex;flex-direction:column;gap:14px}
.col h2{font:700 13px/20px inherit;color:var(--mut);margin:0;white-space:nowrap}
.card{position:relative;z-index:1;background:var(--card);border:1px solid var(--line);border-radius:6px;cursor:pointer;transition:opacity .15s,border-color .15s,background-color .15s}
.card:hover{border-color:var(--mut)}
.card.vw{background:var(--soft)}
.hd{padding:7px 10px}
.jp{font-weight:700;font-size:13.5px;line-height:1.35}
.ph{font-size:12.5px;line-height:1.35;color:var(--mut)}
.card ul{list-style:none;margin:0;padding:3px 0;border-top:1px solid var(--line)}
.card li{display:grid;grid-template-columns:2.4ch 3.4ch auto 1fr;column-gap:4px;align-items:center;padding:0 10px;font:12.5px/20px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:nowrap}
.card li b{font-weight:700}
.card li .f{color:var(--mut);font-weight:500}
.card li .ty{justify-self:end;padding-left:14px;color:var(--mut)}
.more{padding:0 10px 5px;font-size:12.5px;color:var(--mut)}
.dg.focus .card,.dg.search .card{opacity:.24}
.dg.focus .card.on,.dg.focus .card.par,.dg.focus .card.chi,.dg.search:not(.focus) .card.hit{opacity:1}
.card.on{border-color:var(--ink);box-shadow:0 0 0 1px var(--ink)}
.card.par{border-color:var(--par);background:var(--parbg)}
.card.chi{border-color:var(--chi);background:var(--chibg)}
.card.hit{box-shadow:0 0 0 3px var(--hit)}
.card li.lp{background:var(--parrow);color:var(--pard)}
.card li.lc{background:var(--chirow);color:var(--chid)}
.rel.c0{--wc:var(--w0)}.rel.c1{--wc:var(--w1)}.rel.c2{--wc:var(--w2)}.rel.c3{--wc:var(--w3)}.rel.c4{--wc:var(--w4)}.rel.c5{--wc:var(--w5)}.rel.c6{--wc:var(--w6)}
.rel .w{fill:none;stroke:var(--wc,var(--wire));stroke-width:1.3}
.rel .mk{fill:none;stroke:var(--wc,var(--wire));stroke-width:1.3}
.rel circle.mk{fill:var(--frame)}
.rel .hit{fill:none;stroke:transparent;stroke-width:11;pointer-events:stroke;cursor:help}
.rel.inf .w{stroke-dasharray:5 4}
.dg.focus .rel{opacity:.13}
.dg.focus .rel.hp,.dg.focus .rel.hc{opacity:1;display:inline}
.rel.hp .w,.rel.hp .mk{stroke:var(--par);stroke-width:2.4}
.rel.hc .w,.rel.hc .mk{stroke:var(--chi);stroke-width:2.4}
.minimap{position:absolute;left:14px;bottom:14px;z-index:12;width:210px;height:148px;background:var(--mm-bg);border:1px solid var(--line);border-radius:8px;box-shadow:var(--shadow);overflow:hidden;cursor:pointer;touch-action:none}
.minimap svg{display:block;width:100%;height:100%}
.minimap .mm-card{fill:var(--mm-card);rx:6}
.minimap .mm-card.on{fill:var(--ink)}
.minimap .mm-card.par{fill:var(--par)}
.minimap .mm-card.chi{fill:var(--chi)}
.minimap .mm-card.hit{fill:var(--hit)}
#mm-vp{fill:var(--accent);fill-opacity:.14;stroke:var(--accent);stroke-width:2;vector-effect:non-scaling-stroke}
#sheet{position:absolute;right:14px;top:14px;bottom:14px;z-index:20;width:min(440px,calc(100% - 28px));overflow:auto;background:var(--card);border:1px solid var(--line);border-radius:8px;box-shadow:var(--shadow);padding:16px 18px 18px;cursor:auto}
#sheet[hidden]{display:none}
#x{position:sticky;top:0;float:right;width:34px;height:34px;margin:-8px -8px 0 8px;border:0;border-radius:6px;background:var(--card);font-size:20px;line-height:1;cursor:pointer;color:var(--ink)}
#x:hover{background:var(--soft)}
#sb h3{font:800 19px/1.25 inherit;letter-spacing:-.01em;margin:0}
#sb .ph{margin:2px 0 10px;font-size:13px}
#sb h4{margin:14px 0 6px;font-size:12.5px;color:var(--mut)}
#sb .tbl-scroll{overflow-x:auto}
#sb table{border-collapse:collapse;width:100%;font-size:12.5px}
#sb th{text-align:left;font-weight:700;color:var(--mut);border-bottom:1px solid var(--ink);padding:4px 6px 4px 0;white-space:nowrap}
#sb td{border-bottom:1px solid var(--line);padding:4px 6px 4px 0;vertical-align:top}
#sb td.mono{overflow-wrap:anywhere}
#sb td.c{white-space:nowrap}
#sb ul{margin:0;padding-left:18px;font-size:12.5px}
.chips{display:flex;flex-wrap:wrap;gap:6px}
.chip{display:inline-flex;align-items:center;gap:6px;min-height:32px;padding:0 10px;border-radius:18px;border:1px solid var(--line);background:var(--card);font:12.5px inherit;color:var(--ink);cursor:pointer;text-align:left}
.chip.p{border-color:var(--par);background:var(--parbg)}
.chip.c{border-color:var(--chi);background:var(--chibg)}
.chip .mono{color:var(--mut)}
@media (max-width:640px){
  #sheet{left:8px;right:8px;top:auto;bottom:8px;width:auto;max-height:56%}
  .minimap{display:none}
  .er-frame-outer{padding:8px}
}
</style></head><body>
<div class="top-fixed">
  <header class="top">
    <div>
      <h1>${escHtml(titleText)}</h1>
      <p class="lead">テーブル <b id="nT">0</b>・外部キー <b id="nF">0</b> 本（推定 <b id="nI">0</b> 本）・出力日時 ${escHtml(generatedAt)}。カーソルを当てると参照先が緑・参照元がピンクで浮かび上がり、クリックで列の詳細を固定表示します。</p>
    </div>
    <div class="ctl">
      <input id="q" type="search" placeholder="テーブルを検索 (/ キー)" aria-label="テーブルを検索（論理名・物理名）" autocomplete="off">
      <div class="seg" role="radiogroup" aria-label="列の表示">
        <label><input type="radio" name="mode" value="name"><span>名前のみ</span></label>
        <label><input type="radio" name="mode" value="key" checked><span>キー列</span></label>
        <label><input type="radio" name="mode" value="all"><span>全列</span></label>
      </div>
      <label class="chk"><input id="inf" type="checkbox" checked>推定リレーション</label>
      <label class="chk" id="vwWrap"><input id="vw" type="checkbox">ビュー</label>
      <div class="zoom-grp" aria-label="拡大縮小">
        <button type="button" class="zbtn" id="zOut" title="縮小 (−)">−</button>
        <span class="zlbl" id="zLbl">100%</span>
        <button type="button" class="zbtn" id="zIn" title="拡大 (+)">＋</button>
        <button type="button" class="zbtn" id="zReset" title="100%へ戻す (0)">1:1</button>
        <button type="button" class="zbtn" id="zFit" title="全体を表示 (F)">全体表示</button>
      </div>
    </div>
  </header>
  <div class="leg" aria-label="凡例">
    <span><svg width="32" height="12" aria-hidden="true"><path d="M2 6H30" stroke="var(--par)" stroke-width="2.4"/></svg>参照先（FKが指す親）</span>
    <span><svg width="32" height="12" aria-hidden="true"><path d="M2 6H30" stroke="var(--chi)" stroke-width="2.4"/></svg>参照元（このテーブルを指す子）</span>
    <span><svg width="32" height="12" aria-hidden="true"><path d="M2 6H30" stroke="var(--mut)" stroke-width="1.6" stroke-dasharray="5 4"/></svg>推定（FK制約なし・列名から推定）</span>
    <span><svg width="48" height="16" aria-hidden="true" fill="none" stroke="var(--mut)" stroke-width="1.6"><path d="M3 8H45M12 8L3 2.5M12 8L3 13.5M35 3v10M39 3v10"/></svg>多 対 1（FK必須）</span>
    <span><svg width="48" height="16" aria-hidden="true" fill="none" stroke="var(--mut)" stroke-width="1.6"><path d="M3 8H45M12 8L3 2.5M12 8L3 13.5M41 3v10"/><circle cx="33" cy="8" r="3.2" fill="var(--soft)"/></svg>多 対 0..1（FK NULL可）</span>
    <span><b class="mono" style="color:var(--ink)">PK</b> 主キー　<b class="mono">FK</b> 外部キー　<b class="mono">FK?</b> 推定　/　ドラッグで移動 · ⌘/Ctrl＋ホイールで拡大縮小</span>
  </div>
</div>
<div class="er-frame-outer">
  <main id="wrap" tabindex="0" aria-label="ER図キャンバス（ドラッグで移動、⌘/Ctrl+ホイールで拡大縮小、Fで全体表示）">
    <div class="stage" id="stage">
      <div class="dg" id="dg"><svg id="wires" aria-hidden="true"></svg></div>
    </div>
    <aside id="sheet" hidden aria-live="polite"><button id="x" aria-label="閉じる">×</button><div id="sb"></div></aside>
    <div class="minimap" id="mm" title="クリック・ドラッグで移動" aria-hidden="true">
      <svg id="mmSvg" preserveAspectRatio="xMidYMid meet"><g id="mmCards"></g><rect id="mm-vp"/></svg>
    </div>
  </main>
</div>
<script>
{
const DB=${safeJsonForScript(dbObj)};
const JP=${safeJsonForScript(jpMap)};
const VJ=${safeJsonForScript(vjMap)};
const INF=${safeJsonForScript(inferred)};
const COLS=${safeJsonForScript(cols)};
const VCOL=${safeJsonForScript(vcol)};
const HUB=${hub};
if(!VCOL)document.getElementById('vwWrap').style.display='none';
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const nameOf=id=>JP[id]||VJ[id]||id;
const colNN=(t,c)=>{const x=DB[t]?.cols.find(k=>k.n===c);return x?x.nn:true};
const RELS=[];
for(const t in DB)for(const f of DB[t].fks)RELS.push({k:'fk',ch:t,col:f.col,pa:f.ref,rc:f.rc,nn:colNN(t,f.col),why:''});
for(const [ch,col,pa,rc,why] of INF)RELS.push({k:'inf',ch,col,pa,rc,nn:col?colNN(ch,col):true,why});
const fkOf={};RELS.forEach(x=>{if(x.col&&!fkOf[x.ch+'.'+x.col])fkOf[x.ch+'.'+x.col]=x});
document.getElementById('nT').textContent=Object.keys(JP).length;
document.getElementById('nF').textContent=RELS.length;
document.getElementById('nI').textContent=RELS.filter(x=>x.k==='inf').length;
const wrap=document.getElementById('wrap'),stage=document.getElementById('stage'),dg=document.getElementById('dg'),svg=document.getElementById('wires'),sheet=document.getElementById('sheet'),sb=document.getElementById('sb'),mm=document.getElementById('mm'),mmSvg=document.getElementById('mmSvg'),mmCards=document.getElementById('mmCards'),mmVp=document.getElementById('mm-vp');
const MIN_Z=0.14,MAX_Z=2.4;
const S={mode:'key',inf:true,vw:false,q:'',zoom:1,x:0,y:0};
let pin=null,hov=null,cardEl={},colIx={},gEl=[],lastB={},dgW=1200,dgH=800,didInitialFit=false;
const visible=x=>x.k==='inf'?S.inf:true;
function rows(id){
  const T=DB[id];if(!T||S.mode==='name')return '';
  const cs=S.mode==='key'?T.cols.filter(c=>c.pk||fkOf[id+'.'+c.n]):T.cols;
  const rest=T.cols.length-cs.length;
  return '<ul>'+cs.map(c=>{const f=fkOf[id+'.'+c.n];
    return '<li data-c="'+esc(c.n)+'"><b>'+(c.pk?'PK':'')+'</b><b class="f">'+(f?(f.k==='inf'?'FK?':'FK'):'')+'</b><span>'+esc(c.n)+'</span>'+(S.mode==='all'?'<span class="ty">'+esc(c.t)+(c.nn?'':' null')+'</span>':'')+'</li>'}).join('')+'</ul>'+(rest?'<div class="more">ほか '+rest+' 列</div>':'');
}
function card(id){
  const v=!!VJ[id],nm=nameOf(id);
  const sub=nm!==id?'<div class="ph mono">'+esc(id)+'</div>':'';
  return '<div class="card'+(v?' vw':'')+'" tabindex="0" data-id="'+esc(id)+'"><div class="hd"><div class="jp">'+esc(nm)+'</div>'+sub+'</div>'+rows(id)+'</div>';
}
function updateMinimapVp(){
  const W=wrap.clientWidth||1,H=wrap.clientHeight||1,z=S.zoom||1;
  mmVp.setAttribute('x',(-S.x/z).toFixed(1));
  mmVp.setAttribute('y',(-S.y/z).toFixed(1));
  mmVp.setAttribute('width',(W/z).toFixed(1));
  mmVp.setAttribute('height',(H/z).toFixed(1));
}
function renderMinimapCards(){
  mmSvg.setAttribute('viewBox','0 0 '+Math.max(1,dgW)+' '+Math.max(1,dgH));
  const rects=[];
  for(const id in lastB){
    const b=lastB[id],el=cardEl[id];
    let cls='mm-card';
    if(el){
      if(el.classList.contains('on'))cls+=' on';
      else if(el.classList.contains('par'))cls+=' par';
      else if(el.classList.contains('chi'))cls+=' chi';
      else if(el.classList.contains('hit'))cls+=' hit';
    }
    rects.push('<rect class="'+cls+'" x="'+b.l.toFixed(1)+'" y="'+b.t.toFixed(1)+'" width="'+Math.max(8,b.r-b.l).toFixed(1)+'" height="'+Math.max(8,b.b-b.t).toFixed(1)+'"/>');
  }
  mmCards.innerHTML=rects.join('');
  updateMinimapVp();
}
function applyView(){
  stage.style.transform='translate('+S.x+'px,'+S.y+'px) scale('+S.zoom+')';
  document.getElementById('zLbl').textContent=Math.round(S.zoom*100)+'%';
  const g=Math.max(10,24*S.zoom);
  wrap.style.backgroundSize=g+'px '+g+'px';
  wrap.style.backgroundPosition=S.x+'px '+S.y+'px';
  updateMinimapVp();
}
function zoomAt(factor,px,py){
  const W=wrap.clientWidth||1,H=wrap.clientHeight||1;
  px=px??W/2;py=py??H/2;
  const nz=Math.max(MIN_Z,Math.min(MAX_Z,S.zoom*factor));
  const wx=(px-S.x)/S.zoom,wy=(py-S.y)/S.zoom;
  S.zoom=nz;S.x=px-wx*nz;S.y=py-wy*nz;
  applyView();
}
function fitAll(){
  const W=wrap.clientWidth||1,H=wrap.clientHeight||1,pad=24;
  const w=Math.max(1,dgW),h=Math.max(1,dgH);
  const nz=Math.max(MIN_Z,Math.min(1.0,(W-pad*2)/w,(H-pad*2)/h));
  S.zoom=nz;S.x=(W-w*nz)/2;S.y=(H-h*nz)/2;
  applyView();
}
function reset100(){
  const W=wrap.clientWidth||1,H=wrap.clientHeight||1;
  const wx=(W/2-S.x)/S.zoom,wy=(H/2-S.y)/S.zoom;
  S.zoom=1;S.x=W/2-wx;S.y=H/2-wy;
  applyView();
}
function centerOn(id){
  const b=lastB[id];if(!b)return;
  const W=wrap.clientWidth||1,H=wrap.clientHeight||1;
  if(S.zoom<0.75)S.zoom=0.9;
  const cx=(b.l+b.r)/2,cy=(b.t+b.b)/2;
  const availW=(!sheet.hidden&&W>640)?W-454:W;
  S.x=availW/2-cx*S.zoom;S.y=H/2-cy*S.zoom;
  applyView();
}
function render(){
  const list=S.vw&&VCOL?[...COLS,VCOL]:COLS;
  dg.querySelectorAll('.col').forEach(e=>e.remove());
  dg.insertAdjacentHTML('beforeend',list.map(([h,ids])=>'<section class="col"><h2>'+esc(h)+'</h2>'+ids.map(card).join('')+'</section>').join(''));
  cardEl={};colIx={};
  list.forEach(([,ids],i)=>ids.forEach(id=>{colIx[id]=i}));
  dg.querySelectorAll('.card').forEach(e=>{cardEl[e.dataset.id]=e});
  applyView();draw();search();apply();
  if(!didInitialFit&&wrap.clientWidth>0){didInitialFit=true;fitAll()}
}
function draw(){
  // 縦線が密集しないよう、列のすき間に並ぶレーン数に合わせて列の間隔を広げる（src/erRouting.ts の orthoColumnGap と同じ）
  {const ln={};RELS.forEach(x=>{const a=colIx[x.ch],b=colIx[x.pa];if(a===undefined||b===undefined||!visible(x))return;const s=a===b?(b<=HUB?-1:1):(a>b?1:-1),g=s>0?b:b-1;(ln[g]??=new Set()).add(x.pa+'|'+x.rc+'|'+s)});
   let mx=0;for(const g in ln)mx=Math.max(mx,ln[g].size);dg.style.columnGap=Math.max(76,Math.min(260,Math.ceil(44+Math.max(0,mx-1)*10)))+'px'}
  const z=S.zoom||1,R=dg.getBoundingClientRect(),B={};
  dgW=dg.offsetWidth||1;dgH=dg.offsetHeight||1;
  for(const id in cardEl){const r=cardEl[id].getBoundingClientRect();B[id]={l:(r.left-R.left)/z,r:(r.right-R.left)/z,t:(r.top-R.top)/z,b:(r.bottom-R.top)/z,c:colIx[id]}}
  lastB=B;
  const ry=(id,c)=>{const li=c&&cardEl[id]?.querySelector('li[data-c="'+CSS.escape(c)+'"]');if(!li)return null;const r=li.getBoundingClientRect();return (r.top-R.top+r.height/2)/z};
  const geo=[],eps=[];
  RELS.forEach((x,i)=>{
    const a=B[x.ch],b=B[x.pa];if(!a||!b||!visible(x))return;
    let sa,sb;
    if(a.c===b.c){sa=sb=a.c<=HUB?-1:1}else if(b.c>a.c){sa=1;sb=-1}else{sa=-1;sb=1}
    const ea={id:x.ch,s:sa,y:ry(x.ch,x.col),o:(b.t+b.b)/2},eb={id:x.pa,s:sb,y:ry(x.pa,x.rc),o:(a.t+a.b)/2};
    eps.push(ea,eb);geo.push({i,x,ea,eb});
  });
  const grp={};eps.filter(e=>e.y==null).forEach(e=>{(grp[e.id+'|'+e.s]??=[]).push(e)});
  for(const k in grp){const g=grp[k].sort((p,q)=>p.o-q.o),bx=B[g[0].id],h=bx.b-bx.t;g.forEach((e,j)=>{e.y=bx.t+h*(j+1)/(g.length+1)})}
  const X=e=>e.s>0?B[e.id].r:B[e.id].l;
  // 直角の線: 縦線は親カード横の列のすき間に置き、同じ親の同じ行へ向かう線は同じレーンにまとめる（src/erRouting.ts と同じ考え方）
  const cL=[],cR=[];for(const id in B){const b=B[id];cL[b.c]=cL[b.c]===undefined?b.l:Math.min(cL[b.c],b.l);cR[b.c]=cR[b.c]===undefined?b.r:Math.max(cR[b.c],b.r)}
  for(let i=0;i<cL.length;i++)if(cL[i]===undefined){cL[i]=cR[i]=i>0?cR[i-1]:0}
  const nC=cL.length,gapOf=e=>e.s>0?B[e.id].c:B[e.id].c-1,keyOf=e=>gapOf(e)+'#'+e.id+'|'+e.s+'|'+e.y,lanes={},laneX={},laneC={};
  geo.forEach(({eb})=>{const g=gapOf(eb);(lanes[g]??={})[keyOf(eb)]=eb});
  for(const gs in lanes){const g=+gs,lf=g>=0?cR[g]:cL[0]-76,rt=g+1<nC?cL[g+1]:cR[nC-1]+76;let a=lf+22,b=rt-22;if(b<a)a=b=(lf+rt)/2;
    const ks=Object.keys(lanes[g]).sort((p,q)=>lanes[g][q].s-lanes[g][p].s||lanes[g][p].y-lanes[g][q].y),n=ks.length,sp=n>1?Math.min(10,(b-a)/(n-1)):0,m=(a+b)/2;
    ks.forEach((k,j)=>{laneX[k]=Math.round((m+(j-(n-1)/2)*sp)*2)/2;laneC[k]=j%7})}
  svg.innerHTML=geo.map(({i,x,ea,eb})=>{
    const x1=X(ea),y1=ea.y,x2=X(eb),y2=eb.y,s1=ea.s,s2=eb.s,lx=laneX[keyOf(eb)];
    const d='M'+x1+','+y1+'H'+lx+'V'+y2+'H'+x2;
    const mk='<path class="mk" d="M'+(x1+s1*11)+','+y1+'L'+x1+','+(y1-5.5)+'M'+(x1+s1*11)+','+y1+'L'+x1+','+(y1+5.5)+'M'+(x2+s2*5)+','+(y2-5)+'v10'+(x.nn?'M'+(x2+s2*9)+','+(y2-5)+'v10':'')+'"/>'+(x.nn?'':'<circle class="mk" cx="'+(x2+s2*14)+'" cy="'+y2+'" r="3.2"/>');
    const tip=x.ch+'.'+(x.col??'?')+' → '+x.pa+'.'+x.rc+(x.k==='inf'?'（推定'+(x.why?'：'+x.why:'')+'）':'');
    return '<g class="rel c'+laneC[keyOf(eb)]+(x.k==='inf'?' inf':'')+'" data-i="'+i+'"><path class="w" d="'+d+'"/>'+mk+'<path class="hit" d="'+d+'"><title>'+esc(tip)+'</title></path></g>';
  }).join('');
  gEl=[];svg.querySelectorAll('g.rel').forEach(g=>{gEl[+g.dataset.i]=g});
  apply();
}
function apply(){
  const f=hov||pin;
  dg.querySelectorAll('.card.on,.card.par,.card.chi').forEach(e=>e.classList.remove('on','par','chi'));
  dg.querySelectorAll('li.lp,li.lc').forEach(e=>e.classList.remove('lp','lc'));
  svg.querySelectorAll('.hp,.hc').forEach(e=>e.classList.remove('hp','hc'));
  dg.classList.toggle('focus',!!f);
  if(f){
    const cd=(id,c)=>{const e=cardEl[id];if(!e||e.classList.contains('on'))return;if(c==='chi'&&e.classList.contains('par'))return;e.classList.add(c)};
    const rw=(id,c,cls)=>{const li=c&&cardEl[id]?.querySelector('li[data-c="'+CSS.escape(c)+'"]');if(li)li.classList.add(cls)};
    const wl=(i,cls)=>{const g=gEl[i];if(g){g.classList.add(cls);svg.appendChild(g)}};
    if(f.r!=null){const x=RELS[f.r];cd(x.ch,'on');cd(x.pa,'on');wl(f.r,'hp');rw(x.ch,x.col,'lp');rw(x.pa,x.rc,'lp')}
    else{
      cd(f.t,'on');
      RELS.forEach((x,i)=>{
        if(!visible(x)||!gEl[i])return;
        if(x.ch===f.t){wl(i,'hp');cd(x.pa,'par');rw(x.ch,x.col,'lp');rw(x.pa,x.rc,'lp')}
        else if(x.pa===f.t){wl(i,'hc');cd(x.ch,'chi');rw(x.ch,x.col,'lc');rw(x.pa,x.rc,'lc')}
      });
    }
  }
  renderMinimapCards();
}
function chips(arr,key,cls,sub){
  return '<div class="chips">'+arr.map(x=>'<button class="chip '+cls+'" data-go="'+esc(x[key])+'">'+esc(nameOf(x[key]))+'<span class="mono">'+esc(sub(x))+'</span></button>').join('')+'</div>';
}
function openSheet(id){
  const T=DB[id],out=RELS.filter(x=>x.ch===id&&visible(x)),inn=RELS.filter(x=>x.pa===id&&visible(x));
  const kind=VJ[id]?'ビュー':id.startsWith('m_')?'マスタ':id.startsWith('tl_')?'紐づけ':'テーブル';
  let h='<h3>'+esc(nameOf(id))+'</h3><p class="ph mono">'+esc(id)+'　<span>'+kind+(T?'・'+T.cols.length+' 列':'')+'</span></p>';
  if(T){
    h+='<div class="tbl-scroll"><table><thead><tr><th>列</th><th>型</th><th>NULL</th><th>備考</th></tr></thead><tbody>'+T.cols.map(c=>{
      const f=fkOf[id+'.'+c.n];
      const n=[c.pk&&'PK',f&&('→ '+f.pa+'.'+f.rc+(f.k==='inf'?'（推定）':'')),c.df&&('既定 '+c.df),c.cm].filter(Boolean);
      return '<tr><td class="mono">'+esc(c.n)+'</td><td class="mono c">'+esc(c.t)+'</td><td class="c">'+(c.nn?'':'可')+'</td><td>'+n.map(esc).join('<br>')+'</td></tr>'}).join('')+'</tbody></table></div>';
  }
  if(out.length)h+='<h4>参照先（'+out.length+'）</h4>'+chips(out,'pa','p',x=>x.col?x.col+(x.k==='inf'?' ?':''):'推定');
  if(inn.length)h+='<h4>参照元（'+inn.length+'）</h4>'+chips(inn,'ch','c',x=>(x.col||'')+(x.k==='inf'?' ?':''));
  if(T&&T.idx.length)h+='<h4>インデックス</h4><ul>'+T.idx.map(u=>'<li class="mono">'+esc(u.n)+(u.uq?' [UNIQUE]':'')+' ('+esc(u.c.join(', '))+' )</li>').join('')+'</ul>';
  sb.innerHTML=h;sheet.hidden=false;sheet.scrollTop=0;
}
function go(id){
  if(VJ[id]&&!S.vw&&VCOL){S.vw=true;document.getElementById('vw').checked=true;render()}
  pin={t:id};hov=null;openSheet(id);apply();centerOn(id);
}
function clearPin(){pin=null;sheet.hidden=true;apply()}
function search(){
  const q=S.q.trim().toLowerCase();let n=0;
  for(const id in cardEl){const m=!!q&&(id.toLowerCase().includes(q)||nameOf(id).toLowerCase().includes(q));cardEl[id].classList.toggle('hit',m);if(m)n++}
  dg.classList.toggle('search',!!q&&n>0);
  renderMinimapCards();
}
let pan=null,moved=false;
wrap.addEventListener('pointerdown',e=>{
  if(e.button!==0||e.target.closest('#sheet, .minimap'))return;
  moved=false;
  pan={id:e.pointerId,x:e.clientX,y:e.clientY,sx:S.x,sy:S.y};
});
wrap.addEventListener('pointermove',e=>{
  if(!pan||e.pointerId!==pan.id)return;
  const dx=e.clientX-pan.x,dy=e.clientY-pan.y;
  if(!moved&&Math.hypot(dx,dy)<4)return;
  if(!moved){moved=true;wrap.classList.add('panning');try{wrap.setPointerCapture(e.pointerId)}catch(_){}}
  S.x=pan.sx+dx;S.y=pan.sy+dy;applyView();
});
const endPan=e=>{if(pan&&e.pointerId===pan.id){pan=null;wrap.classList.remove('panning')}};
wrap.addEventListener('pointerup',endPan);
wrap.addEventListener('pointercancel',endPan);
wrap.addEventListener('wheel',e=>{
  if(e.target.closest('#sheet'))return;
  e.preventDefault();
  const r=wrap.getBoundingClientRect();
  if(e.ctrlKey||e.metaKey){
    const f=Math.exp(-e.deltaY*(e.deltaMode?0.05:0.0028)*(e.ctrlKey&&!e.metaKey?3.2:1));
    zoomAt(f,e.clientX-r.left,e.clientY-r.top);
  }else{
    const k=e.deltaMode?32:1;
    S.x-=(e.shiftKey&&!e.deltaX?e.deltaY:e.deltaX)*k;
    S.y-=(e.shiftKey&&!e.deltaX?0:e.deltaY)*k;
    applyView();
  }
},{passive:false});
let mmDrag=false;
function panToMinimapEvent(e){
  const ctm=mmSvg.getScreenCTM();if(!ctm)return;
  const pt=mmSvg.createSVGPoint();pt.x=e.clientX;pt.y=e.clientY;
  const w=pt.matrixTransform(ctm.inverse());
  const W=wrap.clientWidth||1,H=wrap.clientHeight||1;
  S.x=W/2-w.x*S.zoom;S.y=H/2-w.y*S.zoom;
  applyView();
}
mm.addEventListener('pointerdown',e=>{e.stopPropagation();mmDrag=true;try{mm.setPointerCapture(e.pointerId)}catch(_){};panToMinimapEvent(e)});
mm.addEventListener('pointermove',e=>{if(mmDrag)panToMinimapEvent(e)});
mm.addEventListener('pointerup',()=>{mmDrag=false});
mm.addEventListener('pointercancel',()=>{mmDrag=false});
document.getElementById('zIn').addEventListener('click',()=>zoomAt(1.2));
document.getElementById('zOut').addEventListener('click',()=>zoomAt(1/1.2));
document.getElementById('zReset').addEventListener('click',reset100);
document.getElementById('zFit').addEventListener('click',fitAll);
const same=(a,b)=>a===b||(a&&b&&a.t===b.t&&a.r===b.r);
dg.addEventListener('mouseover',e=>{if(pan&&moved)return;const c=e.target.closest('.card'),g=e.target.closest('g.rel');const n=c?{t:c.dataset.id}:g?{r:+g.dataset.i}:null;if(!same(n,hov)){hov=n;apply()}});
dg.addEventListener('mouseleave',()=>{hov=null;apply()});
dg.addEventListener('click',e=>{if(moved){moved=false;return}const c=e.target.closest('.card');if(c){const id=c.dataset.id;if(pin&&pin.t===id)clearPin();else{pin={t:id};openSheet(id);apply()}}else if(!e.target.closest('g.rel'))clearPin()});
dg.addEventListener('keydown',e=>{const c=e.target.closest('.card');if(c&&(e.key==='Enter'||e.key===' ')){e.preventDefault();c.click()}});
dg.addEventListener('focusin',e=>{const c=e.target.closest('.card');if(c){hov={t:c.dataset.id};apply()}});
dg.addEventListener('focusout',()=>{hov=null;apply()});
sb.addEventListener('click',e=>{const b=e.target.closest('[data-go]');if(b)go(b.dataset.go)});
document.getElementById('x').addEventListener('click',clearPin);
wrap.addEventListener('keydown',e=>{
  if(e.target.closest('#sheet'))return;
  const step=90;
  if(e.key==='ArrowLeft'){S.x+=step;applyView();e.preventDefault()}
  else if(e.key==='ArrowRight'){S.x-=step;applyView();e.preventDefault()}
  else if(e.key==='ArrowUp'){S.y+=step;applyView();e.preventDefault()}
  else if(e.key==='ArrowDown'){S.y-=step;applyView();e.preventDefault()}
  else if(e.key==='+'||e.key==='='){zoomAt(1.2);e.preventDefault()}
  else if(e.key==='-'||e.key==='_'){zoomAt(1/1.2);e.preventDefault()}
  else if(e.key==='f'||e.key==='F'){fitAll();e.preventDefault()}
  else if(e.key==='0'){reset100();e.preventDefault()}
});
document.addEventListener('keydown',e=>{
  if(e.key==='Escape')clearPin();
  else if(e.key==='/'&&!/INPUT|TEXTAREA/.test(document.activeElement?.tagName||'')){e.preventDefault();qEl.focus()}
});
document.querySelectorAll('input[name=mode]').forEach(r=>r.addEventListener('change',()=>{S.mode=r.value;render()}));
document.getElementById('inf').addEventListener('change',e=>{S.inf=e.target.checked;draw();if(pin)openSheet(pin.t)});
document.getElementById('vw').addEventListener('change',e=>{S.vw=e.target.checked;if(!S.vw&&pin&&VJ[pin.t])clearPin();render()});
const qEl=document.getElementById('q');
qEl.addEventListener('input',()=>{S.q=qEl.value;search()});
qEl.addEventListener('keydown',e=>{if(e.key==='Enter'){const h=dg.querySelector('.card.hit');if(h)go(h.dataset.id)}});
render();
const ro=new ResizeObserver(()=>{draw();if(!didInitialFit&&wrap.clientWidth>0){didInitialFit=true;fitAll()}else{updateMinimapVp()}});ro.observe(dg);ro.observe(wrap);
}
</script>
</body></html>`;
}
