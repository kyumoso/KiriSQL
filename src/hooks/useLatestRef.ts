import { useRef } from "react";

/**
 * 毎回のレンダリングで最新の値を入れておく ref。
 *
 * イベントリスナーを一度だけ登録（useEffect の依存配列が []）しつつ、
 * リスナーの中からは常に最新の state やハンドラを参照したいときに使う。
 */
export function useLatestRef<T>(value: T) {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}
