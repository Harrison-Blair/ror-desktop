import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  changedFiles,
  makeScratchCopy,
  pickNote,
  plain,
  readNotesDir,
  realSources,
  snapshot,
} from "./data.mjs";

let home;
let notes;

function write(path, text) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "perf-data-test-"));
  notes = join(home, "my-notes");
  const data = join(home, ".local/share/com.ror.desktop");
  const config = join(home, ".config/com.ror.desktop");
  for (const name of ["characters.json", "world.json", "table.json"]) {
    write(join(data, name), `{"file":"${name}"}`);
  }
  write(join(data, "photos/a.jpg"), "photo a");
  write(join(data, "notes/unused.md"), "the app's default notes folder");
  write(
    join(config, "config.json"),
    JSON.stringify({ notesDir: notes, permissionMode: "manual" }),
  );
  write(join(config, "preferences.json"), "{}");
  write(join(config, "keys.json"), '{"anthropic":"secret-key"}');
  write(join(notes, "Campaign.md"), "# Campaign");
  write(join(notes, "sub/Research.md"), "# Research");
  write(join(notes, ".git/HEAD"), "ref");
  write(join(notes, "sub/.obsidian/app.json"), "{}");
  write(join(notes, ".hidden.md"), "hidden");
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

test("the copy has the data, the config and the visible notes, but no keys", () => {
  const root = join(home, "scratch");
  const copy = makeScratchCopy(realSources(home), root);
  const data = join(copy.xdgData, "com.ror.desktop");
  const config = join(copy.xdgConfig, "com.ror.desktop");

  expect(readFileSync(join(data, "world.json"), "utf8")).toBe(
    '{"file":"world.json"}',
  );
  expect(readFileSync(join(data, "photos/a.jpg"), "utf8")).toBe("photo a");
  expect(existsSync(join(config, "preferences.json"))).toBe(true);
  expect(existsSync(join(config, "keys.json"))).toBe(false);
  expect(existsSync(join(copy.notes, "Campaign.md"))).toBe(true);
  expect(existsSync(join(copy.notes, "sub/Research.md"))).toBe(true);
  expect(existsSync(join(copy.notes, ".git"))).toBe(false);
  expect(existsSync(join(copy.notes, "sub/.obsidian"))).toBe(false);
  expect(existsSync(join(copy.notes, ".hidden.md"))).toBe(false);
  expect(JSON.parse(readFileSync(join(config, "config.json"), "utf8"))).toEqual(
    { notesDir: join(root, "notes"), permissionMode: "manual" },
  );
});

test("the snapshot names changed, added and removed files", () => {
  const sources = realSources(home);
  const before = snapshot(sources);
  const data = join(home, ".local/share/com.ror.desktop");

  expect(changedFiles(before, snapshot(sources))).toEqual([]);

  write(join(data, "world.json"), '{"changed":true}');
  write(join(data, "photos/thumbs/a.jpg"), "thumb");
  rmSync(join(notes, "Campaign.md"));
  write(join(notes, ".git/HEAD"), "a dot folder is not watched");

  expect(changedFiles(before, snapshot(sources))).toEqual(
    [
      join(data, "photos/thumbs/a.jpg"),
      join(data, "world.json"),
      join(notes, "Campaign.md"),
    ].sort(),
  );
});

test("a bad config gives an error that does not quote the file", () => {
  const file = join(home, "bad.json");
  writeFileSync(file, '{ "notesDir": "/private/place", oops');
  expect(() => readNotesDir(file)).toThrow(`${file} can't be read as JSON.`);
  try {
    readNotesDir(file);
  } catch (e) {
    expect(e.message).not.toContain("private");
  }
  writeFileSync(file, '{ "other": 1 }');
  expect(() => readNotesDir(file)).toThrow(`${file} has no notesDir.`);
});

test("the note to open is the largest visible .md note, or the one named", () => {
  write(
    join(notes, "sub/Long.md"),
    `# Long note\n\n${"Words here. ".repeat(50)}`,
  );
  write(join(notes, ".git/Huge.md"), "x".repeat(5000));
  write(join(notes, "Big.txt"), "y".repeat(5000));

  const largest = pickNote(notes);
  expect(largest.path).toBe("sub/Long.md");
  expect(largest.size).toBe(readFileSync(join(notes, "sub/Long.md")).length);
  // The heading mark is hidden in live preview, so the key has only the text.
  expect(largest.key).toBe("Longnote");

  expect(pickNote(notes, "Campaign.md").path).toBe("Campaign.md");
  expect(() => pickNote(notes, "Missing.md")).toThrow(
    "--note Missing.md can't be read",
  );
  expect(() => pickNote(notes, ".git/Huge.md")).toThrow("not a visible path");
});

test("the key skips lines with markdown marks and short lines", () => {
  write(
    join(notes, "Marks.md"),
    "---\n[link](http://x)\n**bold** text\nHi\nA plain line of the note\n",
  );
  expect(pickNote(notes, "Marks.md").key).toBe(
    plain("A plain line of the note"),
  );
});
