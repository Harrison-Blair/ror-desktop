import { useRef } from "react";

// Activity detaches an editor's imperative handle while its page is hidden.
// The editor hands its save here as it hides, so the page's flush still
// reaches an edit that is unsaved or still being written.
export type HiddenSave = {
  // True while the page is shown. Set as the page renders, so it is already
  // false when the editor's effects stop for a hide.
  shown: { current: boolean };
  save: { current: (() => Promise<boolean>) | null };
};

// One stable object per page.
export function useHiddenSave(active: boolean): HiddenSave {
  const gate = useRef<HiddenSave>({
    shown: { current: active },
    save: { current: null },
  }).current;
  gate.shown.current = active;
  return gate;
}
