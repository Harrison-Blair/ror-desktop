import { FilePlus, FolderOpen, FolderPlus } from "lucide-react";
import {
  type Dispatch,
  type Ref,
  type SetStateAction,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import {
  FileTree,
  type FileTreeHandle,
  type TreeEntry,
} from "@/components/FileTree/FileTree";
import { useToast } from "@/components/Toast/Toast";
import { errorMessage } from "@/lib/errorMessage";
import { type HiddenSave, type Ticket, takeTicket } from "@/lib/hiddenSave";
import {
  chooseNotesFolder,
  createEntry,
  deleteEntry,
  type Entry,
  listNotes,
  moveEntry,
  onNotesChanged,
  renameEntry,
} from "@/lib/notesApi";
import type { Character } from "@/lib/peopleApi";
import { CharacterButton } from "./CharacterButton";
import { deleteQuestion } from "./deleteQuestion";
import styles from "./NotesMenu.module.css";

export type NotesMenuHandle = FileTreeHandle & { chooseFolder: () => void };

// Shown until the first load, so the tree renders empty meanwhile.
const NO_ENTRIES: TreeEntry[] = [];

const isNameError = (e: unknown) =>
  typeof e === "object" &&
  e !== null &&
  "code" in e &&
  (e.code === "invalid_name" || e.code === "name_taken");

const toTree = (entries: Entry[]): TreeEntry[] =>
  entries.map((entry) => ({
    kind: entry.kind,
    name: entry.name,
    path: entry.path,
    children: entry.children && toTree(entry.children),
  }));

function pathsOf(entries: TreeEntry[], paths = new Set<string>()) {
  for (const entry of entries) {
    paths.add(entry.path);
    pathsOf(entry.children ?? [], paths);
  }
  return paths;
}

export function NotesMenuActions({
  folder,
  onChooseFolder,
  onCreate,
}: {
  folder: string | undefined;
  onChooseFolder: () => void;
  onCreate: (kind: TreeEntry["kind"]) => void;
}) {
  return (
    <>
      <button
        type="button"
        className={styles.iconButton}
        aria-label="Choose notes folder"
        title={
          folder === undefined
            ? "Choose notes folder"
            : `Choose notes folder (${folder})`
        }
        onClick={onChooseFolder}
      >
        <FolderOpen size={16} strokeWidth={1.75} aria-hidden />
      </button>
      <button
        type="button"
        className={styles.iconButton}
        aria-label="New note"
        title="New note"
        onClick={() => onCreate("file")}
      >
        <FilePlus size={16} strokeWidth={1.75} aria-hidden />
      </button>
      <button
        type="button"
        className={styles.iconButton}
        aria-label="New folder"
        title="New folder"
        onClick={() => onCreate("folder")}
      >
        <FolderPlus size={16} strokeWidth={1.75} aria-hidden />
      </button>
    </>
  );
}

// The folder, open folders and the selection belong to the caller, so they
// outlast the menu when the rail panel closes.
export type NotesMenuProps = {
  ref?: Ref<NotesMenuHandle>;
  setFolder: (folder: string) => void;
  expanded: Set<string>;
  setExpanded: Dispatch<SetStateAction<Set<string>>>;
  selected: string | null;
  setSelected: Dispatch<SetStateAction<string | null>>;
  // The note displayed in the main panel. This is separate from the tree's
  // selected row, so selecting a folder leaves the current note open.
  openNote: string | null;
  setOpenNote: Dispatch<SetStateAction<string | null>>;
  // Opens a file in the main panel, with the ticket its click or create
  // took. It can keep a pending person edit open.
  onOpenNote: (path: string, ticket: Ticket) => void;
  // Runs before changing the notes root. Resolving false keeps it unchanged.
  beforeChooseFolder?: () => Promise<boolean>;
  // Saves the open note before a rename, move or folder switch. Resolving
  // false means it couldn't be saved, which cancels the change.
  saveOpenNote?: () => Promise<boolean>;
  // This device's character, shown above the tree, or undefined for none.
  me?: Character;
  // The game date, for the character's occupation.
  gameDate?: string;
  photoVersion?: number;
  onOpenMe?: () => void;
  // Notes' gate, for the tickets of tree clicks and creates.
  gate: HiddenSave;
};

export function NotesMenu({
  ref,
  setFolder,
  expanded,
  setExpanded,
  selected,
  setSelected,
  openNote,
  setOpenNote,
  onOpenNote,
  beforeChooseFolder = async () => true,
  saveOpenNote = async () => true,
  me,
  gameDate,
  photoVersion = 0,
  onOpenMe = () => {},
  gate,
}: NotesMenuProps) {
  const notify = useToast();
  const [entries, setEntries] = useState<TreeEntry[]>();
  const loadId = useRef(0);
  // False while the page is hidden. A list read then can be older than a
  // chat rename, so it is dropped, and showing the page reads it again.
  const live = useRef(false);
  // The file list that the selection and open note were last checked
  // against.
  const checked = useRef<TreeEntry[]>(undefined);
  const tree = useRef<FileTreeHandle>(null);
  // Stops a second pick from starting while one is open.
  const picking = useRef(false);

  // Rejects with why `change` was cancelled when the open note can't be
  // saved.
  const saveFirst = useCallback(
    async (change: string) => {
      if (await saveOpenNote()) return;
      const name = openNote?.slice(openNote.lastIndexOf("/") + 1);
      throw new Error(`Couldn't save “${name}”, so ${change}.`);
    },
    [openNote, saveOpenNote],
  );

  const load = useCallback(async () => {
    const id = ++loadId.current;
    let list: Entry[];
    try {
      list = await listNotes();
    } catch (e) {
      notify({ kind: "error", message: errorMessage(e) });
      return;
    }
    if (id !== loadId.current || !live.current) return;
    setEntries(toTree(list));
  }, [notify]);

  useEffect(() => {
    live.current = true;
    load();
    const unlisten = onNotesChanged(load);
    return () => {
      live.current = false;
      unlisten.then((stop) => stop());
    };
  }, [load]);

  useImperativeHandle(
    ref,
    () => ({
      startCreate: (kind) => tree.current?.startCreate(kind),
      chooseFolder: async () => {
        if (picking.current) return;
        picking.current = true;
        let path: string | null;
        try {
          if (!(await beforeChooseFolder())) return;
          await saveFirst("the notes folder wasn't changed");
          path = await chooseNotesFolder();
        } catch (e) {
          notify({ kind: "error", message: errorMessage(e) });
          return;
        } finally {
          picking.current = false;
        }
        if (path === null) return;
        // Paths in the new folder are unrelated to the old ones.
        setFolder(path);
        setExpanded(new Set());
        setSelected(null);
        setOpenNote(null);
        load();
      },
    }),
    [
      beforeChooseFolder,
      load,
      notify,
      saveFirst,
      setFolder,
      setExpanded,
      setOpenNote,
      setSelected,
    ],
  );

  // Runs after the render so that the tree has already moved the selection
  // and open folders of a renamed or moved entry to its new path. Only a new
  // file list counts: on return from a hidden tab the effect runs again
  // over the list from before the hide, which a chat rename can have made
  // out of date.
  useEffect(() => {
    if (!entries || entries === checked.current) return;
    checked.current = entries;
    const paths = pathsOf(entries);
    setExpanded((prev) => new Set([...prev].filter((p) => paths.has(p))));
    setSelected((path) => (path !== null && paths.has(path) ? path : null));
    setOpenNote((path) => (path !== null && paths.has(path) ? path : null));
  }, [entries, setExpanded, setOpenNote, setSelected]);

  const remapOpenNote = (from: string, to: string | null) =>
    setOpenNote((path) =>
      path === null || (path !== from && !path.startsWith(`${from}/`))
        ? path
        : to === null
          ? null
          : to + path.slice(from.length),
    );

  // A failed change may still have changed the disk, so reload either way.
  const reloadAfter = <T,>(change: Promise<T>) =>
    change.finally(() => {
      load();
    });

  // A rejected name changes nothing, so it needs no reload.
  const reloadAfterNameEdit = <T,>(change: Promise<T>) =>
    change.then(
      (result) => {
        load();
        return result;
      },
      (e) => {
        if (!isNameError(e)) load();
        throw e;
      },
    );

  return (
    <>
      {me && (
        <CharacterButton
          me={me}
          gameDate={gameDate}
          photoVersion={photoVersion}
          onOpen={onOpenMe}
        />
      )}
      <FileTree
        ref={tree}
        label="Notes"
        labels={{ file: "file", newFile: "New note" }}
        newFileName="Untitled.md"
        entries={entries ?? NO_ENTRIES}
        expanded={expanded}
        setExpanded={setExpanded}
        selected={selected}
        setSelected={setSelected}
        onActivate={(entry) => {
          if (entry.kind === "file") onOpenNote(entry.path, takeTicket(gate));
        }}
        onCreate={(parent, kind, name) => {
          // A note made after Notes hid is not opened: the note that was
          // left stays open.
          const ticket = takeTicket(gate);
          return reloadAfterNameEdit(createEntry(parent, kind, name)).then(
            (path) => {
              if (kind === "file") onOpenNote(path, ticket);
              return path;
            },
          );
        }}
        onRename={(path, newName) =>
          reloadAfterNameEdit(
            saveFirst("it wasn't renamed")
              .then(() => renameEntry(path, newName))
              .then((next) => {
                remapOpenNote(path, next);
                return next;
              }),
          )
        }
        onMove={(path, newParent) =>
          reloadAfter(
            saveFirst("it wasn't moved")
              .then(() => moveEntry(path, newParent))
              .then((next) => {
                remapOpenNote(path, next);
                return next;
              }),
          )
        }
        onDelete={(path) =>
          reloadAfter(deleteEntry(path)).then(() => remapOpenNote(path, null))
        }
        confirmDelete={(entry) => ({
          title: deleteQuestion(entry),
          message: "You can restore it from the system trash.",
          confirmLabel: "Move to trash",
        })}
      />
    </>
  );
}
