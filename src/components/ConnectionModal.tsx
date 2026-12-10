import React, { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Copy, FileInput, FileOutput, FolderPlus, GripVertical, Plus, Trash2, X } from "lucide-react";
import { api } from "../api";
import { OnePasswordIcon } from "./OnePasswordIcon";
import { ProfileBadge } from "./ProfileBadge";
import { useEnvColors } from "../context/EnvColorsContext";
import { FolderNameInput, FolderRow } from "./sidebar/FolderRow";
import {
  flattenByFolder,
  folderOf,
  getFolderOrder,
  groupProfilesByFolder,
  moveProfileToFolder,
  nextFolderName,
  normalizeFolderName,
  orderedFolderNames,
  removeFolderFromProfiles,
  renameCollapsed,
  renameFolderInProfiles,
  renameInOrder,
  setFolderOrder,
  toggleFolderCollapsed,
  useFolderView,
} from "../connectionFolders";
import {
  COLOR_KEYS,
  COLOR_NAMES,
  ENV_META,
  colorHex,
  resolveProfileAccent,
  type ConnectionProfile,
  type DbEngine,
  type EnvTag,
  type TlsMode,
} from "../types";

interface ConnectionModalProps {
  profiles: ConnectionProfile[];
  initialSelectedId: string | null;
  onClose: () => void;
  onSaveProfiles: (next: ConnectionProfile[]) => Promise<void>;
  onConnect: (profile: ConnectionProfile) => Promise<void>;
  /** .kiri ファイルから接続設定を読み込む（読み込んだ接続は保存済み一覧に追加され、この画面にも反映される） */
  onRequestImport: () => void;
  /** 接続設定を .kiri ファイルに書き出す（この画面で編集中の内容を渡す） */
  onRequestExport: (list: ConnectionProfile[], selectedIds: string[]) => void;
  /** 環境設定で 1Password 連携がオンか（オンのときパスワード欄で取得元を選べる） */
  onePasswordEnabled?: boolean;
  /** 環境設定を開く（1Password の連携確認など） */
  onOpenSettings?: () => void;
  /** 設定画面の「識別カラー」（色ごとの環境区分）を開く */
  onOpenColorSettings?: () => void;
}


/** フォルダ欄の「新しいフォルダ...」（フォルダ名と重ならない値） */
const NEW_FOLDER = "\u0000new-folder";

const makeBlank = (engine: DbEngine = "mysql"): ConnectionProfile => ({
  id: crypto.randomUUID(),
  name: "新規接続",
  engine,
  host: "127.0.0.1",
  port: engine === "postgresql" ? 5432 : 3306,
  database: "",
  username: engine === "postgresql" ? "postgres" : "root",
  password: "",
  savePassword: true,
  sqlitePath: "",
  isReadOnly: false,
  environment: "dev",
  colorTag: "",
  useSshTunnel: false,
  sshHost: "",
  sshPort: 22,
  sshUser: "",
  sshIdentityFile: "~/.ssh/id_ed25519",
  allowTlsFallback: true,
  tlsMode: "noVerify",
  tlsCaFile: "",
  onePasswordRef: "",
});

export const ConnectionModal: React.FC<ConnectionModalProps> = ({
  profiles,
  initialSelectedId,
  onClose,
  onSaveProfiles,
  onConnect,
  onRequestImport,
  onRequestExport,
  onePasswordEnabled = false,
  onOpenSettings,
  onOpenColorSettings,
}) => {
  const [list, setList] = useState<ConnectionProfile[]>(
    profiles.length > 0 ? flattenByFolder(profiles, getFolderOrder()) : [makeBlank("mysql")]
  );
  // フォルダの並び順（空のフォルダを含む）。保存したときに反映する
  const [folders, setFolders] = useState<string[]>(() => orderedFolderNames(profiles, getFolderOrder()));
  const { collapsed } = useFolderView();
  const [renamingFolder, setRenamingFolder] = useState<string | null>(null);
  const [dropFolder, setDropFolder] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string>(
    initialSelectedId && profiles.some((p) => p.id === initialSelectedId)
      ? initialSelectedId
      : (profiles[0]?.id ?? list[0].id)
  );
  const [sectionTab, setSectionTab] = useState<"basic" | "ssh">("basic");
  const [busy, setBusy] = useState(false);
  const [testBusy, setTestBusy] = useState(false);
  const [testStatus, setTestStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropId, setDropId] = useState<string | null>(null);
  // パスワードの取得元に 1Password を選んだ接続（参照を入力する前でも入力欄を出すため）
  const [onePasswordIds, setOnePasswordIds] = useState<Set<string>>(
    () => new Set(profiles.filter((p) => p.onePasswordRef?.trim()).map((p) => p.id))
  );

  // ダイアログを開いている間に外から接続設定が変わったとき（.kiri の読み込み・保護ロック切替など）、
  // 追加・変更された接続をこの画面の一覧にも反映する
  const prevProfilesRef = useRef(profiles);
  useEffect(() => {
    const prev = prevProfilesRef.current;
    if (prev === profiles) return;
    prevProfilesRef.current = profiles;
    const prevById = new Map(prev.map((p) => [p.id, p]));
    const changed = profiles.filter((p) => prevById.get(p.id) !== p);
    if (changed.length === 0) return;
    setList((cur) => {
      const next = [...cur];
      for (const p of changed) {
        const idx = next.findIndex((x) => x.id === p.id);
        if (idx >= 0) next[idx] = p;
        else next.push(p);
      }
      return next;
    });
  }, [profiles]);

  const activeIndex = Math.max(0, list.findIndex((p) => p.id === selectedId));
  const active = list[activeIndex] ?? list[0];
  const envColors = useEnvColors();
  // 本番タグ（SSH トンネルなし）はバックエンド側で常に暗号化なし再接続を拒否するので、チェックを固定する
  const tlsMode = active?.tlsMode ?? "noVerify";
  const tlsVerifies = tlsMode !== "noVerify";
  // 証明書を検証する設定では、検証に失敗した接続を暗号化なしで迂回させない（バックエンドも同じ判定）
  const tlsFallbackLocked =
    tlsVerifies || (active?.environment === "prod" && !active?.useSshTunnel);

  const usesOnePassword =
    !!active?.onePasswordRef?.trim() || (!!active && onePasswordIds.has(active.id));
  // 取得元の切替は、環境設定で 1Password 連携をオンにしたとき（または既に参照がある接続）だけ出す
  const showPasswordSource = onePasswordEnabled || usesOnePassword;

  const setPasswordSource = (source: "manual" | "onePassword") => {
    setOnePasswordIds((prev) => {
      const next = new Set(prev);
      if (source === "onePassword") next.add(active.id);
      else next.delete(active.id);
      return next;
    });
    if (source === "onePassword") {
      // 1Password から毎回読み出すので、KiriSQL 側（キーチェーン）には保存しない
      updateActive({ password: "", savePassword: false });
    } else {
      updateActive({ onePasswordRef: "", savePassword: true });
    }
  };

  const updateActive = (patch: Partial<ConnectionProfile>) => {
    setList((prev) =>
      prev.map((p) => (p.id === active.id ? { ...p, ...patch } : p))
    );
  };

  const handleAdd = () => {
    // 選択中の接続と同じフォルダに追加する
    const p = { ...makeBlank("mysql"), folder: active ? folderOf(active) : "" };
    setList((prev) => moveProfileToFolder([...prev, p], p.id, p.folder));
    setSelectedId(p.id);
    setTestStatus(null);
  };

  const handleDuplicate = () => {
    const dup: ConnectionProfile = {
      ...active,
      id: crypto.randomUUID(),
      name: `${active.name} (コピー)`,
    };
    setList((prev) => {
      const idx = prev.findIndex((p) => p.id === active.id);
      if (idx < 0) return [...prev, dup];
      const next = [...prev];
      next.splice(idx + 1, 0, dup);
      return next;
    });
    setSelectedId(dup.id);
    setTestStatus(null);
  };

  const handleDelete = () => {
    const next = list.filter((p) => p.id !== active.id);
    if (next.length === 0) {
      const b = makeBlank("mysql");
      setList([b]);
      setSelectedId(b.id);
    } else {
      const nextIdx = Math.min(activeIndex, next.length - 1);
      setList(next);
      setSelectedId(next[nextIdx].id);
    }
    setTestStatus(null);
  };

  // 画面の並び（フォルダ順）と、選択中の接続と同じフォルダの接続
  const grouped = groupProfilesByFolder(list, folders);
  const displayList = [...grouped.folders.flatMap((f) => f.profiles), ...grouped.ungrouped];
  const siblings = active ? displayList.filter((p) => folderOf(p) === folderOf(active)) : [];
  const siblingIdx = active ? siblings.findIndex((p) => p.id === active.id) : -1;

  /** 同じフォルダの中で1つ上・下へ動かす */
  const handleMove = (delta: -1 | 1) => {
    const target = siblings[siblingIdx + delta];
    if (!target) return;
    // 下へ動かすときは「2つ下の直前」＝ 1つ下の直後
    const before = delta < 0 ? target.id : siblings[siblingIdx + 2]?.id ?? null;
    setList((prev) => moveProfileToFolder(prev, active.id, folderOf(active), before));
  };

  /** ドラッグした接続を target の位置（別フォルダならそのフォルダ）へ動かす */
  const handleDropReorder = (fromId: string, target: ConnectionProfile) => {
    if (fromId === target.id) return;
    const from = displayList.findIndex((p) => p.id === fromId);
    const to = displayList.findIndex((p) => p.id === target.id);
    const folder = folderOf(target);
    let before: string | null = target.id;
    if (from >= 0 && from < to) {
      // 下へドラッグしたときは target の後ろに置く
      const same = displayList.filter((p) => folderOf(p) === folder && p.id !== fromId);
      before = same[same.findIndex((p) => p.id === target.id) + 1]?.id ?? null;
    }
    setList((prev) => moveProfileToFolder(prev, fromId, folder, before));
  };

  const moveToFolder = (id: string, folder: string) =>
    setList((prev) => moveProfileToFolder(prev, id, folder));

  /** 新しいフォルダを作り、名前の入力を始める（接続を渡すとその接続を入れる） */
  const handleNewFolder = (withId?: string) => {
    const names = orderedFolderNames(list, folders);
    const name = nextFolderName(names);
    setFolders([...names, name]);
    if (withId) moveToFolder(withId, name);
    setRenamingFolder(name);
  };

  const handleRenameFolder = (from: string, raw: string) => {
    const to = normalizeFolderName(raw);
    if (!to || to === from) return;
    setFolders((prev) => renameInOrder(orderedFolderNames(list, prev), from, to));
    setList((prev) => renameFolderInProfiles(prev, from, to));
    renameCollapsed(from, to);
  };

  const handleDeleteFolder = (name: string) => {
    setFolders((prev) => prev.filter((n) => n !== name));
    setList((prev) => removeFolderFromProfiles(prev, name));
  };

  /** 保存する一覧：画面の並び順にし、フォルダ名を整える */
  const listForSave = () => {
    setFolderOrder(orderedFolderNames(list, folders));
    return flattenByFolder(list, folders).map((p) => ({ ...p, folder: normalizeFolderName(p.folder ?? "") }));
  };

  const handleBrowseSqlite = async () => {
    const picked = await api.openFileDialog([
      { name: "SQLite", extensions: ["sqlite", "sqlite3", "db"] },
    ]);
    if (typeof picked === "string") {
      updateActive({ sqlitePath: picked });
    }
  };

  const handleBrowseTlsCa = async () => {
    const picked = await api.openFileDialog([
      { name: "CA 証明書 (PEM)", extensions: ["pem", "crt", "cer"] },
    ]);
    if (typeof picked === "string") {
      updateActive({ tlsCaFile: picked });
    }
  };

  const handleBrowseSshKey = async () => {
    const picked = await api.openFileDialog([]);
    if (typeof picked === "string") {
      updateActive({ sshIdentityFile: picked });
    }
  };

  const handleTestConnection = async () => {
    setTestBusy(true);
    setTestStatus({ ok: true, msg: "接続テスト中..." });
    try {
      const msg = await api.testConnection(active);
      setTestStatus({ ok: true, msg });
    } catch (e) {
      setTestStatus({ ok: false, msg: `接続失敗: ${String(e)}` });
    } finally {
      setTestBusy(false);
    }
  };

  const handleSaveOnly = async () => {
    await onSaveProfiles(listForSave());
    onClose();
  };

  const handleSaveAndConnect = async () => {
    setBusy(true);
    try {
      await onSaveProfiles(listForSave());
      await onConnect(active);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const engineLabel = (eng: DbEngine) =>
    eng === "mysql" ? "MySQL" : eng === "postgresql" ? "PostgreSQL" : "SQLite";

  const endDrag = () => {
    setDragId(null);
    setDropId(null);
    setDropFolder(null);
  };

  /** 書き出しダイアログに渡す一覧（編集中の内容。フォルダ名は整えておく） */
  const listForExport = () =>
    flattenByFolder(list, folders).map((p) => ({ ...p, folder: normalizeFolderName(p.folder ?? "") }));

  const renderItem = (p: ConnectionProfile) => {
    const accent = resolveProfileAccent(p, envColors);
    const endpoint =
      p.engine === "sqlite"
        ? p.sqlitePath || ":memory:"
        : `${p.host}:${p.port || (p.engine === "postgresql" ? 5432 : 3306)}`;
    const idx = displayList.findIndex((x) => x.id === p.id);
    const dragIdx = dragId ? displayList.findIndex((x) => x.id === dragId) : -1;
    const isDragging = dragId === p.id;
    const isDropBefore = dropId === p.id && dragIdx >= 0 && dragIdx > idx;
    const isDropAfter = dropId === p.id && dragIdx >= 0 && dragIdx < idx;
    return (
      <div
        key={p.id}
        draggable
        role="button"
        tabIndex={0}
        className={`conn-list-item-card ${p.id === active.id ? "active" : ""} ${isDragging ? "dragging" : ""} ${isDropBefore ? "drop-before" : ""} ${isDropAfter ? "drop-after" : ""}`}
        onClick={() => {
          setSelectedId(p.id);
          setTestStatus(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setSelectedId(p.id);
            setTestStatus(null);
          }
        }}
        onDragStart={(e) => {
          setDragId(p.id);
          setSelectedId(p.id);
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", p.id);
        }}
        onDragOver={(e) => {
          if (!dragId) return;
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = "move";
          if (dropId !== p.id) setDropId(p.id);
          if (dropFolder !== null) setDropFolder(null);
        }}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (dragId) handleDropReorder(dragId, p);
          endDrag();
        }}
        onDragEnd={endDrag}
      >
        <div className="conn-item-top">
          <span className="conn-drag-handle" title="ドラッグで並び替え">
            <GripVertical size={12} />
          </span>
          <ProfileBadge profile={p} />
          <span className="conn-list-name">{p.name || "(無題)"}</span>
        </div>
        <div className="conn-item-sub">
          {engineLabel(p.engine)} · {endpoint}
        </div>
      </div>
    );
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card conn-modal-swift">
        <div className="modal-header">
          <h3>データベース接続設定</h3>
          <button className="icon-mini-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="conn-modal-body">
          {/* Left Profile List Card */}
          <div className="conn-list-col">
            <div className="conn-list-toolbar">
              <div className="conn-list-toolbar-group">
                <button className="mini-pill" onClick={handleAdd} title="新しい接続を追加">
                  <Plus size={12} /> 追加
                </button>
                <button className="mini-pill" onClick={handleDuplicate} title="選択中の接続を複製">
                  <Copy size={12} /> 複製
                </button>
                <button className="mini-pill danger" onClick={handleDelete} title="選択中の接続を削除">
                  <Trash2 size={12} /> 削除
                </button>
              </div>
              <div className="conn-list-toolbar-group">
                <button
                  className="mini-pill icon-only"
                  onClick={() => handleNewFolder()}
                  title="新しいフォルダ — 接続をドラッグしてフォルダに入れられます"
                >
                  <FolderPlus size={12} />
                </button>
                <button
                  className="mini-pill icon-only"
                  disabled={siblingIdx <= 0}
                  onClick={() => handleMove(-1)}
                  title="上へ移動"
                >
                  <ArrowUp size={12} />
                </button>
                <button
                  className="mini-pill icon-only"
                  disabled={siblingIdx < 0 || siblingIdx >= siblings.length - 1}
                  onClick={() => handleMove(1)}
                  title="下へ移動"
                >
                  <ArrowDown size={12} />
                </button>
              </div>
            </div>
            <div
              className={`conn-list-items ${dragId && dropFolder === "" ? "drop-root" : ""}`}
              onDragOver={(e) => {
                if (!dragId) return;
                e.preventDefault();
                if (dropFolder !== "") setDropFolder("");
                if (dropId) setDropId(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                // 一覧の空いているところに落としたら、フォルダの外（末尾）へ
                if (dragId) moveToFolder(dragId, "");
                endDrag();
              }}
            >
              {grouped.folders.map((f) => (
                <div key={`folder:${f.name}`} className="conn-folder-block">
                  {renamingFolder === f.name ? (
                    <FolderNameInput
                      initial={f.name}
                      onDone={(next) => {
                        setRenamingFolder(null);
                        if (next !== null) handleRenameFolder(f.name, next);
                      }}
                    />
                  ) : (
                    <div className="conn-folder-head">
                      <FolderRow
                        name={f.name}
                        count={f.profiles.length}
                        expanded={!collapsed.includes(f.name)}
                        dropTarget={!!dragId && dropFolder === f.name}
                        onToggle={() => toggleFolderCollapsed(f.name)}
                        onRename={() => setRenamingFolder(f.name)}
                        onDragOver={(e) => {
                          if (!dragId) return;
                          e.preventDefault();
                          e.stopPropagation();
                          if (dropFolder !== f.name) setDropFolder(f.name);
                          if (dropId) setDropId(null);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          if (dragId) moveToFolder(dragId, f.name);
                          endDrag();
                        }}
                      />
                      <div className="conn-folder-actions">
                        <button
                          className="icon-mini-btn"
                          title="このフォルダの接続を .kiri に書き出す"
                          disabled={f.profiles.length === 0}
                          onClick={() => onRequestExport(listForExport(), f.profiles.map((p) => p.id))}
                        >
                          <FileOutput size={12} />
                        </button>
                        <button
                          className="icon-mini-btn"
                          title="フォルダを削除（中の接続はフォルダの外へ移します）"
                          onClick={() => handleDeleteFolder(f.name)}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                  )}
                  {!collapsed.includes(f.name) && f.profiles.length > 0 && (
                    <div className="conn-folder-children">{f.profiles.map(renderItem)}</div>
                  )}
                  {!collapsed.includes(f.name) && f.profiles.length === 0 && (
                    <div className="conn-folder-empty">接続をここへドラッグ</div>
                  )}
                </div>
              ))}
              {grouped.ungrouped.map(renderItem)}
            </div>
            <div className="conn-list-share-bar">
              <button
                className="mini-pill"
                onClick={onRequestImport}
                title="共有された接続設定ファイル (.kiri) を読み込む"
              >
                <FileInput size={12} /> 読み込み...
              </button>
              <button
                className="mini-pill"
                onClick={() => onRequestExport(listForExport(), [active.id])}
                title="接続設定を .kiri ファイルに書き出して共有する（パスワードは含まれません）"
              >
                <FileOutput size={12} /> 書き出し...
              </button>
            </div>
          </div>

          {/* Right Tabbed Form */}
          <div className="conn-form-col">
            <div className="conn-seg-bar">
              <div className="seg-group">
                <button
                  className={sectionTab === "basic" ? "active" : ""}
                  onClick={() => setSectionTab("basic")}
                >
                  基本接続設定
                </button>
                <button
                  className={sectionTab === "ssh" ? "active" : ""}
                  onClick={() => setSectionTab("ssh")}
                >
                  SSH踏み台・詳細設定
                </button>
              </div>
            </div>

            {sectionTab === "basic" ? (
              <div className="conn-form-fields">
                <div className="form-row">
                  <label>接続表示名</label>
                  <input
                    value={active.name}
                    onChange={(e) => updateActive({ name: e.target.value })}
                  />
                </div>

                <div className="form-row">
                  <label>フォルダ</label>
                  <select
                    value={folderOf(active)}
                    onChange={(e) => {
                      if (e.target.value === NEW_FOLDER) handleNewFolder(active.id);
                      else moveToFolder(active.id, e.target.value);
                    }}
                  >
                    <option value="">（フォルダに入れない）</option>
                    {grouped.folders.map((f) => (
                      <option key={f.name} value={f.name}>
                        {f.name}
                      </option>
                    ))}
                    <option value={NEW_FOLDER}>＋ 新しいフォルダ...</option>
                  </select>
                </div>

                <div className="form-row two-col">
                  <div>
                    <label>DB種別</label>
                    <select
                      value={active.engine}
                      onChange={(e) => {
                        const eng = e.target.value as DbEngine;
                        updateActive({
                          engine: eng,
                          port:
                            eng === "postgresql" ? 5432 : eng === "mysql" ? 3306 : 0,
                        });
                      }}
                    >
                      <option value="mysql">MySQL / MariaDB</option>
                      <option value="postgresql">PostgreSQL</option>
                      <option value="sqlite">SQLite</option>
                    </select>
                  </div>
                  <div>
                    <label>環境区分</label>
                    <select
                      value={active.environment}
                      onChange={(e) => updateActive({ environment: e.target.value as EnvTag })}
                    >
                      <option value="dev">開発</option>
                      <option value="staging">検証</option>
                      <option value="prod">本番</option>
                    </select>
                  </div>
                </div>

                <div className="form-row">
                  <label>
                    識別カラー
                    {onOpenColorSettings && (
                      <>
                        {" "}
                        <button
                          type="button"
                          className="link-btn"
                          style={{ fontSize: "inherit" }}
                          onClick={onOpenColorSettings}
                          title="「自動」で使う環境区分ごとの色は設定画面で決めます"
                        >
                          「自動」の色を設定...
                        </button>
                      </>
                    )}
                  </label>
                  <div className="color-swatch-row">
                    {(["", ...COLOR_KEYS] as const).map((key) => {
                      const isSel = (active.colorTag || "") === key;
                      const hex = key ? colorHex(key) : colorHex(envColors[active.environment]);
                      return (
                        <button
                          key={key || "auto"}
                          type="button"
                          className={`color-swatch-btn ${isSel ? "selected" : ""}`}
                          title={
                            key
                              ? COLOR_NAMES[key]
                              : `環境区分の色（${ENV_META[active.environment].label} = ${COLOR_NAMES[envColors[active.environment]]}）`
                          }
                          onClick={() => updateActive({ colorTag: key })}
                        >
                          <span className="swatch-dot" style={{ backgroundColor: hex }} />
                          <span>{key ? COLOR_NAMES[key] : "自動"}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="form-checks">
                  <label>
                    <input
                      type="checkbox"
                      checked={active.isReadOnly}
                      onChange={(e) =>
                        updateActive({ isReadOnly: e.target.checked })
                      }
                    />
                    読み取り専用保護ロックを有効にする（本番DB誤更新・削除防止）
                  </label>
                </div>

                {active.engine === "sqlite" ? (
                  <div className="form-row">
                    <label>SQLiteファイル (空欄でインメモリ)</label>
                    <div className="inline-input-btn">
                      <input
                        value={active.sqlitePath}
                        onChange={(e) =>
                          updateActive({ sqlitePath: e.target.value })
                        }
                        placeholder="/path/to/database.sqlite"
                      />
                      <button className="mini-pill" onClick={handleBrowseSqlite}>
                        参照...
                      </button>
                      <button
                        className="mini-pill"
                        onClick={() => updateActive({ sqlitePath: "" })}
                      >
                        :memory:
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="form-row two-col">
                      <div style={{ flex: 3 }}>
                        <label>ホスト / IP</label>
                        <input
                          value={active.host}
                          onChange={(e) => updateActive({ host: e.target.value })}
                        />
                      </div>
                      <div style={{ flex: 1 }}>
                        <label>ポート</label>
                        <input
                          type="number"
                          value={active.port}
                          onChange={(e) =>
                            updateActive({ port: Number(e.target.value) || 0 })
                          }
                        />
                      </div>
                    </div>

                    <div className="form-row">
                      <label>DB名 / スキーマ (空欄で全スキーマ一覧取得)</label>
                      <input
                        value={active.database}
                        onChange={(e) => updateActive({ database: e.target.value })}
                      />
                    </div>

                    <div className="form-row two-col">
                      <div>
                        <label>ユーザー名</label>
                        <input
                          value={active.username}
                          onChange={(e) =>
                            updateActive({ username: e.target.value })
                          }
                        />
                      </div>
                      <div>
                        <div className="pwd-label-row">
                          <label>パスワード</label>
                          {showPasswordSource && (
                            <div className="pwd-source" role="radiogroup" aria-label="パスワードの取得元">
                              <button
                                type="button"
                                role="radio"
                                aria-checked={!usesOnePassword}
                                className={!usesOnePassword ? "active" : ""}
                                onClick={() => setPasswordSource("manual")}
                              >
                                直接入力
                              </button>
                              <button
                                type="button"
                                role="radio"
                                aria-checked={usesOnePassword}
                                className={usesOnePassword ? "active" : ""}
                                onClick={() => setPasswordSource("onePassword")}
                              >
                                <OnePasswordIcon size={11} />
                                1Password
                              </button>
                            </div>
                          )}
                        </div>
                        {usesOnePassword ? (
                          <div className="op-ref-field">
                          <OnePasswordIcon size={14} />
                          <input
                            className="op-ref-input"
                            value={active.onePasswordRef ?? ""}
                            spellCheck={false}
                            autoCapitalize="off"
                            autoCorrect="off"
                            placeholder="op://保管庫/アイテム/password"
                            onChange={(e) =>
                              updateActive({ onePasswordRef: e.target.value })
                            }
                          />
                          </div>
                        ) : (
                          <input
                            type="password"
                            value={active.password}
                            onChange={(e) =>
                              updateActive({ password: e.target.value })
                            }
                          />
                        )}
                      </div>
                    </div>
                    {usesOnePassword && (
                      <div className="form-row">
                        <div className="form-hint">
                          接続のたびに 1Password CLI (op) でパスワードを読み出します（KiriSQL には保存しません）。
                          参照は 1Password アプリでアイテムのフィールドを右クリック →「シークレット参照をコピー」で取得できます。
                          CLI の準備や連携の確認は{" "}
                          {onOpenSettings ? (
                            <button type="button" className="link-btn" style={{ fontSize: "inherit" }} onClick={onOpenSettings}>
                              設定 → 1Password
                            </button>
                          ) : (
                            "設定 → 1Password"
                          )}{" "}
                          から行えます。
                        </div>
                      </div>
                    )}

                    <div className="form-row">
                      <label>サーバー証明書の検証 (TLS)</label>
                      <select
                        value={tlsMode}
                        onChange={(e) =>
                          updateActive({ tlsMode: e.target.value as TlsMode })
                        }
                      >
                        <option value="noVerify">検証しない（暗号化のみ。自己署名の開発 DB 向け）</option>
                        <option value="verify">検証する（認証局とホスト名を確認）</option>
                      </select>
                      <div className="form-hint">
                        {!tlsVerifies
                          ? "通信は暗号化しますが、接続先が本物のサーバーかは確認しません。社外のネットワークを通る DB や本番 DB では「検証する」をおすすめします。"
                          : active.useSshTunnel
                          ? "SSH トンネル経由では接続先が 127.0.0.1 になるため証明書は検証せず、暗号化のみ行います（経路は SSH で保護されます）。暗号化なしへの切り替えはしません。"
                          : "なりすましサーバーへの接続を防ぎます。検証に失敗したときは接続しません。ホストには証明書に書かれた名前（例: xxx.rds.amazonaws.com）を入力してください。"}
                      </div>
                    </div>
                    {tlsVerifies && (
                      <div className="form-row">
                        <label>CA 証明書ファイル（任意）</label>
                        <div className="inline-input-btn">
                          <input
                            value={active.tlsCaFile ?? ""}
                            onChange={(e) =>
                              updateActive({ tlsCaFile: e.target.value })
                            }
                            placeholder="空欄なら OS が信頼する認証局を使用（自己署名・社内 CA・AWS RDS などは指定）"
                          />
                          <button className="mini-pill" onClick={handleBrowseTlsCa}>
                            参照...
                          </button>
                        </div>
                      </div>
                    )}

                    <div className="form-checks">
                      <label style={usesOnePassword ? { display: "none" } : undefined}>
                        <input
                          type="checkbox"
                          checked={active.savePassword}
                          onChange={(e) =>
                            updateActive({ savePassword: e.target.checked })
                          }
                        />
                        パスワードを保存する（未チェック時は接続時にパスワード入力ダイアログを表示）
                      </label>
                      <label
                        title={
                          tlsVerifies
                            ? "証明書を検証する設定では、暗号化なしでは接続しません"
                            : tlsFallbackLocked
                            ? "本番 (prod) タグの接続は、SSH トンネル経由を除き暗号化なしでは接続しません"
                            : undefined
                        }
                      >
                        <input
                          type="checkbox"
                          checked={
                            !tlsFallbackLocked &&
                            active.allowTlsFallback !== false
                          }
                          disabled={tlsFallbackLocked}
                          onChange={(e) =>
                            updateActive({ allowTlsFallback: e.target.checked })
                          }
                        />
                        TLS に失敗したら暗号化なしで再接続する
                        {tlsVerifies
                          ? "（証明書を検証する設定では無効）"
                          : tlsFallbackLocked
                          ? "（本番タグでは無効）"
                          : "（オフにすると暗号化できないときは接続エラーにします）"}
                      </label>
                    </div>
                  </>
                )}
              </div>
            ) : (
              <div className="conn-form-fields">
                <div className="form-checks">
                  <label>
                    <input
                      type="checkbox"
                      checked={active.useSshTunnel}
                      onChange={(e) =>
                        updateActive({ useSshTunnel: e.target.checked })
                      }
                    />
                    SSH踏み台サーバー経由でローカルポートフォワード接続する
                  </label>
                </div>

                {active.useSshTunnel && (
                  <>
                    <div className="ssh-route-summary">
                      接続経路: ローカル -&gt; SSH踏み台 ({active.sshUser || "user"}@
                      {active.sshHost || "bastion"}:{active.sshPort || 22}) -&gt; DB (
                      {active.host || "127.0.0.1"}:{active.port || 3306})
                    </div>
                    <div className="form-row two-col">
                      <div style={{ flex: 3 }}>
                        <label>SSH踏み台ホスト</label>
                        <input
                          value={active.sshHost}
                          onChange={(e) =>
                            updateActive({ sshHost: e.target.value })
                          }
                          placeholder="bastion.example.com"
                        />
                      </div>
                      <div style={{ flex: 1 }}>
                        <label>SSHポート</label>
                        <input
                          type="number"
                          value={active.sshPort || 22}
                          onChange={(e) =>
                            updateActive({
                              sshPort: Number(e.target.value) || 22,
                            })
                          }
                        />
                      </div>
                    </div>
                    <div className="form-row">
                      <label>SSHユーザー名</label>
                      <input
                        value={active.sshUser}
                        onChange={(e) => updateActive({ sshUser: e.target.value })}
                      />
                    </div>
                    <div className="form-row">
                      <label>SSH秘密鍵</label>
                      <div className="inline-input-btn">
                        <input
                          value={active.sshIdentityFile}
                          onChange={(e) =>
                            updateActive({ sshIdentityFile: e.target.value })
                          }
                          placeholder="~/.ssh/id_ed25519"
                        />
                        <button className="mini-pill" onClick={handleBrowseSshKey}>
                          参照...
                        </button>
                      </div>
                    </div>
                    <div className="form-row two-col">
                      <div style={{ flex: 3 }}>
                        <label>踏み台先DBホスト (基本設定と同期)</label>
                        <input
                          value={active.host}
                          onChange={(e) => updateActive({ host: e.target.value })}
                        />
                      </div>
                      <div style={{ flex: 1 }}>
                        <label>DBポート</label>
                        <input
                          type="number"
                          value={active.port}
                          onChange={(e) =>
                            updateActive({ port: Number(e.target.value) || 0 })
                          }
                        />
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="modal-footer space-between">
          <div style={{ display: "flex", alignItems: "center", gap: "10px", minWidth: 0, flex: 1 }}>
            <button
              className="btn-secondary"
              style={{ whiteSpace: "nowrap", flexShrink: 0 }}
              disabled={testBusy}
              onClick={handleTestConnection}
            >
              {testBusy ? "テスト中..." : "接続テスト"}
            </button>
            {testStatus && (
              <span
                style={{
                  fontSize: "11px",
                  color: testStatus.ok ? "var(--logic-green)" : "var(--danger)",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  minWidth: 0,
                }}
                title={testStatus.msg}
              >
                {testStatus.msg}
              </span>
            )}
          </div>
          <div style={{ display: "flex", gap: "8px", flexShrink: 0 }}>
            <button className="btn-secondary" style={{ whiteSpace: "nowrap" }} onClick={onClose}>
              キャンセル
            </button>
            <button className="btn-secondary" style={{ whiteSpace: "nowrap" }} onClick={handleSaveOnly}>
              保存
            </button>
            <button
              className="btn-primary"
              style={{ whiteSpace: "nowrap" }}
              disabled={busy}
              onClick={handleSaveAndConnect}
            >
              {busy ? "接続中..." : "保存して接続"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
