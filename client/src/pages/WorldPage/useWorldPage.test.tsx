import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { markShown, takeTicket } from "@/lib/hiddenSave";
import { useWorldPage } from "@/pages/WorldPage/useWorldPage";

// Renders the World page state as the app shell does, and hides and shows
// it the same way: the view change first, then the render.
function renderWorld() {
  const hook = renderHook(
    ({ active }) => useWorldPage({ active, confirmDiscard: async () => true }),
    { initialProps: { active: true } },
  );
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

describe("World moves with an old ticket", () => {
  it("openPerson opens no sheet, and a new ticket opens it", () => {
    const { page, hideAndShow } = renderWorld();
    const old = takeTicket(page().gate);
    hideAndShow();

    act(() => page().openPerson("otto", old));
    expect(page().view.peopleView).toEqual({ screen: "list" });

    act(() => page().openPerson("otto", takeTicket(page().gate)));
    expect(page().view.peopleView).toEqual({ screen: "sheet", id: "otto" });
  });

  it("selectSection keeps the section, and a new ticket changes it", async () => {
    const { page, hideAndShow } = renderWorld();
    const old = takeTicket(page().gate);
    hideAndShow();

    await act(() => page().view.selectSection("settings", old));
    expect(page().view.section).toBe("people");

    await act(() =>
      page().view.selectSection("settings", takeTicket(page().gate)),
    );
    expect(page().view.section).toBe("settings");
  });
});
