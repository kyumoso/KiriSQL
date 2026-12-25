import type React from "react";
import { AlignLeft, Clock, Database, Eye, Network, Play, RefreshCw, Sparkles, Star, Table2, X, XCircle } from "lucide-react";
import { useConnections } from "../../context/ConnectionsContext";
import type { SchemaTreeState } from "../../hooks/useSchemaTreeState";
import type { TableContextMenuState } from "../../hooks/usePopupMenus";
import { ENV_META, resolveProfileAccent, type ConnectionProfile, type TableMeta } from "../../types";
import { ConnectionStatusPill, statusDotClass } from "../workspace/ConnectionStatusPill";
import { useEnvColors } from "../../context/EnvColorsContext";
import { useEffect, useState } from "react";
import { api } from "../../api";
import { RoutineFolders, type RoutineCacheEntry } from "./RoutineFolders";
import type { RoutineMeta } from "../../types";

export interface TreeNodeCallbacks {
  onConnect: (profile: ConnectionProfile) => void;
  /** 接続済みのプロファイルをアクティブタブの接続先にする */
  onUseProfile: (profileId: string) => void;
  onOpenTableEditor: (profileId: string, table: TableMeta) => void;
  onOpenEr: (profileId: string) => void;
  onOpenContextMenu: (menu: TableContextMenuState) => void;
  /** テーブル行を押したとき（エディターへのドラッグを始める） */
  onTablePointerDown: (e: React.PointerEvent, profile: ConnectionProfile, table: TableMeta) => void;
  onHoverTip: (tip: { text: string; x: number; y: number } | null) => void;
  /** ストアド・関数などの定義を新しい SQL タブで開く */
  onOpenSqlInNewTab: (sql: string, title: string, profileId: string) => void;
}

interface Props extends TreeNodeCallbacks {
  profile: ConnectionProfile;
  tree: SchemaTreeState;
  /** 接続行に付けるドラッグ・右クリックなどのハンドラ（フォルダ分け用） */
  rowProps?: React.HTMLAttributes<HTMLDivElement> & { [key: `data-${string}`]: string };
  /** ドラッグ中の印（この行を動かしている／この行の前・後ろに落とせる） */
  dragMark?: { dragging: boolean; drop: "before" | "after" | null };
}

function TreeCaret({ expanded }: { expanded: boolean }) {
  return (
    <svg
      className={`tree-caret-svg ${expanded ? "open" : ""}`}
      width="9"
      height="9"
      viewBox="0 0 10 10"
      aria-hidden="true"
    >
      <polygon points="2,1 9,5 2,9" fill="currentColor" />
    </svg>
  );
}

/** 絞り込み文字列（空白区切りの全トークン）にテーブルが一致するか */
function matchesFilter(t: TableMeta, schema: string, tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  const fullLow = `${schema}.${t.name}`.toLowerCase();
  const logicLow = (t.logicalComment ?? "").toLowerCase();
  return tokens.every(
    (tok) =>
      fullLow.includes(tok) ||
      logicLow.includes(tok) ||
      t.columns.some(
        (c) =>
          c.name.toLowerCase().includes(tok) ||
          (c.logicalComment ?? "").toLowerCase().includes(tok)
      )
  );
}

/** DBツリーの1接続分（接続行＋スキーマ・テーブル一覧） */
export function ConnectionTreeNode({
  profile: prof,
  tree,
  onConnect,
  onUseProfile,
  onOpenTableEditor,
  onOpenEr,
  onOpenContextMenu,
  onTablePointerDown,
  onHoverTip,
  onOpenSqlInNewTab,
  rowProps,
  dragMark,
}: Props) {
  const envColors = useEnvColors();
  const { sessions, connectingIds, refreshSchema, disconnectProfile, switchSchema } = useConnections();
  const { expandedNodes, toggleNode, favorites, recentTables, selectedTable } = tree;

  const snap = sessions[prof.id];
  // ストアド・関数・シーケンスはスキーマを開いたときに読む。スキーマを再取得したら読み直す
  const [routineCache, setRoutineCache] = useState<Record<string, RoutineCacheEntry>>({});
  const [selectedRoutine, setSelectedRoutine] = useState<string | null>(null);
  useEffect(() => {
    setRoutineCache({});
  }, [snap]);
  useEffect(() => {
    setSelectedRoutine(null);
  }, [selectedTable]);
  const showRoutineDdl = async (key: string, r: RoutineMeta) => {
    setSelectedRoutine(key);
    try {
      tree.showDdl(await api.fetchRoutineDdl(r, prof.id));
    } catch (e) {
      tree.showDdl(`-- 定義を取得できませんでした: ${String(e)}`);
    }
  };
  const openRoutine = async (r: RoutineMeta) => {
    try {
      onOpenSqlInNewTab(await api.fetchRoutineDdl(r, prof.id), r.name, prof.id);
    } catch (e) {
      tree.showDdl(`-- 定義を取得できませんでした: ${String(e)}`);
    }
  };
  const isBusy = !!connectingIds[prof.id];
  const env = ENV_META[prof.environment];
  const treeFilter = tree.treeFilters[prof.id] ?? "";
  const filterLow = snap ? treeFilter.trim().toLowerCase() : "";
  const filterTokens = filterLow ? filterLow.split(/\s+/).filter(Boolean) : [];
  const favTables = snap ? snap.tables.filter((t) => favorites.includes(t.name)) : [];
  const recTables = snap
    ? (recentTables[prof.id] ?? [])
        .map((rn) => snap.tables.find((t) => t.name === rn))
        .filter((t): t is TableMeta => !!t)
    : [];

  const renderTableRow = (tbl: TableMeta, keyPrefix: string) => {
    const isSel =
      selectedTable?.profileId === prof.id &&
      selectedTable.table.name === tbl.name &&
      selectedTable.table.schema === tbl.schema;
    const tipText = tbl.logicalComment
      ? `論理名: ${tbl.logicalComment} (${tbl.schema}.${tbl.name})`
      : `${tbl.schema}.${tbl.name} (テーブル論理名なし · カラム ${tbl.columns.length}件)`;
    return (
      <div
        key={`${keyPrefix}:${tbl.schema}.${tbl.name}`}
        className={`tree-table-row ${isSel ? "selected" : ""}`}
        onClick={() => tree.selectTable(prof.id, tbl)}
        onPointerDown={(e) => onTablePointerDown(e, prof, tbl)}
        onDoubleClick={() => onOpenTableEditor(prof.id, tbl)}
        onContextMenu={(e) => {
          e.preventDefault();
          onOpenContextMenu({ x: e.clientX, y: e.clientY, profileId: prof.id, table: tbl });
        }}
        onMouseEnter={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          onHoverTip({ text: tipText, x: r.right + 8, y: r.top });
        }}
        onMouseLeave={() => onHoverTip(null)}
      >
        {tbl.tableType === "VIEW" ? (
          <Eye size={12} className="ico-blue" />
        ) : (
          <Table2 size={12} className="tbl-ico" />
        )}
        <span className="tbl-phys">{tbl.name}</span>
        {tbl.logicalComment && <span className="tbl-logic">{tbl.logicalComment}</span>}
      </div>
    );
  };

  const isConnExpanded = filterLow ? true : expandedNodes[`conn:${prof.id}`] ?? true;

  return (
    <div
      className="tree-conn-block"
      // 展開した中身（スキーマ・テーブル）の上に落としたときは、この接続の後ろへ
      data-kdrop={rowProps?.["data-kdrop"] ? "conn-after" : undefined}
      data-conn-id={prof.id}
      data-folder={rowProps?.["data-folder"]}
    >
      <div
        {...rowProps}
        className={`tree-conn-row ${snap ? "connected" : "disconnected"}${dragMark?.dragging ? " dragging" : ""}${dragMark?.drop ? ` drop-${dragMark.drop}` : ""}`}
        onDoubleClick={() => (snap ? onUseProfile(prof.id) : onConnect(prof))}
      >
        <span
          className="tree-caret"
          onClick={(e) => {
            e.stopPropagation();
            if (snap) toggleNode(`conn:${prof.id}`, true);
          }}
        >
          {snap ? <TreeCaret expanded={isConnExpanded} /> : null}
        </span>
        <span className="db-icon-with-dot">
          <Database
            size={13}
            style={{
              color: resolveProfileAccent(prof, envColors),
              opacity: snap ? 1 : 0.48,
              flexShrink: 0,
            }}
          />
          <span className={statusDotClass(isBusy, !!snap)} />
        </span>
        <span className="tree-conn-title" title={`${prof.name} (${env.label}) — ダブルクリックで接続`}>
          {prof.name}
        </span>
        <ConnectionStatusPill busy={isBusy} connected={!!snap} readOnly={!!snap?.isReadOnly} />
        <div className="tree-conn-actions">
          {snap ? (
            <>
              <button
                className="tree-inline-btn reconnect"
                title="再接続 — スキーマ再取得"
                onClick={(e) => {
                  e.stopPropagation();
                  refreshSchema(prof.id);
                }}
              >
                <RefreshCw size={11} />
              </button>
              <button
                className="tree-inline-btn disconnect"
                title="切断 — このデータベース接続を切断"
                onClick={(e) => {
                  e.stopPropagation();
                  disconnectProfile(prof.id);
                }}
              >
                <XCircle size={11} />
              </button>
            </>
          ) : (
            <button
              className="tree-inline-btn connect"
              title="接続 — ワンクリックで接続"
              disabled={isBusy}
              onClick={(e) => {
                e.stopPropagation();
                onConnect(prof);
              }}
            >
              <Play size={10} fill="currentColor" />
            </button>
          )}
        </div>
      </div>

      {snap && isConnExpanded && (
        <div className="tree-schemas">
          {/* 接続ごとの絞り込み */}
          <div className="tree-filter-wrap tree-conn-filter">
            <input
              type="text"
              value={treeFilter}
              onChange={(e) => tree.setTreeFilter(prof.id, e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") tree.setTreeFilter(prof.id, "");
              }}
              placeholder={`${prof.name} を絞り込み (テーブル/論理名/カラム)`}
            />
            {treeFilter && (
              <button
                className="tree-filter-clear"
                title="フィルタをクリア"
                onClick={() => tree.setTreeFilter(prof.id, "")}
              >
                <X size={11} />
              </button>
            )}
          </div>
          {/* Favorites */}
          <div className="tree-schema-node">
            <div className="tree-schema-row" onClick={() => toggleNode(`fav:${prof.id}`)}>
              <span className="tree-caret">
                <TreeCaret expanded={!!expandedNodes[`fav:${prof.id}`]} />
              </span>
              <Star size={12} className="ico-amber" />
              <span>お気に入り</span>
              <span className="tree-count">({favTables.length})</span>
            </div>
            {expandedNodes[`fav:${prof.id}`] && (
              <div className="tree-table-list">{favTables.map((t) => renderTableRow(t, "fav"))}</div>
            )}
          </div>

          {/* Recent Tables */}
          <div className="tree-schema-node">
            <div className="tree-schema-row" onClick={() => toggleNode(`rec:${prof.id}`)}>
              <span className="tree-caret">
                <TreeCaret expanded={!!expandedNodes[`rec:${prof.id}`]} />
              </span>
              <Clock size={12} className="tbl-ico" />
              <span>最近開いたテーブル</span>
              <span className="tree-count">({recTables.length})</span>
            </div>
            {expandedNodes[`rec:${prof.id}`] && (
              <div className="tree-table-list">{recTables.map((t) => renderTableRow(t, "rec"))}</div>
            )}
          </div>

          {/* ER Diagram Tree Node */}
          <div className="tree-schema-node">
            <div className="tree-schema-row" onClick={() => onOpenEr(prof.id)}>
              <span className="tree-caret" />
              <Network size={12} className="ico-purple" />
              <span>ER図</span>
            </div>
          </div>

          {/* Management Objects: Indexes & Triggers */}
          <div className="tree-schema-node">
            <div className="tree-schema-row" onClick={() => toggleNode(`mgmt:${prof.id}`)}>
              <span className="tree-caret">
                <TreeCaret expanded={!!expandedNodes[`mgmt:${prof.id}`]} />
              </span>
              <Sparkles size={12} className="ico-amber" />
              <span>管理オブジェクト</span>
            </div>
            {expandedNodes[`mgmt:${prof.id}`] && (
              <div className="tree-subfolders">
                <div className="tree-schema-row" onClick={() => toggleNode(`idxs:${prof.id}`)}>
                  <span className="tree-caret">
                    <TreeCaret expanded={!!expandedNodes[`idxs:${prof.id}`]} />
                  </span>
                  <AlignLeft size={12} className="ico-blue" />
                  <span>インデックス ({(snap.indexes ?? []).length})</span>
                </div>
                {expandedNodes[`idxs:${prof.id}`] && (
                  <div className="tree-table-list">
                    {(snap.indexes ?? []).map((ix, idxI) => (
                      <div
                        key={`ix:${ix.schema}.${ix.tableName}.${ix.name}:${idxI}`}
                        className="tree-table-row"
                        title={ix.ddl}
                        onClick={() => tree.showDdl(ix.ddl)}
                      >
                        <span className="tbl-phys">{ix.name}</span>
                        <span className="tbl-logic">{ix.tableName}</span>
                      </div>
                    ))}
                  </div>
                )}

                <div className="tree-schema-row" onClick={() => toggleNode(`trgs:${prof.id}`)}>
                  <span className="tree-caret">
                    <TreeCaret expanded={!!expandedNodes[`trgs:${prof.id}`]} />
                  </span>
                  <Sparkles size={12} className="ico-crimson" />
                  <span>トリガー ({(snap.triggers ?? []).length})</span>
                </div>
                {expandedNodes[`trgs:${prof.id}`] && (
                  <div className="tree-table-list">
                    {(snap.triggers ?? []).map((tr, trI) => (
                      <div
                        key={`tr:${tr.schema}.${tr.tableName}.${tr.name}:${trI}`}
                        className="tree-table-row"
                        title={tr.ddl}
                        onClick={() => tree.showDdl(tr.ddl)}
                      >
                        <span className="tbl-phys">{tr.name}</span>
                        <span className="tbl-logic">{tr.tableName}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Schemas -> Tables (N) / Views (N) */}
          {snap.availableSchemas.map((sc) => {
            const scKey = `sc:${prof.id}:${sc}`;
            const tblFolderKey = `tbls:${prof.id}:${sc}`;
            const viewFolderKey = `views:${prof.id}:${sc}`;
            const scAll = snap.tables.filter(
              (t) => (t.schema || snap.activeSchema) === sc && matchesFilter(t, sc, filterTokens)
            );
            const scTables = scAll.filter((t) => t.tableType !== "VIEW");
            const scViews = scAll.filter((t) => t.tableType === "VIEW");
            if (filterLow && scAll.length === 0) return null;
            const isScExp = filterLow ? true : !!expandedNodes[scKey];
            const isTblExp = filterLow ? true : !!expandedNodes[tblFolderKey];
            const isViewExp = filterLow ? true : !!expandedNodes[viewFolderKey];
            const isCurrent = sc === snap.activeSchema;

            return (
              <div key={scKey} className="tree-schema-node">
                <div
                  className="tree-schema-row"
                  onClick={() => toggleNode(scKey)}
                  onDoubleClick={() => switchSchema(prof, sc)}
                >
                  <span className="tree-caret">
                    <TreeCaret expanded={isScExp} />
                  </span>
                  <Database size={12} className="ico-amber" />
                  <span className="tree-schema-name">{sc}</span>
                  {isCurrent && <span className="tree-current-tag">&lt;カレントスキーマ&gt;</span>}
                </div>

                {isScExp && (
                  <div className="tree-subfolders">
                    <div className="tree-schema-row" onClick={() => toggleNode(tblFolderKey)}>
                      <span className="tree-caret">
                        <TreeCaret expanded={isTblExp} />
                      </span>
                      <Table2 size={12} className="ico-crimson" />
                      <span>テーブル ({scTables.length})</span>
                    </div>
                    {isTblExp && (
                      <div className="tree-table-list">{scTables.map((t) => renderTableRow(t, "tbl"))}</div>
                    )}

                    <div className="tree-schema-row" onClick={() => toggleNode(viewFolderKey)}>
                      <span className="tree-caret">
                        <TreeCaret expanded={isViewExp} />
                      </span>
                      <Eye size={12} className="ico-blue" />
                      <span>ビュー ({scViews.length})</span>
                    </div>
                    {isViewExp && (
                      <div className="tree-table-list">{scViews.map((t) => renderTableRow(t, "view"))}</div>
                    )}

                    {prof.engine !== "sqlite" && (
                      <RoutineFolders
                        profileId={prof.id}
                        schema={sc}
                        filterTokens={filterTokens}
                        expanded={(k) => !!expandedNodes[k]}
                        toggleNode={toggleNode}
                        cache={routineCache[sc]}
                        setCache={(entry) => setRoutineCache((prev) => ({ ...prev, [sc]: entry }))}
                        selectedKey={selectedRoutine}
                        onSelect={showRoutineDdl}
                        onOpen={openRoutine}
                        Caret={TreeCaret}
                      />
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
