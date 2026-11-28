import { expect, test } from "vitest";
import { median, summarize } from "./stats.mjs";

test("median of odd and even counts", () => {
  expect(median([5, 1, 3])).toBe(3);
  expect(median([4, 1, 3, 10])).toBe(3.5);
});

const sample = (transition, paintMs, extra = {}) => ({
  transition,
  paintMs,
  maxFrameGapMs: paintMs / 2,
  maxUiStallMs: paintMs * 2,
  ipcWallMs: paintMs + 1,
  ipc: {},
  ipcAfterWindow: {},
  ipcUnfinished: 0,
  lastLateIpcEndMs: paintMs,
  ...extra,
});

const photos = (loaded, onScreenLoaded) => ({
  cards: 52,
  images: 47,
  lazy: 0,
  loaded,
  onScreen: { cards: 14, images: 12, loaded: onScreenLoaded },
});

test("the summary skips the warm-up and groups by transition", () => {
  const summary = summarize([
    sample("Notes -> World", 9000, { warmup: true }),
    sample("Notes -> World", 100, {
      ipc: { people_list: { count: 1, ms: 40, errors: 0 } },
      photos: photos(47, 12),
      photosSettled: { loaded: 47 },
    }),
    sample("Notes -> World", 300, {
      ipcAfterWindow: { people_read_photo: { count: 47, ms: 900, errors: 0 } },
      photos: photos(0, 0),
      photosSettled: { loaded: 47 },
    }),
    sample("Notes -> World", 200, {
      ipc: { people_list: { count: 1, ms: 60, errors: 1 } },
      photos: photos(47, 12),
      photosSettled: { loaded: 46 },
    }),
    sample("World -> Notes", 20),
  ]);

  expect(summary["Notes -> World"]).toEqual({
    samples: 3,
    paintMs: { median: 200, max: 300 },
    maxFrameGapMs: { median: 100, max: 150 },
    maxUiStallMs: { median: 400, max: 600 },
    ipcWallMs: { median: 201 },
    ipc: { people_list: { count: 1, ms: 40, errors: 0 } },
    ipcAfterWindow: { people_read_photo: { count: 0, ms: 0, errors: 0 } },
    ipcUnfinished: 0,
    lastLateIpcEndMs: { median: 200 },
    photos: {
      cards: 52,
      images: 47,
      lazy: 0,
      onScreenImages: 12,
      onScreenLoaded: { min: 0, max: 12 },
      loaded: { min: 0, max: 47 },
      loadedSettled: { min: 46, max: 47 },
    },
  });
  expect(summary["World -> Notes"].paintMs).toEqual({ median: 20, max: 20 });
});
