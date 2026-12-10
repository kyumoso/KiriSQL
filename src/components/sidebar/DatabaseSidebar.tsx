import { useEffect, useState } from "react";
import type React from "react";
import { FolderPlus, PanelLeft, Search } from "lucide-react";
import { useConnections } from "../../context/ConnectionsContext";
import type { SchemaTreeState } from "../../hooks/useSchemaTreeState";
import { useConnectionFolderActions } from "../../hooks/useConnectionFolderActions";
import { folderOf, groupProfilesByFolder, orderedFolderNames, toggleFolderCollapsed, useFolderView } from "../../connectionFolders";
import type { ConnectionProfile } from "../../types";
import { ConnectionTreeNode, type TreeNodeCallbacks } from "./ConnectionTreeNode";
import { FolderNameInput, FolderRow } from "./FolderRow";
import { ObjectInspector } from "./ObjectInspector";

interface Props extends Omit<TreeNodeCallbacks, "onHoverTip"> {
  width: number;
  tree: SchemaTreeState;
  onHide: () => void;
  onStartResize: (e: React.MouseEvent) => void;
  onOpenTableSearch: () => void;
  onOpenConnections: () => void;
  onInsertColumn: (name: string) => void;
  /** 指定した接続を選んだ状態で .kiri 書き出しダイアログを開く */
  onExportProfiles: (profileIds: string[]) => void;
}

/** ドラッグ中の接続を表すデータ形式（テーブル名などの通常のテキストと区別する） */
const DRAG_TYPE = "application/x-kirisql-profile";

type FolderMenu =
  | { kind: "folder"; x: number; y: number; name: string }
  | { kind: "conn"; x: number; y: number; profile: ConnectionProfile };

/** 左サイドバー：DBツリー＋下部プロパティペイン＋幅変更用スプリッタ */
export function DatabaseSidebar({
  width,
  tree,
  onHide,
  onStartResize,
  onOpenTableSearch,
  onOpenConnections,
  onInsertColumn,
  onExportProfiles,
  ...nodeCallbacks
}: Props) {
  const { profiles, connectedProfiles } = useConnections();
  const { order, collapsed } = useFolderView();
  const folderActions = useConnectionFolderActions();
  // テーブル行にマウスを乗せたときの論理名ツールチップ
  const [hoverTip, setHoverTip] = useState<{ text: string; x: number; y: number } | null>(null);
  const [menu, setMenu] = useState<FolderMenu | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  // ドロップ先：フォルダ名（"" は一覧の直下）か、接続の直前
  const [dropTarget, setDropTarget] = useState<{ folder: string; beforeId?: string } | null>(null);

  const { folders, ungrouped } = groupProfilesByFolder(profiles, order);

  // メニューの外を押したら閉じる
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
    };
  }, [menu]);

  const endDrag = () => {
    setDragId(null);
    setDropTarget(null);
  };

  /** 接続行やフォルダ行をドロップ先にするためのハンドラ */
  const dropHandlers = (folder: string, beforeId?: string) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "move";
      if (dropTarget?.folder !== folder || dropTarget?.beforeId !== beforeId) setDropTarget({ folder, beforeId });
    },
    onDrop: (e: React.DragEvent) => {
      const id = e.dataTransfer.getData(DRAG_TYPE);
      if (!id) return;
      e.preventDefault();
      e.stopPropagation();
      endDrag();
      void folderActions.moveProfile(id, folder, beforeId);
    },
  });

  const renderConn = (prof: ConnectionProfile) => (
    <ConnectionTreeNode
      key={prof.id}
      profile={prof}
      tree={tree}
      onHoverTip={setHoverTip}
      dropBefore={!!dragId && dragId !== prof.id && dropTarget?.beforeId === prof.id}
      rowProps={{
        draggable: true,
        onDragStart: (e) => {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData(DRAG_TYPE, prof.id);
          setDragId(prof.id);
        },
        onDragEnd: endDrag,
        ...dropHandlers(folderOf(prof), prof.id),
        onContextMenu: (e) => {
          e.preventDefault();
          setMenu({ kind: "conn", x: e.clientX, y: e.clientY, profile: prof });
        },
      }}
      {...nodeCallbacks}
    />
  );

  const startNewFolder = async (withProfileId?: string) => {
    const name = await folderActions.createFolder(withProfileId);
    setRenaming(name);
  };

  const menuItem = (fn: () => void) => () => {
    setMenu(null);
    fn();
  };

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
            title="新しいフォルダ — 接続をドラッグしてフォルダに入れられます"
            disabled={profiles.length === 0}
            onClick={() => void startNewFolder()}
          >
            <FolderPlus size={13} />
          </button>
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
          <div
            className={`db-tree-scroll ${dragId && dropTarget?.folder === "" && !dropTarget.beforeId ? "drop-root" : ""}`}
            {...dropHandlers("")}
          >
            {profiles.length === 0 ? (
              <div className="tree-empty">
                <button className="btn-primary" onClick={onOpenConnections}>
                  データベース接続を追加...
                </button>
              </div>
            ) : (
              <>
                {folders.map((f) => {
                  const isCollapsed = collapsed.includes(f.name);
                  return (
                    <div key={`folder:${f.name}`} className="tree-folder-block">
                      {renaming === f.name ? (
                        <FolderNameInput
                          initial={f.name}
                          onDone={(next) => {
                            setRenaming(null);
                            if (next !== null) void folderActions.renameFolder(f.name, next);
                          }}
                        />
                      ) : (
                        <FolderRow
                          name={f.name}
                          count={f.profiles.length}
                          expanded={!isCollapsed}
                          dropTarget={!!dragId && dropTarget?.folder === f.name && !dropTarget.beforeId}
                          onToggle={() => toggleFolderCollapsed(f.name)}
                          onRename={() => setRenaming(f.name)}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setMenu({ kind: "folder", x: e.clientX, y: e.clientY, name: f.name });
                          }}
                          {...dropHandlers(f.name)}
                        />
                      )}
                      {!isCollapsed && f.profiles.length > 0 && (
                        <div className="tree-folder-children">{f.profiles.map(renderConn)}</div>
                      )}
                    </div>
                  );
                })}
                {ungrouped.map(renderConn)}
              </>
            )}
          </div>
        </div>

        {tree.inspectorVisible && <ObjectInspector tree={tree} onInsertColumn={onInsertColumn} />}
      </aside>
      <div className="v-splitter" onMouseDown={onStartResize} />

      {menu && (
        <div
          className="ctx-menu folder-ctx-menu"
          style={{ left: menu.x, top: menu.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {menu.kind === "folder" ? (
            <>
              <button onClick={menuItem(() => setRenaming(menu.name))}>フォルダ名を変更</button>
              <button
                disabled={!profiles.some((p) => folderOf(p) === menu.name)}
                onClick={menuItem(() =>
                  onExportProfiles(profiles.filter((p) => folderOf(p) === menu.name).map((p) => p.id))
                )}
              >
                このフォルダを書き出す (.kiri)...
              </button>
              <div className="ctx-sep" />
              <button onClick={menuItem(() => void folderActions.deleteFolder(menu.name))}>
                フォルダを削除（中の接続は残す）
              </button>
            </>
          ) : (
            <>
              <div className="ctx-menu-label">フォルダへ移動</div>
              {orderedFolderNames(profiles, order).map((name) => (
                <button
                  key={name}
                  className={folderOf(menu.profile) === name ? "checked" : ""}
                  onClick={menuItem(() => void folderActions.moveProfile(menu.profile.id, name))}
                >
                  {name}
                </button>
              ))}
              <button onClick={menuItem(() => void startNewFolder(menu.profile.id))}>新しいフォルダ...</button>
              {folderOf(menu.profile) && (
                <button onClick={menuItem(() => void folderActions.moveProfile(menu.profile.id, ""))}>
                  フォルダから出す
                </button>
              )}
              <div className="ctx-sep" />
              <button onClick={menuItem(() => onExportProfiles([menu.profile.id]))}>
                この接続を書き出す (.kiri)...
              </button>
            </>
          )}
        </div>
      )}

      {/* Instant Hover Logical-Name Floating Badge */}
      {hoverTip && (
        <div className="hover-logical-badge" style={{ left: hoverTip.x, top: hoverTip.y }}>
          {hoverTip.text}
        </div>
      )}
    </>
  );
}

