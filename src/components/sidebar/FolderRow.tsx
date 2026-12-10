import { useEffect, useRef, useState } from "react";
import type React from "react";
import { Folder, FolderOpen } from "lucide-react";
import { MAX_FOLDER_NAME } from "../../connectionFolders";

interface FolderRowProps extends React.HTMLAttributes<HTMLDivElement> {
  name: string;
  count: number;
  expanded: boolean;
  /** ドラッグ中の接続をこのフォルダに落とせる */
  dropTarget?: boolean;
  onToggle: () => void;
  onRename?: () => void;
  className?: string;
}

/** 接続一覧のフォルダ行（クリックで開閉、ダブルクリックで名前を変更） */
export function FolderRow({
  name,
  count,
  expanded,
  dropTarget,
  onToggle,
  onRename,
  className = "",
  ...rest
}: FolderRowProps) {
  return (
    <div
      {...rest}
      className={`tree-folder-row ${dropTarget ? "drop-target" : ""} ${className}`}
      role="button"
      tabIndex={0}
      aria-expanded={expanded}
      title={`${name} — ダブルクリックで名前を変更・右クリックでメニュー`}
      onClick={onToggle}
      onDoubleClick={(e) => {
        e.stopPropagation();
        onRename?.();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onToggle();
        } else if (e.key === "F2") {
          e.preventDefault();
          onRename?.();
        }
      }}
    >
      <span className="tree-caret">
        <svg className={`tree-caret-svg ${expanded ? "open" : ""}`} width="9" height="9" viewBox="0 0 10 10" aria-hidden="true">
          <polygon points="2,1 9,5 2,9" fill="currentColor" />
        </svg>
      </span>
      {expanded ? <FolderOpen size={13} className="folder-ico" /> : <Folder size={13} className="folder-ico" />}
      <span className="tree-folder-name">{name}</span>
      <span className="tree-count">{count}</span>
    </div>
  );
}

/** フォルダ名の入力欄（Enter / フォーカスを外すと確定、Esc で取り消し → null） */
export function FolderNameInput({
  initial,
  onDone,
}: {
  initial: string;
  onDone: (name: string | null) => void;
}) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const doneRef = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (v: string | null) => {
    if (doneRef.current) return;
    doneRef.current = true;
    onDone(v);
  };
  return (
    <div className="tree-folder-row editing">
      <span className="tree-caret" />
      <FolderOpen size={13} className="folder-ico" />
      <input
        ref={ref}
        className="tree-folder-input"
        value={value}
        maxLength={MAX_FOLDER_NAME}
        aria-label="フォルダ名"
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter" && !e.nativeEvent.isComposing) finish(value);
          else if (e.key === "Escape") finish(null);
        }}
        onBlur={() => finish(value)}
      />
    </div>
  );
}
