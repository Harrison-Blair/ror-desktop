import { useRef } from "react";

// Activity detaches an editor's imperative handle while its page is hidden.
// The editor hands its save here as it hides, so the page's flush still
// reaches an edit that is unsaved or still being written.
export type HiddenSave = {
  // True while the page is shown. Set as the page renders, so it is already
  // false when the editor's effects stop for a hide.
  shown: { current: boolean };
  // Goes up at each hide and show, as the page renders. Tickets compare it.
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
  visits: { current: 0 },
  save: { current: null },
});

export const takeTicket = (gate: HiddenSave) => gate.visits.current as Ticket;

// For a tab switch: a ticket for the page it shows, taken before the switch
// renders. It is valid from that render on.
export const ticketAfterShow = (gate: HiddenSave) =>
  (gate.visits.current + (gate.shown.current ? 0 : 1)) as Ticket;

export const isFresh = (gate: HiddenSave, ticket: Ticket) =>
  gate.visits.current === ticket;

// One stable object per page.
export function useHiddenSave(active: boolean): HiddenSave {
  const gate = useRef<HiddenSave | null>(null);
  gate.current ??= newHiddenSave(active);
  if (gate.current.shown.current !== active) gate.current.visits.current++;
  gate.current.shown.current = active;
  return gate.current;
}
