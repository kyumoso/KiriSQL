import { useCallback, useEffect, useState, type RefObject } from "react";
import type React from "react";
import { FolderPlus, PanelLeft, Search } from "lucide-react";
import { useConnections } from "../../context/ConnectionsContext";
import type { SchemaTreeState } from "../../hooks/useSchemaTreeState";
import { useConnectionFolderActions } from "../../hooks/useConnectionFolderActions";
import { folderOf, groupProfilesByFolder, orderedFolderNames, toggleFolderCollapsed, useFolderView } from "../../connectionFolders";
import type { ConnectionProfile } from "../../types";
import { ConnectionTreeNode, type TreeNodeCallbacks } from "./ConnectionTreeNode";
import { FolderNameInput, FolderRow } from "./FolderRow";
import { ConnDragGhost } from "./ConnDragGhost";
import { useConnectionDrag } from "../../hooks/useConnectionDrag";
import { ObjectInspector } from "./ObjectInspector";
import { DropChoiceMenu, NameDragGhost } from "./NameDropLayer";
import { useEditorNameDrag } from "../../hooks/useEditorNameDrag";
import { identForSql, tableDropChoices, type DropChoice } from "../../dropSql";
import { api } from "../../api";
import type { SqlEditorHandle } from "../SqlEditorPane";
import type { TableMeta } from "../../types";

interface Props extends Omit<TreeNodeCallbacks, "onHoverTip" | "onTablePointerDown"> {
  width: number;
  tree: SchemaTreeState;
  onHide: () => void;
  onStartResize: (e: React.MouseEvent) => void;
  onOpenTableSearch: () => void;
  onOpenConnections: () => void;
  onInsertColumn: (name: string) => void;
  /** テーブル名・カラム名のドラッグ先になる SQLエディター */
  editorRef: RefObject<SqlEditorHandle | null>;
  onToast: (msg: string) => void;
  /** 指定した接続を選んだ状態で .kiri 書き出しダイアログを開く */
  onExportProfiles: (profileIds: string[]) => void;
}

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
  editorRef,
  onToast,
  onExportProfiles,
  ...nodeCallbacks
}: Props) {
  const { profiles, connectedProfiles, sessions } = useConnections();
  const { order, collapsed } = useFolderView();
  const folderActions = useConnectionFolderActions();
  // テーブル行にマウスを乗せたときの論理名ツールチップ
  const [hoverTip, setHoverTip] = useState<{ text: string; x: number; y: number } | null>(null);
  const [menu, setMenu] = useState<FolderMenu | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);

  const { folders, ungrouped } = groupProfilesByFolder(profiles, order);
  const displayList = [...folders.flatMap((f) => f.profiles), ...ungrouped];
  const dnd = useConnectionDrag(
    () => displayList,
    (id, folder, beforeId) => void folderActions.moveProfile(id, folder, beforeId)
  );

  // ---- テーブル名・カラム名を SQLエディターへドラッグ ----
  const nameDrag = useEditorNameDrag(editorRef);
  const [dropMenu, setDropMenu] = useState<{
    x: number;
    y: number;
    pos: number;
    profileId: string;
    table: TableMeta;
    choices: DropChoice[];
  } | null>(null);
  const closeDropMenu = useCallback(() => setDropMenu(null), []);

  const startTableDrag = (e: React.PointerEvent, prof: ConnectionProfile, table: TableMeta) =>
    nameDrag.begin(e, table.name, (point, x, y) => {
      setHoverTip(null);
      const activeSchema = sessions[prof.id]?.activeSchema ?? "";
      setDropMenu({
        x,
        y,
        pos: point.pos,
        profileId: prof.id,
        table,
        choices: tableDropChoices(table, prof.engine, activeSchema),
      });
    });

  const startColumnDrag = (e: React.PointerEvent, name: string) => {
    const engine = profiles.find((p) => p.id === tree.selectedTable?.profileId)?.engine ?? "mysql";
    nameDrag.begin(e, name, (point) => editorRef.current?.insertAt(point.pos, identForSql(name, engine)));
  };

  const pickDropChoice = async (choice: DropChoice) => {
    if (!dropMenu) return;
    const { pos, profileId, table } = dropMenu;
    setDropMenu(null);
    if (choice.text !== null) {
      editorRef.current?.insertAt(pos, choice.text);
      return;
    }
    const before = editorRef.current?.getText();
    try {
      const ddl = await api.fetchTableDdl(profileId, table.schema, table.name);
      // 読んでいる間に書き換わると位置がずれるので、そのときは差し込まない
      if (editorRef.current?.getText() !== before) {
        onToast("定義を読んでいる間にSQLが変わったため、差し込みませんでした。もう一度ドラッグしてください。");
        return;
      }
      editorRef.current?.insertAt(pos, `${ddl.trimEnd()}\n`);
    } catch (e) {
      onToast(`定義を取得できませんでした: ${String(e)}`);
    }
  };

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

  const renderConn = (prof: ConnectionProfile) => (
    <ConnectionTreeNode
      key={prof.id}
      profile={prof}
      tree={tree}
      onHoverTip={setHoverTip}
      onTablePointerDown={startTableDrag}
      dragMark={dnd.connMark(prof.id)}
      rowProps={{
        ...dnd.connProps(prof),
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
            <PanelLeft size={16} />
          </button>
          <span className="tree-search-bar-title">データベース</span>
          <button
            className="icon-mini-btn"
            title="新しいフォルダ — 接続をドラッグしてフォルダに入れられます"
            disabled={profiles.length === 0}
            onClick={() => void startNewFolder()}
          >
            <FolderPlus size={17} className="folder-ico" />
          </button>
          <button
            className="icon-mini-btn"
            title="全スキーマからテーブルを検索 (⌘P)"
            disabled={connectedProfiles.length === 0}
            onClick={onOpenTableSearch}
          >
            <Search size={16} className="ico-blue" />
          </button>
        </div>

        <div className="db-tree-card">
          <div
            className={`db-tree-scroll ${dnd.isRootTarget ? "drop-root" : ""}`}
            data-kdrop="root"
            data-kdrop-scroll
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
                          dropTarget={dnd.isFolderTarget(f.name)}
                          onToggle={() => toggleFolderCollapsed(f.name)}
                          onRename={() => setRenaming(f.name)}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setMenu({ kind: "folder", x: e.clientX, y: e.clientY, name: f.name });
                          }}
                          data-kdrop="folder"
                          data-folder={f.name}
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

        {tree.inspectorVisible && (
          <ObjectInspector tree={tree} onInsertColumn={onInsertColumn} onColumnPointerDown={startColumnDrag} />
        )}
      </aside>
      <div className="v-splitter" onMouseDown={onStartResize} />
      <ConnDragGhost drag={dnd.drag} />
      <NameDragGhost drag={nameDrag.drag} />
      {dropMenu && (
        <DropChoiceMenu
          x={dropMenu.x}
          y={dropMenu.y}
          choices={dropMenu.choices}
          onPick={(c) => void pickDropChoice(c)}
          onClose={closeDropMenu}
        />
      )}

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

