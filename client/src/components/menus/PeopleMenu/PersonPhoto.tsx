import { type ReactNode, useEffect, useState } from "react";
import { initials } from "@/lib/people";
import { type Character, photoUrl, readPickedPhoto } from "@/lib/peopleApi";
import styles from "./PeopleMenu.module.css";

// A picked image is read as bytes and shown from a blob URL. Sets the URL
// once the bytes come, and returns the cleanup that revokes it. A failed
// read leaves no URL.
function showBytes(bytes: Promise<ArrayBuffer>, setUrl: (url: string) => void) {
  let made: string | undefined;
  let stale = false;
  bytes.then(
    (b) => {
      if (stale) return;
      made = URL.createObjectURL(new Blob([b]));
      setUrl(made);
    },
    () => {},
  );
  return () => {
    stale = true;
    if (made) URL.revokeObjectURL(made);
  };
}

// The URL of a picked, unsaved image. Undefined while it loads, without a
// pick, or when it can't be read.
function usePickedUrl(path: string | null, pick: number) {
  const [url, setUrl] = useState<string>();
  // `pick` reads the file again when the same path is picked again: the file
  // can have changed, or the read before can have failed.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above
  useEffect(() => {
    setUrl(undefined);
    if (path === null) return;
    return showBytes(readPickedPhoto(path), setUrl);
  }, [path, pick]);
  return url;
}

// The photo, or the initials of the name when there is none or it fails to
// load. `size` is "card" for small uses and "full" for portraits. `picked` is
// a newly picked image: it shows in place of the saved photo once it is read.
// `pick` counts the picks, so that a new pick of the same path shows the
// file as it is now. `empty` shows when there is no photo and no name.
export function PersonPhoto({
  person,
  photoVersion,
  size,
  className,
  picked = null,
  pick = 0,
  empty,
}: {
  person: Pick<Character, "id" | "name" | "photo">;
  photoVersion: number;
  size: "card" | "full";
  className: string;
  picked?: string | null;
  pick?: number;
  empty?: ReactNode;
}) {
  const saved =
    person.photo === null ? undefined : photoUrl(person.id, size, photoVersion);
  const url = usePickedUrl(picked, pick) ?? saved;
  // The URL that failed to load, so a new URL is tried again.
  const [failed, setFailed] = useState<string>();
  return (
    <span className={className} aria-hidden="true">
      {url && url !== failed ? (
        <img
          className={styles.photoImage}
          src={url}
          alt=""
          loading="lazy"
          onError={() => setFailed(url)}
        />
      ) : person.name.trim() ? (
        initials(person.name)
      ) : (
        empty
      )}
    </span>
  );
}
