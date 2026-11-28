import { invoke } from "@tauri-apps/api/core";
import { beforeEach, expect, it, vi } from "vitest";
import { photoUrl, updateWorld, type World } from "./peopleApi";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  // What Tauri returns on Linux for a custom protocol.
  convertFileSrc: (path: string, protocol: string) =>
    `${protocol}://localhost/${encodeURIComponent(path)}`,
}));

beforeEach(() => vi.clearAllMocks());

it("sends the complete World in one command, preserving blank labels for the backend", async () => {
  const world: World = {
    gameDate: "1962-02-11",
    statNames: Array.from({ length: 8 }, () => ({ left: "", right: "Order" })),
  };
  const saved: World = {
    ...world,
    statNames: world.statNames.map((pair) => ({
      ...pair,
      left: "Saved label",
    })),
  };
  vi.mocked(invoke).mockResolvedValueOnce(saved);
  expect(await updateWorld(world)).toEqual(saved);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("world_update", { world });
});

it("builds photo URLs on the photo protocol with the size and the version", () => {
  expect(photoUrl("otto-brandt", "card", 0)).toBe(
    "photo://localhost/otto-brandt?size=card&v=0",
  );
  expect(photoUrl("otto-brandt", "full", 3)).toBe(
    "photo://localhost/otto-brandt?size=full&v=3",
  );
});
