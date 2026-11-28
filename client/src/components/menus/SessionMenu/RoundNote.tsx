import {
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { MarkdownEditor } from "@/components/MarkdownEditor/MarkdownEditor";
import { SAVE_DELAY } from "@/components/menus/EditorMenu/EditorMenu";
import { useToast } from "@/components/Toast/Toast";
import { errorMessage } from "@/lib/errorMessage";
import type { HiddenSave } from "@/lib/hiddenSave";
import { openWebLink } from "@/lib/linksApi";
import {
  ROUND_NOTE_WRITTEN,
  readRoundNote,
  writeRoundNote,
} from "@/lib/sessionApi";
import styles from "./Session.module.css";

export type RoundNoteHandle = {
  // Writes a pending edit. Resolves false when it couldn't be saved.
  flush: () => Promise<boolean>;
};

// A turn, interterm or recap note, in the live-preview editor with
// autosave. The notes live in app data, not in the Notes folder.
export function RoundNote({
  ref,
  noteId,
  title,
  subtitle,
  back,
  onBack,
  hiddenSave,
}: {
  ref?: Ref<RoundNoteHandle>;
  noteId: string;
  title: string;
  subtitle: string;
  back: string;
  onBack: () => void;
  // Gets the save while the Session page is hidden.
  hiddenSave?: HiddenSave;
}) {
  const notify = useToast();
  const [text, setText] = useState<string>();
  const [failed, setFailed] = useState(false);
  const latest = useRef<string>(undefined);
  const dirty = useRef(false);
  // Count edits and reads, so a read that an edit or a newer read
  // overtook is dropped.
  const edits = useRef(0);
  const reads = useRef(0);
  const saving = useRef<Promise<boolean>>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  // Writes until every edit is on disk, one write at a time.
  const save = useCallback(() => {
    clearTimeout(timer.current);
    if (!saving.current && dirty.current) {
      saving.current = (async () => {
        while (dirty.current && latest.current !== undefined) {
          dirty.current = false;
          try {
            await writeRoundNote(noteId, latest.current);
          } catch (e) {
            notify({ kind: "error", message: errorMessage(e) });
            dirty.current = true;
            return false;
          }
        }
        return true;
      })().finally(() => {
        saving.current = undefined;
      });
    }
    return saving.current ?? Promise.resolve(true);
  }, [noteId, notify]);

  useImperativeHandle(ref, () => ({ flush: save }), [save]);

  useEffect(() => {
    let alive = true;
    // Shown: the imperative handle saves again.
    if (hiddenSave) hiddenSave.save.current = null;
    // Reads the note again unless an edit is pending or being saved, which
    // wins, also when the edit comes while the read runs.
    const reread = () => {
      if (dirty.current || saving.current) return;
      const read = ++reads.current;
      const edit = edits.current;
      readRoundNote(noteId).then((disk) => {
        if (
          !alive ||
          read !== reads.current ||
          edit !== edits.current ||
          dirty.current
        )
          return;
        latest.current = disk;
        setText(disk);
      });
    };
    if (latest.current !== undefined) {
      // Shown again after a hidden tab: the text is kept, and the save that
      // hiding started can still run.
      reread();
    } else {
      readRoundNote(noteId).then(
        (disk) => {
          if (!alive) return;
          latest.current = disk;
          setText(disk);
          // A read that failed before a hide can work on return.
          setFailed(false);
        },
        (e) => {
          if (!alive) return;
          setFailed(true);
          notify({ kind: "error", message: errorMessage(e) });
        },
      );
    }
    // A write from the chat agent shows here.
    const written = (event: Event) => {
      if ((event as CustomEvent).detail !== noteId) return;
      reread();
    };
    window.addEventListener(ROUND_NOTE_WRITTEN, written);
    return () => {
      alive = false;
      window.removeEventListener(ROUND_NOTE_WRITTEN, written);
      save();
      if (hiddenSave && !hiddenSave.shown.current) {
        hiddenSave.save.current = save;
      }
    };
  }, [noteId, notify, save, hiddenSave]);

  const change = (value: string) => {
    latest.current = value;
    edits.current++;
    dirty.current = true;
    setText(value);
    clearTimeout(timer.current);
    timer.current = setTimeout(save, SAVE_DELAY);
  };

  const openLink = (href: string) => {
    if (/^(https?|mailto):/i.test(href)) {
      openWebLink(href).catch((e) =>
        notify({ kind: "error", message: errorMessage(e) }),
      );
    } else {
      notify({ kind: "error", message: "Can't open this link." });
    }
  };

  return (
    <div className={styles.page}>
      <div className={styles.noteHead}>
        <button type="button" className={styles.back} onClick={onBack}>
          ← {back}
        </button>
        <h1 className={styles.h1}>{title}</h1>
        <p className={styles.muted}>{subtitle}</p>
      </div>
      {failed ? (
        <p className={styles.muted}>This note couldn't be opened.</p>
      ) : (
        text !== undefined && (
          <MarkdownEditor
            value={text}
            onChange={change}
            raw={false}
            label={title}
            onOpenLink={openLink}
          />
        )
      )}
    </div>
  );
}
