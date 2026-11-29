import { vi } from "vitest";
import type {
  Character,
  CharacterFields,
  People,
  StatName,
  World,
} from "@/lib/peopleApi";

// An in-memory stand-in for the Rust people and world commands
// (src-tauri/src/world.rs), with their refusals and messages. Use it with
//   vi.mock("@/lib/peopleApi", async () => (await import("@/test/fakePeople")).mockModule());

const DEFAULT_NAMES: StatName[] = [
  ["Scientific", "Religious"],
  ["Rehabilitative", "Punitive"],
  ["Progressive", "Conservative"],
  ["Globalist", "Isolationist"],
  ["Communist", "Capitalist"],
  ["Regulationist", "Laissez Faire"],
  ["Environmentalist", "Industrialist"],
  ["Revolutionary", "Reformist"],
].map(([left, right]) => ({ left, right }));

type Store = {
  characters: Character[];
  meId: string | null;
  world: World;
  // Bytes by character id.
  photos: Map<string, ArrayBuffer>;
  // A damaged file makes its commands fail with this message.
  damaged: { characters?: string; world?: string; config?: string };
  // What the photo picker returns next.
  pick: string | null;
  // The path the photo picker returned last.
  picked: string | null;
  // Bytes of the files the picker can return, by path.
  files: Map<string, ArrayBuffer>;
  nextId: number;
};

const fresh = (): Store => ({
  characters: [],
  meId: null,
  world: { gameDate: "1962-02-10", statNames: DEFAULT_NAMES },
  photos: new Map(),
  damaged: {},
  pick: null,
  picked: null,
  files: new Map(),
  nextId: 1,
});

export const store: Store = fresh();

export const resetPeople = () => {
  Object.assign(store, fresh());
};

// A character with every field empty but the name; `extra` overrides.
export const character = (
  name: string,
  extra: Partial<Character> = {},
): Character => ({
  id: name.toLowerCase().replace(/\W+/g, "-"),
  name,
  birthDate: null,
  birthCity: "",
  birthState: "",
  birthCountry: "",
  deathDate: null,
  deathCity: "",
  deathState: "",
  deathCountry: "",
  stats: Array.from({ length: 8 }, () => ({ left: null, right: null })),
  description: "",
  resume: [],
  photo: null,
  ...extra,
});

const copy = <T>(value: T): T => structuredClone(value);

const charactersOk = () => {
  if (store.damaged.characters) throw store.damaged.characters;
};

const configOk = () => {
  if (store.damaged.config) throw store.damaged.config;
};

const checked = (fields: CharacterFields): CharacterFields => {
  const name = fields.name.trim();
  if (!name) throw "Enter a name.";
  if (
    fields.birthDate &&
    fields.deathDate &&
    fields.deathDate < fields.birthDate
  ) {
    throw "Death date is before the birth date.";
  }
  return {
    ...fields,
    name,
    birthCity: fields.birthCity.trim(),
    birthState: fields.birthState.trim(),
    birthCountry: fields.birthCountry.trim(),
    deathCity: fields.deathCity.trim(),
    deathState: fields.deathState.trim(),
    deathCountry: fields.deathCountry.trim(),
    // Like the Rust side, a job without an id gets one.
    resume: fields.resume.map((job) => ({
      ...job,
      id: job.id || `job-${store.nextId++}`,
    })),
  };
};

const find = (id: string) => {
  const found = store.characters.find((c) => c.id === id);
  if (!found) throw "That character isn't in the list.";
  return found;
};

export const api = {
  listPeople: vi.fn(async (): Promise<People> => {
    charactersOk();
    configOk();
    const known = store.characters.some((c) => c.id === store.meId);
    return copy({
      characters: store.characters,
      meId: known ? store.meId : null,
    });
  }),
  createPerson: vi.fn(async (fields: CharacterFields) => {
    charactersOk();
    const made: Character = {
      ...checked(fields),
      id: `person-${store.nextId++}`,
      photo: null,
    };
    store.characters.push(made);
    return copy(made);
  }),
  updatePerson: vi.fn(async (id: string, fields: CharacterFields) => {
    charactersOk();
    const old = find(id);
    const next = { ...checked(fields), id, photo: old.photo };
    store.characters = store.characters.map((c) => (c.id === id ? next : c));
    return copy(next);
  }),
  deletePerson: vi.fn(async (id: string) => {
    charactersOk();
    configOk();
    find(id);
    if (id === store.meId) throw "You can't delete your own character.";
    store.characters = store.characters.filter((c) => c.id !== id);
    store.photos.delete(id);
  }),
  setMe: vi.fn(async (id: string) => {
    charactersOk();
    configOk();
    if (find(id).deathDate !== null) {
      throw "A dead character can't be your character.";
    }
    store.meId = id;
  }),
  clearMe: vi.fn(async () => {
    configOk();
    store.meId = null;
  }),
  choosePhoto: vi.fn(async () => {
    if (store.pick !== null) store.picked = store.pick;
    return store.pick;
  }),
  setPhoto: vi.fn(async (id: string, source: string) => {
    charactersOk();
    const ext = source.slice(source.lastIndexOf(".") + 1).toLowerCase();
    const old = find(id);
    const next = { ...old, photo: `${id}.${ext}` };
    store.characters = store.characters.map((c) => (c.id === id ? next : c));
    store.photos.set(id, new TextEncoder().encode(source).buffer);
    return copy(next);
  }),
  // Like convertFileSrc on Linux, with the query of the photo protocol.
  photoUrl: vi.fn(
    (id: string, size: "card" | "full", version: number) =>
      `photo://localhost/${encodeURIComponent(id)}?size=${size}&v=${version}`,
  ),
  readPickedPhoto: vi.fn(async (source: string) => {
    if (source !== store.picked) {
      throw "Only the image picked last can be shown before Save.";
    }
    const bytes = store.files.get(source);
    if (!bytes) throw "Couldn't read the image: not found.";
    return bytes;
  }),
  getWorld: vi.fn(async () => {
    if (store.damaged.world) throw store.damaged.world;
    return copy(store.world);
  }),
  updateWorld: vi.fn(async (world: World) => {
    if (store.damaged.world) throw store.damaged.world;
    store.world = {
      gameDate: world.gameDate,
      statNames: world.statNames.map((names, i) => ({
        left: names.left.trim() || store.world.statNames[i].left,
        right: names.right.trim() || store.world.statNames[i].right,
      })),
    };
    return copy(store.world);
  }),
};

export const mockModule = async () => ({
  ...(await vi.importActual<typeof import("@/lib/peopleApi")>(
    "@/lib/peopleApi",
  )),
  ...api,
});
