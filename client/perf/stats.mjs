// The summary of the measured samples and the printed table.

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// The median count, time and errors of each command over the samples.
function medianIpc(ipcs) {
  const result = {};
  for (const cmd of new Set(ipcs.flatMap((ipc) => Object.keys(ipc)))) {
    const of = (key) => ipcs.map((ipc) => ipc[cmd]?.[key] ?? 0);
    result[cmd] = {
      count: median(of("count")),
      ms: median(of("ms")),
      errors: median(of("errors")),
    };
  }
  return result;
}

const range = (values) => ({
  min: Math.min(...values),
  max: Math.max(...values),
});

// The distinct "loaded/total" pairs of the samples, each pair from one
// snapshot, in order of first appearance.
const pairs = (counts) => [
  ...new Set(counts.map((c) => `${c.loaded}/${c.images}`)),
];

// Per transition: the median and max of each time, the median IPC calls,
// and the photo counts.
export function summarize(samples) {
  const groups = new Map();
  for (const sample of samples) {
    if (sample.warmup) continue;
    if (!groups.has(sample.transition)) groups.set(sample.transition, []);
    groups.get(sample.transition).push(sample);
  }
  const summary = {};
  for (const [transition, group] of groups) {
    const paint = group.map((s) => s.paintMs);
    const gap = group.map((s) => s.maxFrameGapMs);
    const stall = group.map((s) => s.maxUiStallMs);
    const walls = group.map((s) => s.ipcWallMs).filter((v) => v != null);
    const ends = group.map((s) => s.lastLateIpcEndMs).filter((v) => v != null);
    const entry = {
      samples: group.length,
      paintMs: { median: median(paint), max: Math.max(...paint) },
      maxFrameGapMs: { median: median(gap), max: Math.max(...gap) },
      maxUiStallMs: { median: median(stall), max: Math.max(...stall) },
      ipcWallMs: walls.length ? { median: median(walls) } : null,
      ipc: medianIpc(group.map((s) => s.ipc)),
      ipcAfterWindow: medianIpc(group.map((s) => s.ipcAfterWindow)),
      ipcUnfinished: Math.max(...group.map((s) => s.ipcUnfinished)),
      lastLateIpcEndMs: ends.length ? { median: median(ends) } : null,
    };
    const lists = group.map((s) => s.listMs).filter((v) => v != null);
    if (lists.length) entry.listMs = { median: median(lists) };
    const editors = group.map((s) => s.editorMs).filter((v) => v != null);
    if (editors.length) entry.editorMs = { median: median(editors) };
    if (group[0].photos) {
      const all = (key) => Math.max(...group.map((s) => s.photos[key]));
      entry.photos = {
        cards: all("cards"),
        images: all("images"),
        lazy: all("lazy"),
        loaded: range(group.map((s) => s.photos.loaded)),
        onScreenAtClose: pairs(group.map((s) => s.photos.onScreen)),
        settled: pairs(group.map((s) => s.photosSettled)),
        settledLazy: Math.max(...group.map((s) => s.photosSettled.lazy)),
      };
    }
    summary[transition] = entry;
  }
  return summary;
}

const ms = (value) => (value == null ? "-" : value.toFixed(0));

// "people_list x1 41 ms", the slowest first. "!N" counts errors. A command
// with a median count of 0 is left out.
function ipcText(ipc) {
  return (
    Object.entries(ipc)
      .filter(([, c]) => c.count > 0)
      .sort(([, a], [, b]) => b.ms - a.ms)
      .map(
        ([cmd, c]) =>
          `${cmd} x${c.count} ${ms(c.ms)} ms${c.errors ? ` !${c.errors}` : ""}`,
      )
      .join(", ") || "none"
  );
}

export function formatTable(summary) {
  const rows = [
    [
      "transition",
      "median ms",
      "max ms",
      "max frame gap ms (median/max)",
      "max UI stall ms (median/max)",
      "content ms (World list / Notes editor)",
      "IPC within 2 s (median per switch)",
      "IPC after 2 s",
      "IPC wall ms",
      "on-screen photos loaded/total when the window closes",
      "all photos loaded/total settled",
    ],
  ];
  for (const [transition, s] of Object.entries(summary)) {
    const late = ipcText(s.ipcAfterWindow);
    rows.push([
      transition,
      ms(s.paintMs.median),
      ms(s.paintMs.max),
      `${ms(s.maxFrameGapMs.median)}/${ms(s.maxFrameGapMs.max)}`,
      `${ms(s.maxUiStallMs.median)}/${ms(s.maxUiStallMs.max)}`,
      ms((s.listMs ?? s.editorMs)?.median),
      ipcText(s.ipc),
      late === "none"
        ? late
        : `${late}; last ends at ${ms(s.lastLateIpcEndMs?.median)} ms${
            s.ipcUnfinished ? `; ${s.ipcUnfinished} unfinished` : ""
          }`,
      ms(s.ipcWallMs?.median),
      s.photos ? s.photos.onScreenAtClose.join(", ") : "-",
      s.photos
        ? `${s.photos.settled.join(", ")}${s.photos.settledLazy ? " (lazy)" : ""}`
        : "-",
    ]);
  }
  return rows.map((row) => `| ${row.join(" | ")} |`).join("\n");
}
