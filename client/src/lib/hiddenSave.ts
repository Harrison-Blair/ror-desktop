import { useRef } from "react";

// Activity detaches an editor's imperative handle while its page is hidden.
// The editor hands its save here as it hides, so the page's flush still
// reaches an edit that is unsaved or still being written.
export type HiddenSave = {
  // True while the page is shown. Set as the page renders, so it is already
  // false when the editor's effects stop for a hide.
  shown: { current: boolean };
  // True while the app asks for the page to show. Set by markShown when the
  // app changes the view, before that change renders.
  requested: { current: boolean };
  // Goes up at each hide and show that the app asks for. Tickets compare it.
  visits: { current: number };
  save: { current: (() => Promise<boolean>) | null };
};

declare const ticketBrand: unique symbol;
// Taken before a handler awaits, and passed to the function that moves the
// page to another note or screen. The move does nothing if the page hid or
// showed since the ticket was taken.
export type Ticket = number & { readonly [ticketBrand]: true };

export const newHiddenSave = (shown: boolean): HiddenSave => ({
  shown: { current: shown },
  requested: { current: shown },
  visits: { current: 0 },
  save: { current: null },
});

// Called where the app changes the view, in the same tick, so a ticket taken
// after it belongs to the new view.
export const markShown = (gate: HiddenSave, shown: boolean) => {
  if (gate.requested.current === shown) return;
  gate.requested.current = shown;
  gate.visits.current++;
};

export const takeTicket = (gate: HiddenSave) => gate.visits.current as Ticket;

export const isFresh = (gate: HiddenSave, ticket: Ticket) =>
  gate.visits.current === ticket;

// One stable object per page.
export function useHiddenSave(active: boolean): HiddenSave {
  const gate = useRef<HiddenSave | null>(null);
  gate.current ??= newHiddenSave(active);
  gate.current.shown.current = active;
  return gate.current;
}
