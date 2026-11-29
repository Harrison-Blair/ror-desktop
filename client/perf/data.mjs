// The scratch copy of the user's data and the checksums of the real files.
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative } from "node:path";

const APP_ID = "com.ror.desktop";
const DATA_FILES = ["characters.json", "world.json", "table.json"];
const CONFIG_FILES = ["config.json", "preferences.json"];

// The real folders of the app. keys.json is in configDir and is never read.
export function realSources(home = homedir()) {
  const dataDir = join(home, ".local/share", APP_ID);
  const configDir = join(home, ".config", APP_ID);
  return {
    dataDir,
    configDir,
    notesDir: readNotesDir(join(configDir, "config.json")),
  };
}

// The parsed config. An error never quotes the file, because the config is
// private.
function readConfig(configFile) {
  try {
    return JSON.parse(readFileSync(configFile, "utf8"));
  } catch {
    throw new Error(`${configFile} can't be read as JSON.`);
  }
}

// The notes folder that config.json names.
export function readNotesDir(configFile) {
  const config = readConfig(configFile);
  if (typeof config?.notesDir !== "string") {
    throw new Error(`${configFile} has no notesDir.`);
  }
  return config.notesDir;
}

const visible = (path) => !basename(path).startsWith(".");

// Every file below `dir`, skipping dot files and dot folders when
// `onlyVisible` is set.
function walk(dir, onlyVisible) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (onlyVisible && !visible(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(path, onlyVisible));
    else files.push(path);
  }
  return files;
}

// The real files that the copy reads, plus photos/thumbs when it exists.
// The listing is part of the check, so a new or removed file shows.
export function watchedFiles({ dataDir, configDir, notesDir }) {
  return [
    ...DATA_FILES.map((name) => join(dataDir, name)),
    ...walk(join(dataDir, "photos"), false),
    ...CONFIG_FILES.map((name) => join(configDir, name)),
    ...walk(notesDir, true),
  ].sort();
}

// A SHA-256 hash for each watched file.
export function snapshot(sources) {
  const hashes = {};
  for (const file of watchedFiles(sources)) {
    hashes[file] = createHash("sha256")
      .update(readFileSync(file))
      .digest("hex");
  }
  return hashes;
}

// The paths that differ between two snapshots: changed, added or removed.
export function changedFiles(before, after) {
  const paths = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...paths].filter((path) => before[path] !== after[path]).sort();
}

// Copies the data, the config and the visible notes below `root`, and points
// the copied config at the copied notes. Returns the XDG folders for the app.
export function makeScratchCopy({ dataDir, configDir, notesDir }, root) {
  const xdgData = join(root, "data");
  const xdgConfig = join(root, "config");
  const data = join(xdgData, APP_ID);
  const config = join(xdgConfig, APP_ID);
  const notes = join(root, "notes");
  mkdirSync(data, { recursive: true });
  mkdirSync(config, { recursive: true });
  for (const name of DATA_FILES) {
    copyFileSync(join(dataDir, name), join(data, name));
  }
  cpSync(join(dataDir, "photos"), join(data, "photos"), { recursive: true });
  for (const name of CONFIG_FILES) {
    copyFileSync(join(configDir, name), join(config, name));
  }
  cpSync(notesDir, notes, {
    recursive: true,
    filter: (path) => path === notesDir || visible(path),
  });
  const configFile = join(config, "config.json");
  const settings = readConfig(configFile);
  settings.notesDir = notes;
  writeFileSync(configFile, `${JSON.stringify(settings, null, 2)}\n`);
  return { xdgData, xdgConfig, notes };
}

// The note to open before the cycles: `relativePath` when given, else the
// largest visible .md file. `key` is the start of a plain line of the note,
// letters and digits only, to find in the editor: live preview hides the
// markdown marks.
export function pickNote(notesDir, relativePath) {
  let path = relativePath;
  if (path === undefined) {
    const notes = walk(notesDir, true).filter((file) => file.endsWith(".md"));
    if (notes.length === 0)
      throw new Error("The notes folder has no .md file.");
    const sizes = notes.map((file) => [file, statSync(file).size]);
    sizes.sort((a, b) => b[1] - a[1]);
    path = relative(notesDir, sizes[0][0]);
  }
  if (path.split("/").some((part) => part === ".." || !visible(part))) {
    throw new Error(
      `--note ${path} is not a visible path in the notes folder.`,
    );
  }
  const file = join(notesDir, path);
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new Error(`--note ${path} can't be read in the notes copy.`);
  }
  return { path, size: statSync(file).size, key: textKey(text) };
}

export const plain = (text) => text.replace(/[^\p{L}\p{N}]/gu, "");

function textKey(text) {
  for (const line of text.split("\n")) {
    if (/[[\]()<>!`|*_~]/.test(line)) continue;
    const key = plain(line).slice(0, 40);
    if (key.length >= 8) return key;
  }
  throw new Error("The note has no plain line to find in the editor.");
}
