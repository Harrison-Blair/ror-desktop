import { afterEach, beforeEach, expect, test } from "vitest";
import { measureSwitch } from "./page.mjs";

// measureSwitch in a fixed timeline with real timers. jsdom draws nothing,
// so the test gives elements a box and images a load state.
let restore;

beforeEach(() => {
  const rects = Element.prototype.getClientRects;
  const box = Element.prototype.getBoundingClientRect;
  Element.prototype.getClientRects = () => [{}];
  Element.prototype.getBoundingClientRect = () => ({
    top: 10,
    bottom: 50,
    left: 10,
    right: 50,
  });
  restore = () => {
    Element.prototype.getClientRects = rects;
    Element.prototype.getBoundingClientRect = box;
    delete window.__perfIpc;
    delete window.__TAURI_INTERNALS__;
    document.body.innerHTML = "";
  };
});

afterEach(() => restore());

const later = (ms, fn) => setTimeout(fn, ms);

test("the window-close photo counts do not include an image added after the window", async () => {
  document.body.innerHTML = `
    <nav><button aria-label="World" aria-pressed="false"></button></nav>
    <main><div class="x_cardPhoto_1">AB</div></main>`;
  const button = document.querySelector("button");
  const card = document.querySelector("main div");
  button.addEventListener("click", () =>
    button.setAttribute("aria-pressed", "true"),
  );
  window.__perfIpc = [];
  // The first probe call answers at 2600 ms: the UI thread is blocked past
  // the 2000 ms window.
  let calls = 0;
  window.__TAURI_INTERNALS__ = {
    invoke: () =>
      new Promise((resolve) => later(calls++ === 0 ? 2600 : 1, resolve)),
  };
  // The photo arrives at 2200 ms, after the window closed.
  later(2200, () => {
    const img = document.createElement("img");
    Object.defineProperty(img, "complete", { value: true });
    Object.defineProperty(img, "naturalWidth", { value: 100 });
    card.textContent = "";
    card.append(img);
  });

  const result = await new Promise((resolve) =>
    measureSwitch("World", 2000, "", resolve),
  );

  expect(result.failure).toBeUndefined();
  expect(result.maxUiStallMs).toBeGreaterThan(2500);
  expect(result.photos.images).toBe(0);
  expect(result.photos.loaded).toBe(0);
  expect(result.photos.onScreen).toMatchObject({ images: 0, loaded: 0 });
  expect(result.photos.initials).toBe(1);
  expect(result.photosSettled).toMatchObject({ images: 1, loaded: 1 });
}, 10000);
