import { useCallback, useState } from "react";

/** App から開くモーダルダイアログの名前 */
export type ModalName =
  | "connections"
  | "tableSearch"
  | "csv"
  | "tableImport"
  | "batchRun"
  | "dump"
  | "compare"
  | "dataDiff"
  | "migration"
  | "dummy"
  | "history"
  | "processes"
  | "privileges"
  | "snippets"
  | "settings";

/**
 * モーダルの開閉状態をまとめて管理する。
 * モーダルごとに useState<boolean> を並べる代わりに、名前→開閉 の1つの state にしている。
 */
export function useModals() {
  const [openModals, setOpenModals] = useState<Partial<Record<ModalName, boolean>>>({});

  const isOpen = (name: ModalName) => !!openModals[name];
  const openModal = useCallback(
    (name: ModalName) => setOpenModals((prev) => ({ ...prev, [name]: true })),
    []
  );
  const closeModal = useCallback(
    (name: ModalName) => setOpenModals((prev) => ({ ...prev, [name]: false })),
    []
  );

  return { isOpen, openModal, closeModal };
}
