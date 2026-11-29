import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "@/App";
import linkStyles from "@/components/MarkdownEditor/MarkdownEditor.module.css";
import type { ChatEvent, Send } from "@/lib/chat/chatApi";
import * as chatApi from "@/lib/chat/chatApi";
import type { ToolCall } from "@/lib/chat/gate";
import * as notesApi from "@/lib/notesApi";
import * as peopleApi from "@/lib/peopleApi";
import * as webApi from "@/lib/webApi";
import { character, resetPeople, store } from "@/test/fakePeople";
import { night, resetSession, session } from "@/test/fakeSession";

// The real tools run against a fake disk of note texts by path, and of
// folders.
let disk: Map<string, string>;
let dirs: Set<string>;
vi.mock("@/lib/notesApi", () => {
  const parentOf = (path: string) =>
    path.slice(0, Math.max(0, path.lastIndexOf("/")));
  const join = (parent: string, name: string) =>
    parent === "" ? name : `${parent}/${name}`;
  const under = (path: string, from: string) =>
    path === from || path.startsWith(`${from}/`);
  const entries = (parent: string): unknown[] => [
    ...[...dirs]
      .filter((dir) => parentOf(dir) === parent)
      .map((path) => ({
        kind: "folder",
        name: path.slice(path.lastIndexOf("/") + 1),
        path,
        children: entries(path),
      })),
    ...[...disk.keys()]
      .filter((file) => parentOf(file) === parent)
      .map((path) => ({
        kind: "file",
        name: path.slice(path.lastIndexOf("/") + 1),
        path,
      })),
  ];
  // Moves a file or folder, and all below it.
  const relocate = (from: string, to: string) => {
    for (const [path, text] of [...disk]) {
      if (!under(path, from)) continue;
      disk.delete(path);
      disk.set(to + path.slice(from.length), text);
    }
    for (const dir of [...dirs]) {
      if (!under(dir, from)) continue;
      dirs.delete(dir);
      dirs.add(to + dir.slice(from.length));
    }
    return to;
  };
  return {
    getNotesFolder: async () => ({ path: "/notes", missing: null }),
    listNotes: vi.fn(async () => entries("")),
    onNotesChanged: async () => () => {},
    readNote: vi.fn(async (path: string) => {
      const text = disk.get(path);
      if (text === undefined) throw { message: `“${path}” no longer exists.` };
      return text;
    }),
    writeNote: vi.fn(async (path: string, text: string) => {
      disk.set(path, text);
    }),
    createEntry: vi.fn(async (parent: string, kind: string, name: string) => {
      const path = join(parent, name);
      if (kind === "folder") dirs.add(path);
      else disk.set(path, "");
      return path;
    }),
    renameEntry: vi.fn(async (path: string, newName: string) =>
      relocate(path, join(parentOf(path), newName)),
    ),
    moveEntry: vi.fn(async (path: string, newParent: string) =>
      relocate(path, join(newParent, path.slice(path.lastIndexOf("/") + 1))),
    ),
    deleteEntry: vi.fn(async (path: string) => {
      for (const file of [...disk.keys()])
        if (under(file, path)) disk.delete(file);
      for (const dir of [...dirs]) if (under(dir, path)) dirs.delete(dir);
    }),
  };
});

vi.mock("@/lib/peopleApi", async () =>
  (await import("@/test/fakePeople")).mockModule(),
);

vi.mock("@/lib/sessionApi", async () =>
  (await import("@/test/fakeSession")).mockModule(),
);

vi.mock("@/lib/webApi", () => ({ webSearch: vi.fn(), webFetch: vi.fn() }));

// Rust is not there in tests: each turn waits until the test ends it.
let turn: { send: Send; end: () => void } | null = null;
vi.mock("@/lib/chat/chatApi", () => ({
  getChatSettings: vi.fn(async () => ({
    model: "glm-5.3",
    backend: "opencode-go",
    effort: null,
    permissionMode: "auto",
  })),
  latestChat: vi.fn(async () => null),
  savePermissionMode: vi.fn(async () => {}),
  sendMessage: vi.fn(
    (send: Send) =>
      new Promise((resolve) => {
        turn = { send, end: () => resolve({ chatId: "chat-1", end: "done" }) };
      }),
  ),
  sendToolResult: vi.fn(async () => {}),
  stopTurn: vi.fn(async () => {}),
}));

const chat = vi.mocked(chatApi);
const notes = vi.mocked(notesApi);
const web = vi.mocked(webApi);

beforeEach(() => {
  // Back to the mocks' first implementations, so no test leaks into the next.
  vi.resetAllMocks();
  turn = null;
  disk = new Map([["Ogres.md", "Ogres eat goats."]]);
  dirs = new Set();
  resetPeople();
  resetSession();
  store.characters = [character("Otto Brandt", { birthDate: "1904-01-21" })];
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function startTurn(before?: (user: UserEvent) => Promise<void>) {
  const user = userEvent.setup();
  render(<App />);
  await before?.(user);
  await user.click(screen.getByRole("button", { name: "Chat" }));
  await screen.findByRole("button", { name: "Model: glm-5.3" });
  await user.type(
    screen.getByRole("textbox", { name: "Message" }),
    "Go{Enter}",
  );
  return user;
}

let calls = 0;
// Runs a tool call from the model and waits for its result.
async function runTool(name: string, args: Record<string, unknown>) {
  const call: ToolCall = {
    id: `call_${++calls}`,
    name,
    arguments: JSON.stringify(args),
  };
  const token = `token-${calls}`;
  const event: ChatEvent = { type: "toolCall", call, token };
  act(() => turn?.send.onEvent(event));
  await vi.waitFor(() =>
    expect(chat.sendToolResult).toHaveBeenCalledWith(token, expect.anything()),
  );
  const result = chat.sendToolResult.mock.calls.find(([t]) => t === token);
  return result?.[1];
}

// Types at the end of the open note, as a person would.
const typeInNote = (name: string, text: string) =>
  act(() => {
    const view = EditorView.findFromDOM(screen.getByRole("textbox", { name }));
    if (!view) throw new Error(`No editor for ${name}`);
    view.dispatch({ changes: { from: view.state.doc.length, insert: text } });
  });

describe("chat tools in the app", () => {
  it("an edit to the open note saves the user's typing first", async () => {
    await startTurn();
    expect(await runTool("notes_open", { path: "Ogres.md" })).toEqual({
      content: 'Opened "Ogres.md".',
      isError: false,
    });
    await screen.findByRole("textbox", { name: "Ogres.md" });

    // The editor saves 500 ms after typing stops: the tool comes sooner.
    typeInNote("Ogres.md", " And sheep.");
    const output = await runTool("notes_edit", {
      path: "Ogres.md",
      old_text: "goats",
      new_text: "cabbages",
    });

    expect(output).toEqual({ content: 'Edited "Ogres.md".', isError: false });
    expect(notes.writeNote.mock.calls).toEqual([
      ["Ogres.md", "Ogres eat goats. And sheep."],
      ["Ogres.md", "Ogres eat cabbages. And sheep."],
    ]);
    expect(disk.get("Ogres.md")).toBe("Ogres eat cabbages. And sheep.");
  });

  it("an edit to the open note fails when the typing can't be saved", async () => {
    await startTurn();
    await runTool("notes_open", { path: "Ogres.md" });
    await screen.findByRole("textbox", { name: "Ogres.md" });
    notes.writeNote.mockRejectedValue({ message: "Disk full." });

    typeInNote("Ogres.md", " And sheep.");
    const output = await runTool("notes_edit", {
      path: "Ogres.md",
      old_text: "goats",
      new_text: "cabbages",
    });

    expect(output?.isError).toBe(true);
    expect(output?.content).toContain(
      `The user's unsaved edit to "Ogres.md" couldn't be saved, so the note wasn't edited.`,
    );
    // Only the editor tried to save. The note is as it was.
    expect(notes.writeNote.mock.calls).toEqual([
      ["Ogres.md", "Ogres eat goats. And sheep."],
    ]);
    expect(disk.get("Ogres.md")).toBe("Ogres eat goats.");
  });

  it("a hidden note whose edit can't be saved stops notes_open, and keeps the edit", async () => {
    disk.set("Other.md", "Other");
    const user = await startTurn();
    await runTool("notes_open", { path: "Ogres.md" });
    await screen.findByRole("textbox", { name: "Ogres.md" });
    notes.writeNote.mockRejectedValue({ message: "Disk full." });
    typeInNote("Ogres.md", " And sheep.");
    await user.click(screen.getByRole("button", { name: "World" }));

    const output = await runTool("notes_open", { path: "Other.md" });

    expect(output?.isError).toBe(true);
    expect(output?.content).toContain(
      `The user's unsaved edit to "Ogres.md" couldn't be saved`,
    );
    await user.click(screen.getByRole("button", { name: "Notes" }));
    const box = await screen.findByRole("textbox", { name: "Ogres.md" });
    expect(EditorView.findFromDOM(box)?.state.doc.toString()).toBe(
      "Ogres eat goats. And sheep.",
    );
  });

  it("a hidden note's running save ends before a chat edit of that note", async () => {
    const user = await startTurn();
    await runTool("notes_open", { path: "Ogres.md" });
    await screen.findByRole("textbox", { name: "Ogres.md" });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    notes.writeNote.mockImplementationOnce(async (path, text) => {
      await held;
      disk.set(path, text);
    });
    typeInNote("Ogres.md", " And sheep.");
    await user.click(screen.getByRole("button", { name: "World" }));
    const results = chat.sendToolResult.mock.calls.length;

    const output = runTool("notes_edit", {
      path: "Ogres.md",
      old_text: "goats",
      new_text: "cabbages",
    });
    // The tool waits for the editor's write.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(chat.sendToolResult).toHaveBeenCalledTimes(results);
    await act(async () => release());

    expect(await output).toEqual({
      content: 'Edited "Ogres.md".',
      isError: false,
    });
    expect(disk.get("Ogres.md")).toBe("Ogres eat cabbages. And sheep.");
  });

  it("a person made by chat during the first people read shows in World", async () => {
    let release = () => {};
    const before = structuredClone({
      characters: store.characters,
      meId: store.meId,
    });
    vi.mocked(peopleApi.listPeople).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(before as never);
        }),
    );
    const user = await startTurn();
    expect((await runTool("people_create", { name: "Ada Lee" }))?.isError).toBe(
      false,
    );
    await user.click(screen.getByRole("button", { name: "World" }));
    await act(async () => release());

    expect(
      await within(screen.getByRole("main")).findByRole("button", {
        name: /^Ada Lee/,
      }),
    ).toBeVisible();
    expect(
      within(screen.getByRole("main")).getByRole("button", {
        name: /^Otto Brandt/,
      }),
    ).toBeVisible();
  });

  it("renaming the open note keeps it open under its new name", async () => {
    await startTurn();
    await runTool("notes_open", { path: "Ogres.md" });
    await screen.findByRole("textbox", { name: "Ogres.md" });

    await runTool("notes_rename", { path: "Ogres.md", new_name: "Trolls.md" });
    expect(
      await screen.findByRole("textbox", { name: "Trolls.md" }),
    ).toBeInTheDocument();
  });

  it("dice_roll adds the roll to the Dice history", async () => {
    vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation(
      (values) => {
        (values as Uint32Array).fill(0);
        return values;
      },
    );
    const user = await startTurn();

    expect(await runTool("dice_roll", { notation: "2d6 + 3" })).toEqual({
      content: "2d6 + 3: 2d6 (1, 1) + 3 = 5",
      isError: false,
    });

    await user.click(screen.getByRole("button", { name: "Dice" }));
    const history = screen.getByRole("region", { name: "Last 10 rolls" });
    const rows = within(history).getAllByRole("listitem");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("2d6 (1, 1) + 3 = 5");
  });

  it("web_search without a Tavily key fails and raises one toast per turn", async () => {
    web.webSearch.mockRejectedValue({
      code: "missingKey",
      message: "No Tavily key is saved. The user must add a Tavily key.",
    });
    const user = await startTurn();
    const missing = {
      content: "No Tavily key is saved. The user must add a Tavily key.",
      isError: true,
    };
    const toast = () =>
      screen.queryByText(
        "Add a Tavily key in Settings to let the chat search the web.",
      );

    expect(await runTool("web_search", { query: "ogres" })).toEqual(missing);
    expect(toast()).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Dismiss notification" }),
    );

    // A second search in the same turn raises no toast.
    expect(await runTool("web_search", { query: "trolls" })).toEqual(missing);
    expect(toast()).not.toBeInTheDocument();

    // The next turn raises it again.
    act(() => turn?.end());
    await user.type(
      screen.getByRole("textbox", { name: "Message" }),
      "Again{Enter}",
    );
    await runTool("web_search", { query: "giants" });
    expect(toast()).toBeInTheDocument();
  });

  it("web_search lists title, URL and snippet", async () => {
    web.webSearch.mockResolvedValue([
      { title: "Ogre", url: "https://x.y/ogre", snippet: "Big." },
      { title: "Troll", url: "https://x.y/troll", snippet: "Green." },
    ]);
    await startTurn();
    expect((await runTool("web_search", { query: "ogres" }))?.content).toBe(
      "1. Ogre\n   https://x.y/ogre\n   Big.\n\n2. Troll\n   https://x.y/troll\n   Green.",
    );
  });
});

describe("people tools in the app", () => {
  const main = () => within(screen.getByRole("main"));
  const openWorld = async (user: UserEvent) => {
    await user.click(screen.getByRole("button", { name: "World" }));
    await user.click(
      within(
        screen.getByRole("region", { name: "World rail panel" }),
      ).getByRole("button", { name: "People of interest" }),
    );
    await main().findByRole("heading", { name: "People of interest" });
  };

  // Spec acceptance check 22.
  it("lists the people, then adds one after approval, and the list shows them", async () => {
    chat.getChatSettings.mockResolvedValueOnce({
      model: "glm-5.3",
      backend: "opencode-go",
      effort: null,
      permissionMode: "manual",
    });
    await startTurn(openWorld);

    expect(await runTool("people_list", {})).toEqual({
      content:
        "id: otto-brandt | Otto Brandt | January 21, 1904 | places unknown | age 58",
      isError: false,
    });

    const added = runTool("people_create", {
      name: "Ada Lee",
      birth_date: "3 May 1920",
    });
    const approve = await screen.findByRole("button", { name: "Approve" });
    expect(store.characters).toHaveLength(1);
    expect(
      main().queryByRole("button", { name: /^Ada Lee/ }),
    ).not.toBeInTheDocument();

    await userEvent.click(approve);
    expect(await added).toEqual({
      content: "Created Ada Lee (person-1).",
      isError: false,
    });
    expect(
      await main().findByRole("button", { name: /^Ada Lee/ }),
    ).toBeInTheDocument();
  });

  it("people_open opens the sheet from the Notes tab", async () => {
    await startTurn();

    expect(await runTool("people_open", { id: "otto-brandt" })).toEqual({
      content: "Opened Otto Brandt (otto-brandt).",
      isError: false,
    });
    expect(
      await main().findByRole("heading", { name: /^Otto Brandt/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "World", pressed: true }),
    ).toBeInTheDocument();
  });

  it("people_open asks before it leaves a person form with changes", async () => {
    const user = await startTurn(async (user) => {
      await openWorld(user);
      await user.click(
        main().getAllByRole("button", { name: "Add person" })[0],
      );
      await user.type(main().getByLabelText("Name"), "Ada");
    });
    const discard = async () =>
      within(
        await screen.findByRole("alertdialog", { name: "Discard changes?" }),
      );

    const kept = runTool("people_open", { id: "otto-brandt" });
    await user.click((await discard()).getByRole("button", { name: "Cancel" }));
    expect(await kept).toEqual({
      content:
        "Otto Brandt's sheet wasn't opened: the user kept unsaved changes in a person form, or the open note couldn't be saved. Tell the user.",
      isError: true,
    });
    expect(main().getByLabelText("Name")).toHaveValue("Ada");

    const opened = runTool("people_open", { id: "otto-brandt" });
    await user.click(
      (await discard()).getByRole("button", { name: "Discard" }),
    );
    expect((await opened)?.isError).toBe(false);
    expect(
      await main().findByRole("heading", { name: /^Otto Brandt/ }),
    ).toBeInTheDocument();
  });
});

// Each chat tool that changes notes or the open note runs while the page is
// hidden. Showing the page again must show the result: Activity keeps the
// page's state from before the hide, and its effects run again over it.
describe("chat tools while Notes is hidden", () => {
  const text = (name: string) =>
    EditorView.findFromDOM(
      screen.getByRole("textbox", { name }),
    )?.state.doc.toString();
  const tree = () =>
    within(screen.getByRole("tree", { name: "Notes" }))
      .getAllByRole("treeitem")
      .map(
        (item) =>
          `${item.getAttribute("aria-level")} ${item.getAttribute("aria-label")}${item.getAttribute("aria-selected") === "true" ? " (selected)" : ""}`,
      );
  // Opens Ogres.md, optionally types in it, then shows World.
  const hideNotes = async (typed?: string) => {
    const user = await startTurn();
    await runTool("notes_open", { path: "Ogres.md" });
    await screen.findByRole("textbox", { name: "Ogres.md" });
    if (typed !== undefined) typeInNote("Ogres.md", typed);
    await user.click(screen.getByRole("button", { name: "World" }));
    expect(screen.queryByRole("tree", { name: "Notes" })).toBeNull();
    return user;
  };
  const showNotes = (user: UserEvent) =>
    user.click(screen.getByRole("button", { name: "Notes" }));
  const ok = (content: string) => ({ content, isError: false });

  it("notes_open opens the other note", async () => {
    disk.set("Other.md", "Other");
    const user = await hideNotes();
    expect(await runTool("notes_open", { path: "Other.md" })).toEqual(
      ok('Opened "Other.md".'),
    );
    await showNotes(user);
    await screen.findByRole("textbox", { name: "Other.md" });
    expect(text("Other.md")).toBe("Other");
    expect(screen.queryByRole("textbox", { name: "Ogres.md" })).toBeNull();
    await vi.waitFor(() =>
      expect(tree()).toEqual(["1 Ogres.md", "1 Other.md (selected)"]),
    );
  });

  it("notes_create adds the note and its folder, and keeps the open note", async () => {
    const user = await hideNotes(" And sheep.");
    expect(
      await runTool("notes_create", { path: "Lore/Hill.md", text: "Dark." }),
    ).toEqual(ok('Created "Lore/Hill.md".'));
    await showNotes(user);
    await vi.waitFor(() =>
      expect(tree()).toEqual(["1 Lore", "1 Ogres.md (selected)"]),
    );
    expect(text("Ogres.md")).toBe("Ogres eat goats. And sheep.");
    expect(disk.get("Ogres.md")).toBe("Ogres eat goats. And sheep.");
    expect(disk.get("Lore/Hill.md")).toBe("Dark.");
  });

  it("notes_rename keeps the note open under its new name, with the edit", async () => {
    const user = await hideNotes(" And sheep.");
    expect(
      await runTool("notes_rename", {
        path: "Ogres.md",
        new_name: "Trolls.md",
      }),
    ).toEqual(ok('Renamed "Ogres.md" to "Trolls.md".'));
    await showNotes(user);
    expect(
      await screen.findByRole("textbox", { name: "Trolls.md" }),
    ).toBeVisible();
    expect(text("Trolls.md")).toBe("Ogres eat goats. And sheep.");
    await vi.waitFor(() => expect(tree()).toEqual(["1 Trolls.md (selected)"]));
    expect([...disk]).toEqual([["Trolls.md", "Ogres eat goats. And sheep."]]);
  });

  it("notes_move keeps the note open in its new folder, with the edit", async () => {
    dirs.add("Lore");
    const user = await hideNotes(" And sheep.");
    expect(
      await runTool("notes_move", { path: "Ogres.md", new_parent: "Lore" }),
    ).toEqual(ok('Moved "Ogres.md" to "Lore/Ogres.md".'));
    await showNotes(user);
    expect(
      await screen.findByRole("textbox", { name: "Ogres.md" }),
    ).toBeVisible();
    expect(text("Ogres.md")).toBe("Ogres eat goats. And sheep.");
    await vi.waitFor(() => expect(tree()).toEqual(["1 Lore"]));
    await user.click(
      within(screen.getByRole("treeitem", { name: "Lore" })).getByText("Lore"),
    );
    await vi.waitFor(() =>
      expect(tree()).toEqual(["1 Lore (selected)", "2 Ogres.md"]),
    );
    expect([...disk]).toEqual([
      ["Lore/Ogres.md", "Ogres eat goats. And sheep."],
    ]);
  });

  it("notes_delete closes the note and takes it out of the tree", async () => {
    disk.set("Other.md", "Other");
    const user = await hideNotes();
    expect(await runTool("notes_delete", { path: "Ogres.md" })).toEqual(
      ok('Moved "Ogres.md" to the trash.'),
    );
    await showNotes(user);
    expect(await screen.findByText("No note open")).toBeVisible();
    await vi.waitFor(() => expect(tree()).toEqual(["1 Other.md"]));
  });

  it("notes_edit shows its change together with the user's edit", async () => {
    const user = await hideNotes(" And sheep.");
    expect(
      await runTool("notes_edit", {
        path: "Ogres.md",
        old_text: "goats",
        new_text: "cabbages",
      }),
    ).toEqual(ok('Edited "Ogres.md".'));
    await showNotes(user);
    await vi.waitFor(() =>
      expect(text("Ogres.md")).toBe("Ogres eat cabbages. And sheep."),
    );
    expect(tree()).toEqual(["1 Ogres.md (selected)"]);
  });

  it("notes_write shows the new text", async () => {
    const user = await hideNotes(" And sheep.");
    expect(await runTool("notes_read", { path: "Ogres.md" })).toEqual(
      ok("Ogres eat goats. And sheep."),
    );
    expect(
      await runTool("notes_write", { path: "Ogres.md", text: "Trolls only." }),
    ).toEqual(ok('Replaced the text of "Ogres.md".'));
    await showNotes(user);
    await vi.waitFor(() => expect(text("Ogres.md")).toBe("Trolls only."));
    expect(tree()).toEqual(["1 Ogres.md (selected)"]);
  });
});

describe("a file list read before Notes hides", () => {
  // Shows Notes once more and hides it while that list read is held.
  it.each([
    ["notes_rename", { path: "Ogres.md", new_name: "Trolls.md" }, "Trolls.md"],
    ["notes_move", { path: "Ogres.md", new_parent: "Lore" }, "Lore/Ogres.md"],
  ] as const)(
    "can't close a note that %s changed while hidden",
    async (tool, args, to) => {
      dirs.add("Lore");
      const user = await startTurn();
      await runTool("notes_open", { path: "Ogres.md" });
      await screen.findByRole("textbox", { name: "Ogres.md" });
      await user.click(screen.getByRole("button", { name: "World" }));
      let releaseOld = () => {};
      const before = await notes.listNotes();
      notes.listNotes.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseOld = () => resolve(before);
          }),
      );
      await user.click(screen.getByRole("button", { name: "Notes" }));
      await user.click(screen.getByRole("button", { name: "World" }));

      expect((await runTool(tool, args))?.isError).toBe(false);
      await act(async () => releaseOld());
      let releaseNew = () => {};
      const held = new Promise<void>((resolve) => {
        releaseNew = resolve;
      });
      notes.listNotes.mockImplementationOnce(async () => {
        await held;
        return (await notes.listNotes()) as never;
      });
      await user.click(screen.getByRole("button", { name: "Notes" }));
      await act(async () => releaseNew());

      const box = await screen.findByRole("textbox", {
        name: to.slice(to.lastIndexOf("/") + 1),
      });
      expect(box).toBeVisible();
      expect(EditorView.findFromDOM(box)?.state.doc.toString()).toBe(
        "Ogres eat goats.",
      );
      expect(disk.get(to)).toBe("Ogres eat goats.");
    },
  );
});

// A click that awaits a save or a lookup, then moves to another note or
// screen. If Notes hid meanwhile, the move is dropped: the note that was
// left is still open on return.
describe("a Notes click that ends while Notes is hidden", () => {
  const text = (name: string) =>
    EditorView.findFromDOM(
      screen.getByRole("textbox", { name }),
    )?.state.doc.toString();
  const holdWrite = () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    notes.writeNote.mockImplementationOnce(async (path, body) => {
      await held;
      disk.set(path, body);
    });
    return () => act(async () => release());
  };

  it("a note link does not open, and a failed edit stays", async () => {
    disk.set("Ogres.md", "[Other](Other.md)\n\nOriginal.");
    disk.set("Other.md", "Other");
    const user = await startTurn();
    await runTool("notes_open", { path: "Ogres.md" });
    await screen.findByRole("textbox", { name: "Ogres.md" });
    typeInNote("Ogres.md", " Typed.");
    notes.writeNote.mockRejectedValue({ message: "Disk full." });
    let release = () => {};
    const list = await notes.listNotes();
    notes.listNotes.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(list);
        }),
    );
    const link = [
      ...screen
        .getByRole("textbox", { name: "Ogres.md" })
        .querySelectorAll(`.${linkStyles.link}`),
    ].find((el) => el.textContent === "Other");
    if (!link) throw new Error("No link");
    fireEvent.mouseDown(link, { button: 0, ctrlKey: true });
    await user.click(screen.getByRole("button", { name: "World" }));
    await act(async () => release());
    await user.click(screen.getByRole("button", { name: "Notes" }));

    expect(
      await screen.findByRole("textbox", { name: "Ogres.md" }),
    ).toBeVisible();
    expect(text("Ogres.md")).toBe("[Other](Other.md)\n\nOriginal. Typed.");
    expect(screen.queryByRole("textbox", { name: "Other.md" })).toBeNull();
  });

  it("a note link whose lookup ends after Notes hid and showed again neither saves nor opens", async () => {
    disk.set("Ogres.md", "[Other](Other.md)\n\nOriginal.");
    disk.set("Other.md", "Other");
    const user = await startTurn();
    await runTool("notes_open", { path: "Ogres.md" });
    await screen.findByRole("textbox", { name: "Ogres.md" });
    typeInNote("Ogres.md", " Typed.");
    notes.writeNote.mockRejectedValue({ message: "Disk full." });
    let release = () => {};
    const list = await notes.listNotes();
    notes.listNotes.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(list);
        }),
    );
    const link = [
      ...screen
        .getByRole("textbox", { name: "Ogres.md" })
        .querySelectorAll(`.${linkStyles.link}`),
    ].find((el) => el.textContent === "Other");
    if (!link) throw new Error("No link");
    fireEvent.mouseDown(link, { button: 0, ctrlKey: true });
    await user.click(screen.getByRole("button", { name: "World" }));
    await user.click(screen.getByRole("button", { name: "Notes" }));
    await act(async () => release());

    expect(screen.queryByText(/so the link wasn't opened/)).toBeNull();
    expect(screen.getByRole("textbox", { name: "Ogres.md" })).toBeVisible();
    expect(text("Ogres.md")).toBe("[Other](Other.md)\n\nOriginal. Typed.");
    expect(screen.queryByRole("textbox", { name: "Other.md" })).toBeNull();
  });

  it("a note link waiting for the note's save does not open", async () => {
    disk.set("Ogres.md", "[Other](Other.md)\n\nOriginal.");
    disk.set("Other.md", "Other");
    const user = await startTurn();
    await runTool("notes_open", { path: "Ogres.md" });
    await screen.findByRole("textbox", { name: "Ogres.md" });
    const release = holdWrite();
    typeInNote("Ogres.md", " Typed.");
    const link = [
      ...screen
        .getByRole("textbox", { name: "Ogres.md" })
        .querySelectorAll(`.${linkStyles.link}`),
    ].find((el) => el.textContent === "Other");
    if (!link) throw new Error("No link");
    fireEvent.mouseDown(link, { button: 0, ctrlKey: true });
    await vi.waitFor(() => expect(notes.writeNote).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "World" }));
    await release();
    await user.click(screen.getByRole("button", { name: "Notes" }));

    expect(
      await screen.findByRole("textbox", { name: "Ogres.md" }),
    ).toBeVisible();
    expect(disk.get("Ogres.md")).toBe("[Other](Other.md)\n\nOriginal. Typed.");
    expect(screen.queryByRole("textbox", { name: "Other.md" })).toBeNull();
  });

  it("a note made in the tree does not open", async () => {
    const user = await startTurn();
    await runTool("notes_open", { path: "Ogres.md" });
    await screen.findByRole("textbox", { name: "Ogres.md" });
    let release = () => {};
    notes.createEntry.mockImplementationOnce(
      (_parent, _kind, name) =>
        new Promise((resolve) => {
          release = () => {
            disk.set(name, "");
            resolve(name);
          };
        }),
    );
    await user.click(screen.getByRole("button", { name: "New note" }));
    await user.keyboard("Trolls{Enter}");
    expect(notes.createEntry).toHaveBeenCalledWith("", "file", "Trolls.md");
    await user.click(screen.getByRole("button", { name: "World" }));
    await act(async () => release());
    await user.click(screen.getByRole("button", { name: "Notes" }));

    expect(
      await screen.findByRole("textbox", { name: "Ogres.md" }),
    ).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Trolls.md" })).toBeNull();
    expect(
      await screen.findByRole("treeitem", { name: "Trolls.md" }),
    ).toBeVisible();
  });

  it("the character button does not open the sheet", async () => {
    store.meId = store.characters[0].id;
    const user = await startTurn();
    await runTool("notes_open", { path: "Ogres.md" });
    await screen.findByRole("textbox", { name: "Ogres.md" });
    const release = holdWrite();
    typeInNote("Ogres.md", " And sheep.");
    await user.click(await screen.findByTitle("Open your sheet"));
    await user.click(screen.getByRole("button", { name: "World" }));
    await release();
    await user.click(screen.getByRole("button", { name: "Notes" }));

    expect(
      await screen.findByRole("textbox", { name: "Ogres.md" }),
    ).toBeVisible();
    expect(text("Ogres.md")).toBe("Ogres eat goats. And sheep.");
    expect(disk.get("Ogres.md")).toBe("Ogres eat goats. And sheep.");
  });
});

// Each people write tool runs while World (with a sheet open) and Notes
// (with the character button) are hidden. Showing them again shows the
// change.
describe("people tools while World and Notes are hidden", () => {
  const printer = {
    id: "job-1",
    job: "Printer",
    employer: "Asahi",
    startDate: "1950",
    endDate: null,
    description: "",
  };
  const sheet = () => within(screen.getByRole("main"));
  // Role queries leave out hidden pages.
  const meButton = () =>
    screen
      .queryAllByRole("button")
      .find((button) => button.title === "Open your sheet") ?? null;
  const jobs = () =>
    sheet()
      .queryAllByRole("listitem")
      .filter((item) => item.closest('[aria-label="Jobs, newest first"]'))
      .map((item) => item.textContent);
  // Opens a sheet in World, then shows Session.
  const hidePages = async (open = "Otto Brandt") => {
    store.characters = [
      character("Otto Brandt", {
        birthDate: "1904-01-21",
        description: "Sets type.",
        resume: [printer],
      }),
      character("Karl Weber"),
    ];
    store.meId = "otto-brandt";
    const user = await startTurn();
    expect(meButton()).toHaveTextContent("Otto BrandtPrinter, Asahi");
    await user.click(screen.getByRole("button", { name: "World" }));
    await user.click(
      await sheet().findByRole("button", { name: new RegExp(`^${open}`) }),
    );
    await sheet().findByRole("heading", { name: new RegExp(`^${open}`) });
    await user.click(screen.getByRole("button", { name: "Session" }));
    expect(meButton()).toBeNull();
    return user;
  };
  const show = (user: UserEvent, tab: "World" | "Notes") =>
    user.click(screen.getByRole("button", { name: tab }));
  const ok = async (tool: string, args: Record<string, unknown>) =>
    expect((await runTool(tool, args))?.isError).toBe(false);

  it("people_create adds the person to the World list", async () => {
    const user = await hidePages();
    await ok("people_create", { name: "Ada Lee" });
    await show(user, "World");
    await user.click(
      sheet().getByRole("button", { name: "People of interest" }),
    );
    expect(
      await sheet().findByRole("button", { name: /^Ada Lee/ }),
    ).toBeVisible();
    expect(sheet().getByRole("button", { name: /^Otto Brandt/ })).toBeVisible();
  });

  it("people_edit shows on the character button and the open sheet", async () => {
    const user = await hidePages();
    await ok("people_edit", {
      id: "otto-brandt",
      name: "Otto Brandt Jr.",
      description: "Sets type at night.",
    });
    await show(user, "Notes");
    await vi.waitFor(() =>
      expect(meButton()).toHaveTextContent("Otto Brandt Jr.Printer, Asahi"),
    );
    await show(user, "World");
    expect(
      await sheet().findByRole("heading", { name: /^Otto Brandt Jr\./ }),
    ).toBeVisible();
    expect(sheet().getByText("Sets type at night.")).toBeVisible();
  });

  it("people_delete closes the open sheet and takes the person off the list", async () => {
    const user = await hidePages("Karl Weber");
    await ok("people_delete", { id: "karl-weber" });
    await show(user, "World");
    expect(
      await sheet().findByRole("heading", { name: "People of interest" }),
    ).toBeVisible();
    expect(sheet().queryByRole("heading", { name: /^Karl Weber/ })).toBeNull();
    expect(sheet().queryByRole("button", { name: /^Karl Weber/ })).toBeNull();
    expect(sheet().getByRole("button", { name: /^Otto Brandt/ })).toBeVisible();
  });

  it("people_add_job shows on the character button and the open sheet", async () => {
    const user = await hidePages();
    await ok("people_add_job", {
      id: "otto-brandt",
      job: "Editor",
      employer: "Mainichi",
      start_date: "1955",
    });
    await show(user, "Notes");
    await vi.waitFor(() =>
      expect(meButton()).toHaveTextContent("Otto BrandtEditor · Printer"),
    );
    await show(user, "World");
    await vi.waitFor(() =>
      expect(jobs().map((job) => job?.match(/^(Editor|Printer)/)?.[0])).toEqual(
        ["Editor", "Printer"],
      ),
    );
  });

  it("people_edit_job shows on the character button and the open sheet", async () => {
    const user = await hidePages();
    await ok("people_edit_job", {
      id: "otto-brandt",
      job_id: "job-1",
      job: "Typesetter",
    });
    await show(user, "Notes");
    await vi.waitFor(() =>
      expect(meButton()).toHaveTextContent("Otto BrandtTypesetter, Asahi"),
    );
    await show(user, "World");
    await vi.waitFor(() =>
      expect(jobs()).toEqual([expect.stringMatching(/^Typesetter/)]),
    );
  });

  it("people_remove_job takes the job off the character button and the open sheet", async () => {
    const user = await hidePages();
    await ok("people_remove_job", { id: "otto-brandt", job_id: "job-1" });
    await show(user, "Notes");
    await vi.waitFor(() =>
      expect(meButton()).toHaveTextContent(/Otto Brandt$/),
    );
    await show(user, "World");
    await vi.waitFor(() => expect(sheet().queryByText(/^Printer/)).toBeNull());
  });
});

describe("chat tools while Session is hidden", () => {
  it("write_recap shows the new recap in the open recap", async () => {
    session.snapshot.nights = [night(9)];
    session.notes.set("recap-9", "Old.");
    const user = await startTurn(async (user) => {
      await user.click(screen.getByRole("button", { name: "Session" }));
      await user.click(await screen.findByRole("button", { name: "Sessions" }));
      await user.click(
        await screen.findByRole("button", { name: "Session 9 recap" }),
      );
    });
    await screen.findByRole("textbox", { name: "Session 9 recap" });
    typeInNote("Session 9 recap", " Typed.");
    await user.click(screen.getByRole("button", { name: "World" }));
    // Hiding saves the typing.
    await vi.waitFor(() =>
      expect(session.notes.get("recap-9")).toBe("Old. Typed."),
    );

    expect(
      await runTool("write_recap", { session: 9, text: "New recap." }),
    ).toEqual({ content: "Replaced the recap of session 9.", isError: false });
    await user.click(screen.getByRole("button", { name: "Session" }));
    const box = await screen.findByRole("textbox", { name: "Session 9 recap" });
    await vi.waitFor(() =>
      expect(EditorView.findFromDOM(box)?.state.doc.toString()).toBe(
        "New recap.",
      ),
    );
    expect(session.notes.get("recap-9")).toBe("New recap.");
  });
});
