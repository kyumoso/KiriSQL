import { useState } from "react";
import type React from "react";
import { PanelLeft, Search } from "lucide-react";
import { useConnections } from "../../context/ConnectionsContext";
import type { SchemaTreeState } from "../../hooks/useSchemaTreeState";
import { ConnectionTreeNode, type TreeNodeCallbacks } from "./ConnectionTreeNode";
import { ObjectInspector } from "./ObjectInspector";

interface Props extends Omit<TreeNodeCallbacks, "onHoverTip"> {
  width: number;
  tree: SchemaTreeState;
  onHide: () => void;
  onStartResize: (e: React.MouseEvent) => void;
  onOpenTableSearch: () => void;
  onOpenConnections: () => void;
  onInsertColumn: (name: string) => void;
}

/** 左サイドバー：DBツリー＋下部プロパティペイン＋幅変更用スプリッタ */
export function DatabaseSidebar({
  width,
  tree,
  onHide,
  onStartResize,
  onOpenTableSearch,
  onOpenConnections,
  onInsertColumn,
  ...nodeCallbacks
}: Props) {
  const { profiles, connectedProfiles } = useConnections();
  // テーブル行にマウスを乗せたときの論理名ツールチップ
  const [hoverTip, setHoverTip] = useState<{ text: string; x: number; y: number } | null>(null);

  return (
    <>
      <aside className="left-sidebar" style={{ width }}>
        <div className="tree-search-bar">
          <button className="icon-mini-btn" title="データベースツリーを隠す (F12)" onClick={onHide}>
            <PanelLeft size={13} />
          </button>
          <span className="tree-search-bar-title">データベース</span>
          <button
            className="icon-mini-btn"
            title="全スキーマからテーブルを検索 (⌘P)"
            disabled={connectedProfiles.length === 0}
            onClick={onOpenTableSearch}
          >
            <Search size={13} className="ico-blue" />
          </button>
        </div>

        <div className="db-tree-card">
          <div className="db-tree-scroll">
            {profiles.length === 0 ? (
              <div className="tree-empty">
                <button className="btn-primary" onClick={onOpenConnections}>
                  データベース接続を追加...
                </button>
              </div>
            ) : (
              profiles.map((prof) => (
                <ConnectionTreeNode
                  key={prof.id}
                  profile={prof}
                  tree={tree}
                  onHoverTip={setHoverTip}
                  {...nodeCallbacks}
                />
              ))
            )}
          </div>
        </div>

        {tree.inspectorVisible && <ObjectInspector tree={tree} onInsertColumn={onInsertColumn} />}
      </aside>
      <div className="v-splitter" onMouseDown={onStartResize} />

      {/* Instant Hover Logical-Name Floating Badge */}
      {hoverTip && (
        <div className="hover-logical-badge" style={{ left: hoverTip.x, top: hoverTip.y }}>
          {hoverTip.text}
        </div>
      )}
    </>
  );
}
