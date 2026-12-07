import React from "react";
import { X } from "lucide-react";
import type { UpdateDialogState } from "../hooks/useAppUpdater";

interface UpdateModalProps {
  state: UpdateDialogState;
  onInstall: () => void;
  onClose: () => void;
}

/** アップデート確認の結果を出す小さなダイアログ */
export const UpdateModal: React.FC<UpdateModalProps> = ({ state, onInstall, onClose }) => {
  const busy = state.kind === "downloading";

  let title: string;
  let detail: string | null = null;
  switch (state.kind) {
    case "checking":
      title = "確認中...";
      break;
    case "latest":
      title = "最新です";
      detail = state.currentVersion ? `v${state.currentVersion}` : null;
      break;
    case "available":
      title = "新しいバージョンがあります";
      detail = state.currentVersion
        ? `v${state.currentVersion} → v${state.version}`
        : `v${state.version}`;
      break;
    case "downloading":
      title = "更新中...";
      detail = state.percent != null ? `${state.percent}%` : null;
      break;
    case "error":
      title = "確認できませんでした";
      detail = state.message;
      break;
  }

  return (
    <div className="modal-backdrop" onClick={busy ? undefined : onClose}>
      <div className="modal-card update-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>アップデート</h3>
          {!busy && (
            <button className="icon-mini-btn" onClick={onClose}>
              <X size={16} />
            </button>
          )}
        </div>
        <div className="update-modal-body">
          <div className="update-modal-title">{title}</div>
          {detail && <div className="update-modal-detail">{detail}</div>}
        </div>
        <div className="modal-footer">
          {state.kind === "available" ? (
            <>
              <button className="btn-secondary" onClick={onClose}>
                あとで
              </button>
              <button className="btn-primary" autoFocus onClick={onInstall}>
                更新して再起動
              </button>
            </>
          ) : (
            !busy && (
              <button className="btn-primary" autoFocus onClick={onClose}>
                OK
              </button>
            )
          )}
        </div>
      </div>
    </div>
  );
};
