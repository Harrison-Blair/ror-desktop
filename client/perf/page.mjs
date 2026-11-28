// Scripts that run inside the app page. WebDriver sends each one as source
// text, so each function uses only its arguments and the page globals. A
// failed script returns { failure }: WebDriver takes a value with an `error`
// key for a protocol error.

// Startup facts: the page URL, the visibility, one frame, and the folders the
// app really uses.
export function startupFacts(done) {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  const facts = async () => {
    const frame = await Promise.race([
      new Promise((resolve) => requestAnimationFrame(() => resolve(true))),
      new Promise((resolve) => setTimeout(() => resolve(false), 1000)),
    ]);
    return {
      href: location.href,
      visibility: document.visibilityState,
      frame,
      notesFolder: (await invoke("notes_folder")).path,
      appData: await invoke("plugin:path|resolve_directory", { directory: 14 }),
      appConfig: await invoke("plugin:path|resolve_directory", {
        directory: 13,
      }),
    };
  };
  facts().then(done, (e) => done({ failure: String(e) }));
}

// True once the Notes rail button is pressed: the app has rendered.
export function appReady() {
  const button = document.querySelector('nav button[aria-label="Notes"]');
  return button?.getAttribute("aria-pressed") === "true";
}

// Records each Tauri command call. Tauri sends a command as a fetch of
// ipc://localhost/<cmd> and reads the global fetch at call time, so a
// wrapper sees every call. `invoke` itself is read-only.
export function installIpcSpy() {
  if (window.__perfIpc) return;
  const calls = [];
  window.__perfIpc = calls;
  const realFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : String(input.url ?? input);
    if (!url.startsWith("ipc://localhost/")) {
      return realFetch.call(this, input, init);
    }
    const call = {
      cmd: decodeURIComponent(url.slice("ipc://localhost/".length)),
      start: performance.now(),
      end: null,
      ok: null,
    };
    calls.push(call);
    const promise = realFetch.call(this, input, init);
    promise.then(
      (response) => {
        call.end = performance.now();
        call.ok = response.headers.get("Tauri-Response") === "ok";
      },
      () => {
        call.end = performance.now();
        call.ok = false;
      },
    );
    return promise;
  };
}

// The median time between frames over `ms` with nothing happening.
export function idleFrameInterval(ms, done) {
  const times = [];
  const start = performance.now();
  const tick = (now) => {
    times.push(now);
    if (now - start < ms) requestAnimationFrame(tick);
    else {
      const gaps = times.slice(1).map((t, i) => t - times[i]);
      gaps.sort((a, b) => a - b);
      done(gaps[Math.floor(gaps.length / 2)] ?? null);
    }
  };
  requestAnimationFrame(tick);
}

// Opens the note at `path` as a user does: clicks each closed folder row and
// then the note row in the file tree. Resolves once the editor in <main>
// shows `key` (see pickNote), with the time it took.
export function openNote(path, key, done) {
  const start = performance.now();
  const row = (rel) =>
    [...document.querySelectorAll('[role="tree"] [role="treeitem"]')].find(
      (item) => item.dataset.path === rel,
    );
  const plain = (text) => text.replace(/[^\p{L}\p{N}]/gu, "");
  const editorShows = () =>
    [...document.querySelectorAll("main .cm-content")].some(
      (el) =>
        el.getClientRects().length > 0 && plain(el.textContent).includes(key),
    );
  const until = (test, ms) =>
    new Promise((resolve) => {
      const end = performance.now() + ms;
      const poll = () => {
        if (test()) resolve(true);
        else if (performance.now() > end) resolve(false);
        else setTimeout(poll, 20);
      };
      poll();
    });
  const open = async () => {
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const rel = parts.slice(0, i).join("/");
      if (!(await until(() => row(rel), 5000))) {
        throw new Error(`The file tree has no row ${rel}.`);
      }
      const item = row(rel);
      const folder = i < parts.length;
      if (folder && item.getAttribute("aria-expanded") === "true") continue;
      item.firstElementChild.click();
    }
    if (!(await until(editorShows, 15000))) {
      throw new Error(
        `The note ${path} did not open: its text is not in the editor.`,
      );
    }
    return { openMs: performance.now() - start };
  };
  open().then(done, (e) => done({ failure: e.message }));
}

// Clicks the rail button `label` and measures the switch:
// - paintMs: from the click to the first frame after <main> shows the tab.
//   The rail button is pressed in the same render that changes <main>.
// - maxFrameGapMs: the largest time between frames in the window after the
//   click. The window closes at the first frame after `windowMs`, so a frozen
//   stretch across the end counts.
// - maxUiStallMs: the longest round trip of the UI-thread probe (below).
// - ipc: the calls that start after the click and end within `windowMs`.
// - On Notes: editorMs, when the editor shows the open note's text again.
// - On Session: the visible headings, to record what it shows.
// - On World: listMs, when the first card shows, and the card photos when
//   the window closes, all of them and those on screen.
// Then it waits for the calls of the switch and the card images to finish:
// ipcAfterWindow has the calls that ended after `windowMs`, lastLateIpcEndMs
// when the last of them ended, and photosSettled the photos then.
export function measureSwitch(label, windowMs, noteKey, done) {
  const main = document.querySelector("main");
  const button = document.querySelector(`nav button[aria-label="${label}"]`);
  const calls = window.__perfIpc;
  if (!main || !button || !calls) {
    done({ failure: `No <main>, rail button "${label}" or IPC spy.` });
    return;
  }
  const world = label === "World";
  const notes = label === "Notes";
  const plain = (text) => text.replace(/[^\p{L}\p{N}]/gu, "");
  const editorShows = () =>
    [...main.querySelectorAll(".cm-content")].some(
      (el) => shown(el) && plain(el.textContent).includes(noteKey),
    );
  const shown = (el) => el.getClientRects().length > 0;
  const cardPhotos = () =>
    [...main.querySelectorAll('[class*="_cardPhoto_"]')].filter(shown);
  // Resolves true once `test` passes, or false after `ms`.
  const until = (test, ms) =>
    new Promise((resolve) => {
      const end = performance.now() + ms;
      const poll = () => {
        if (test()) resolve(true);
        else if (performance.now() > end) resolve(false);
        else setTimeout(poll, 20);
      };
      poll();
    });

  // Count and total time per command of the calls that `pick` keeps.
  const ipcOf = (pick) => {
    const ipc = {};
    for (const call of calls) {
      if (call.start < t0 || call.end === null || call.cmd === PROBE) continue;
      if (!pick(call)) continue;
      ipc[call.cmd] ??= { count: 0, ms: 0, errors: 0 };
      ipc[call.cmd].count++;
      ipc[call.cmd].ms += call.end - call.start;
      if (!call.ok) ipc[call.cmd].errors++;
    }
    return ipc;
  };

  const photoCounts = () => {
    const photos = cardPhotos();
    const counts = {
      cards: photos.length,
      images: 0,
      loaded: 0,
      complete: 0,
      sizeCard: 0,
      initials: 0,
      lazy: 0,
      kinds: {},
      // The cards inside the window. Lazy images below it don't load.
      onScreen: { cards: 0, images: 0, loaded: 0, complete: 0 },
    };
    for (const photo of photos) {
      const rect = photo.getBoundingClientRect();
      const on =
        rect.bottom > 0 &&
        rect.top < innerHeight &&
        rect.right > 0 &&
        rect.left < innerWidth;
      if (on) counts.onScreen.cards++;
      const img = photo.querySelector("img");
      if (!img) {
        if (photo.textContent.trim()) counts.initials++;
        continue;
      }
      counts.images++;
      if (img.loading === "lazy") counts.lazy++;
      const src = img.getAttribute("src") ?? "";
      const card = /[?&]size=card(&|$)/.test(src);
      const kind = src.startsWith("blob:")
        ? "blob"
        : card
          ? "photo-card"
          : "other";
      counts.kinds[kind] = (counts.kinds[kind] ?? 0) + 1;
      const loaded = img.complete && img.naturalWidth > 0;
      if (img.complete) counts.complete++;
      if (loaded) counts.loaded++;
      if (card) counts.sizeCard++;
      if (on) {
        counts.onScreen.images++;
        if (img.complete) counts.onScreen.complete++;
        if (loaded) counts.onScreen.loaded++;
      }
    }
    return counts;
  };

  let switched = false;
  let paint = null;
  let list = null;
  let editor = null;
  // What the page shows at the last frame of the window. measure() reads it
  // after the probe wait, which can end later.
  let atClose = null;
  const frames = [];
  const observer = new MutationObserver(() => {
    if (switched || button.getAttribute("aria-pressed") !== "true") return;
    switched = true;
    requestAnimationFrame(() =>
      setTimeout(() => {
        paint = performance.now();
      }, 0),
    );
  });
  observer.observe(main, {
    childList: true,
    subtree: true,
    attributes: true,
    characterData: true,
  });
  const tick = () => {
    const now = performance.now();
    if (world && list === null && cardPhotos().length > 0) list = now;
    if (notes && editor === null && editorShows()) editor = now;
    frames.push(now);
    if (now - t0 < windowMs) {
      requestAnimationFrame(tick);
      return;
    }
    atClose = {};
    if (world) {
      atClose.peopleHeading = [...main.querySelectorAll("h1")].some(
        (h) => shown(h) && h.textContent === "People of interest",
      );
      atClose.photos = photoCounts();
    }
    if (label === "Session") {
      atClose.headings = [...main.querySelectorAll("h1, h2")]
        .filter(shown)
        .map((h) => h.textContent);
    }
  };

  // The UI-thread probe: a plain sync command, one call at a time, 16 ms
  // apart, over the window. Sync commands run on the main thread on Linux,
  // so a call waits while that thread is busy. A page timer does not delay
  // it.
  const PROBE = "plugin:app|version";
  const invoke = window.__TAURI_INTERNALS__.invoke;
  const probe = async () => {
    let max = 0;
    let count = 0;
    while (performance.now() - t0 < windowMs) {
      const start = performance.now();
      await invoke(PROBE);
      max = Math.max(max, performance.now() - start);
      count++;
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
    return { max, count };
  };

  const measure = async () => {
    const probed = probe();
    if (!(await until(() => atClose !== null && paint !== null, 15000))) {
      throw new Error(`${label} did not show within 15 s.`);
    }
    const stall = await probed;
    observer.disconnect();
    const windowEnd = t0 + windowMs;
    const times = [t0, ...frames];
    const gaps = times.slice(1).map((t, i) => t - times[i]);
    const result = {
      paintMs: paint - t0,
      maxFrameGapMs: Math.max(...gaps),
      frames: frames.length,
      maxUiStallMs: stall.max,
      probeCalls: stall.count,
      ipc: ipcOf((call) => call.end <= windowEnd),
    };
    if (world) {
      result.listMs = list === null ? null : list - t0;
      result.peopleHeading = atClose.peopleHeading;
      result.photos = atClose.photos;
    }
    if (notes) result.editorMs = editor === null ? null : editor - t0;
    if (label === "Session") result.headings = atClose.headings;
    await until(
      () => calls.every((call) => call.start < t0 || call.end !== null),
      10000,
    );
    result.ipcAfterWindow = ipcOf((call) => call.end > windowEnd);
    result.ipcUnfinished = calls.filter(
      (call) => call.start >= t0 && call.end === null,
    ).length;
    const own = calls.filter(
      (c) => c.start >= t0 && c.end !== null && c.cmd !== PROBE,
    );
    const ends = own.filter((c) => c.end > windowEnd);
    result.lastLateIpcEndMs = ends.length
      ? Math.max(...ends.map((c) => c.end)) - t0
      : null;
    // From the click to the end of the last call of the switch.
    result.ipcWallMs = own.length
      ? Math.max(...own.map((c) => c.end)) - t0
      : null;
    if (world) {
      // Settled: every image on screen is complete, and the counts held for
      // 500 ms.
      let last = "";
      let since = performance.now();
      await until(() => {
        const counts = photoCounts();
        const key = `${counts.images}/${counts.loaded}`;
        if (key !== last) {
          last = key;
          since = performance.now();
        }
        return (
          counts.onScreen.complete === counts.onScreen.images &&
          performance.now() - since > 500
        );
      }, 5000);
      result.photosSettled = photoCounts();
    }
    // The open note must show again on every return to Notes.
    if (notes && !(await until(editorShows, 5000))) {
      throw new Error("The open note's text is not in the editor.");
    }
    return result;
  };

  const t0 = performance.now();
  requestAnimationFrame(tick);
  button.click();
  measure().then(done, (e) => done({ failure: e.message }));
}
