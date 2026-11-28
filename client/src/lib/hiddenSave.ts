import { useRef } from "react";

// Activity detaches an editor's imperative handle while its page is hidden.
// The editor hands its save here as it hides, so the page's flush still
// reaches an edit that is unsaved or still being written.
export type HiddenSave = {
  // True while the page is shown. Set as the page renders, so it is already
  // false when the editor's effects stop for a hide.
  shown: { current: boolean };
  // Goes up at each hide and show. A handler that awaits compares it before
  // and after, and drops a move to another note or screen if the page hid
  // meanwhile.
  visits: { current: number };
  save: { current: (() => Promise<boolean>) | null };
};

// One stable object per page.
export function useHiddenSave(active: boolean): HiddenSave {
  const gate = useRef<HiddenSave>({
    shown: { current: active },
    visits: { current: 0 },
    save: { current: null },
  }).current;
  if (gate.shown.current !== active) gate.visits.current++;
  gate.shown.current = active;
  return gate;
}
