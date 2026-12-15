import type { TableContextMenuState } from "../../hooks/usePopupMenus";

interface Props {
  menu: TableContextMenuState;
  isFavorite: boolean;
  onClose: () => void;
  onOpenTableEditor: () => void;
  onOpenSelect: () => void;
  onToggleFavorite: () => void;
  onOpenDummy: () => void;
  onOpenDataDiff: () => void;
  onOpenDump: () => void;
  onOpenCsv: () => void;
  onOpenTableImport: () => void;
  onOpenDesigner: () => void;
}

/** DBツリーのテーブルを右クリックしたときのメニュー */
export function TableContextMenu({ menu, isFavorite, onClose, ...actions }: Props) {
  /** 項目を押したら処理を実行してメニューを閉じる */
  const item = (fn: () => void) => () => {
    fn();
    onClose();
  };
  return (
    <div className="ctx-menu" style={{ left: menu.x, top: menu.y }} onClick={(e) => e.stopPropagation()}>
      <button onClick={item(actions.onOpenTableEditor)}>テーブルエディタで開く (データ・カラム・DDL)</button>
      <button onClick={item(actions.onOpenSelect)}>新規SQLタブで SELECT を開く</button>
      <button onClick={item(actions.onOpenDesigner)}>テーブルを設計（列の追加・変更）...</button>
      <button onClick={item(actions.onToggleFavorite)}>
        {isFavorite ? "お気に入りから解除" : "お気に入りに追加"}
      </button>
      <div className="ctx-sep" />
      <button onClick={item(actions.onOpenDummy)}>このテーブルへダミーデータ投入...</button>
      <button onClick={item(actions.onOpenDataDiff)}>テーブル間データ差分比較を開く...</button>
      <button onClick={item(actions.onOpenDump)}>このテーブルを SQLダンプ出力...</button>
      <button onClick={item(actions.onOpenTableImport)}>このテーブルへ CSV / Excel を取り込み...</button>
      <button onClick={item(actions.onOpenCsv)}>CSV / TSV ⇔ INSERT 文 変換...</button>
    </div>
  );
}
