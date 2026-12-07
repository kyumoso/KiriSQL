import { useCallback, useState } from "react";
import { api } from "../api";
import type { TableMeta } from "../types";

/**
 * 左サイドバー（DBツリー＋下部プロパティペイン）の表示状態。
 * - 展開中ノード / 接続ごとの絞り込み文字列 / お気に入り / 最近開いたテーブル
 * - 選択中テーブルとその DDL、プロパティペインのタブ
 */

const FAV_KEY = "kirisql.favorites.v1";

export type InspectorTab = "props" | "ddl" | "cols";

export interface SelectedTable {
  profileId: string;
  table: TableMeta;
}

export function useSchemaTreeState() {
  const [expandedNodes, setExpandedNodes] = useState<Record<string, boolean>>({});
  // 接続ごとのツリー絞り込み文字列 (profileId -> filter)
  const [treeFilters, setTreeFilters] = useState<Record<string, string>>({});
  const [favorites, setFavorites] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(FAV_KEY) || "[]");
    } catch {
      return [];
    }
  });
  const [recentTables, setRecentTables] = useState<Record<string, string[]>>({});
  const [selectedTable, setSelectedTable] = useState<SelectedTable | null>(null);
  const [selectedDdl, setSelectedDdl] = useState<string>("");
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("cols");
  const [inspectorVisible, setInspectorVisible] = useState<boolean>(true);

  /** ノードの開閉を切り替える。defaultOpen は一度も操作していないノードの初期状態 */
  const toggleNode = (key: string, defaultOpen = false) =>
    setExpandedNodes((prev) => ({ ...prev, [key]: !(prev[key] ?? defaultOpen) }));

  /** 指定ノードをまとめて展開する（接続直後など） */
  const expandNodes = useCallback(
    (keys: string[]) =>
      setExpandedNodes((prev) => {
        const next = { ...prev };
        for (const k of keys) next[k] = true;
        return next;
      }),
    []
  );

  const setTreeFilter = (profileId: string, value: string) =>
    setTreeFilters((prev) => ({ ...prev, [profileId]: value }));

  const toggleFavorite = (tableName: string) => {
    setFavorites((prev) => {
      const next = prev.includes(tableName)
        ? prev.filter((x) => x !== tableName)
        : [...prev, tableName];
      localStorage.setItem(FAV_KEY, JSON.stringify(next));
      return next;
    });
  };

  /** 「最近開いたテーブル」の先頭に追加（最大10件） */
  const addRecentTable = (profileId: string, tableName: string) => {
    setRecentTables((prev) => {
      const cur = (prev[profileId] ?? []).filter((n) => n !== tableName);
      return { ...prev, [profileId]: [tableName, ...cur].slice(0, 10) };
    });
  };

  /** テーブルを選択し、プロパティペイン用に DDL を取得する */
  const selectTable = async (profileId: string, table: TableMeta) => {
    setSelectedTable({ profileId, table });
    try {
      const ddl = await api.fetchTableDdl(profileId, table.schema, table.name);
      setSelectedDdl(ddl);
    } catch {
      setSelectedDdl("");
    }
  };

  /** インデックス・トリガーの DDL をプロパティペインの「ソース」タブに表示する */
  const showDdl = (ddl: string) => {
    setSelectedDdl(ddl);
    setInspectorTab("ddl");
    setInspectorVisible(true);
  };

  return {
    expandedNodes,
    toggleNode,
    expandNodes,
    treeFilters,
    setTreeFilter,
    favorites,
    toggleFavorite,
    recentTables,
    addRecentTable,
    selectedTable,
    selectedDdl,
    selectTable,
    showDdl,
    inspectorTab,
    setInspectorTab,
    inspectorVisible,
    setInspectorVisible,
  };
}

export type SchemaTreeState = ReturnType<typeof useSchemaTreeState>;
