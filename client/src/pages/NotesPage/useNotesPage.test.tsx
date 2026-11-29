import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/Toast/Toast";
import { markShown, takeTicket } from "@/lib/hiddenSave";
import * as notesApi from "@/lib/notesApi";
import { useNotesPage } from "@/pages/NotesPage/useNotesPage";

vi.mock("@/lib/notesApi", () => ({ getNotesFolder: vi.fn() }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(notesApi.getNotesFolder).mockResolvedValue({
    path: "/notes",
    missing: null,
  });
});

// Renders the Notes page state as the app shell does, and hides and shows
// it the same way: the view change first, then the render.
async function renderNotes() {
  const hook = renderHook(
    ({ active }) => useNotesPage({ active, confirmDiscard: async () => true }),
    {
      initialProps: { active: true },
      wrapper: ({ children }: { children: ReactNode }) => (
        <ToastProvider>{children}</ToastProvider>
      ),
    },
  );
  await act(async () => {});
  const setShown = (active: boolean) =>
    act(() => {
      markShown(hook.result.current.gate, active);
      hook.rerender({ active });
    });
  return {
    page: () => hook.result.current,
    hideAndShow: () => {
      setShown(false);
      setShown(true);
    },
  };
}

describe("Notes moves with an old ticket", () => {
  it("showNote opens nothing, and a new ticket opens the note", async () => {
    const { page, hideAndShow } = await renderNotes();
    const old = takeTicket(page().gate);
    hideAndShow();

    await act(async () => {
      expect(await page().showNote("Ogres.md", old)).toBe(false);
    });
    expect(page().openNote).toBeNull();

    await act(async () => {
      expect(await page().showNote("Ogres.md", takeTicket(page().gate))).toBe(
        true,
      );
    });
    expect(page().openNote).toBe("Ogres.md");
  });

  it("create starts no name box and keeps the character sheet, and a new ticket does", async () => {
    const { page, hideAndShow } = await renderNotes();
    const startCreate = vi.fn();
    page().view.notesMenu.current = { startCreate, chooseFolder: vi.fn() };
    act(() => page().view.setCharacterView({ screen: "sheet", id: "otto" }));
    const old = takeTicket(page().gate);
    hideAndShow();

    await act(() => page().view.create("file", old));
    expect(startCreate).not.toHaveBeenCalled();
    expect(page().view.characterView).toEqual({ screen: "sheet", id: "otto" });

    await act(() => page().view.create("file", takeTicket(page().gate)));
    expect(startCreate).toHaveBeenCalledWith("file");
    expect(page().view.characterView).toEqual({ screen: "list" });
  });
});
