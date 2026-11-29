// npm run perf: builds the debug app, runs it under Xvfb and tauri-driver on
// a scratch copy of the user's data, measures tab switches, and checks that
// the real data did not change. See "Performance check" in README.md.
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { availableParallelism, loadavg } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  changedFiles,
  makeScratchCopy,
  pickNote,
  realSources,
  snapshot,
} from "./data.mjs";
import {
  appReady,
  idleFrameInterval,
  installIpcSpy,
  measureSwitch,
  openNote,
  startupFacts,
} from "./page.mjs";
import { formatTable, summarize } from "./stats.mjs";
import { createSession, waitForDriver } from "./webdriver.mjs";

const CLIENT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NATIVE_DRIVER = "/usr/bin/WebKitWebDriver";
const WINDOW_MS = 2000;
const SCREEN = "1920x1080x24";
// One cycle. It ends on Notes, where the next cycle starts.
const CYCLE = ["World", "Notes", "World", "Session", "World", "Notes"];

const USAGE = `Usage: npm run perf -- [options]
  --cycles N      measured cycles after one warm-up cycle (default 5)
  --idle MS       wait between switches (default 3000)
  --binary PATH   use this app binary and skip the build
  --work-dir DIR  folder for the scratch copy and the results
                  (default $HIVE_TMP/perf)
  --out FILE      result JSON (default <work-dir>/results/perf-<time>.json)
  --note PATH     note to open first, relative to the notes folder
                  (default: the largest visible .md note)
  --keep-data     keep the scratch copy`;

function options() {
  const { values } = parseArgs({
    options: {
      cycles: { type: "string", default: "5" },
      idle: { type: "string", default: "3000" },
      binary: { type: "string" },
      "work-dir": { type: "string" },
      out: { type: "string" },
      note: { type: "string" },
      "keep-data": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }
  const cycles = Number(values.cycles);
  const idle = Number(values.idle);
  if (!Number.isInteger(cycles) || cycles < 1) {
    throw new Error("--cycles must be a whole number of 1 or more.");
  }
  if (!Number.isInteger(idle) || idle < 0) {
    throw new Error("--idle must be a whole number of milliseconds.");
  }
  const workDir = values["work-dir"] ?? process.env.HIVE_TMP;
  if (!workDir) {
    throw new Error("Give --work-dir DIR, or set HIVE_TMP.");
  }
  const work = values["work-dir"] ? resolve(workDir) : join(workDir, "perf");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return {
    cycles,
    idle,
    binary: values.binary && resolve(values.binary),
    work,
    out: resolve(values.out ?? join(work, "results", `perf-${stamp}.json`)),
    note: values.note,
    keepData: values["keep-data"],
  };
}

function onPath(name) {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {}
  }
  throw new Error(
    `${name} is not on PATH.${
      name === "tauri-driver"
        ? " Install it: cargo install tauri-driver --version 2.1.0 --locked"
        : ""
    }`,
  );
}

function executable(path, what) {
  try {
    accessSync(path, constants.X_OK);
  } catch {
    throw new Error(`${what} ${path} is missing or not executable.`);
  }
}

function build() {
  console.log(
    "Building the debug app: npm run tauri build -- --debug --no-bundle",
  );
  const result = spawnSync(
    "npm",
    ["run", "tauri", "build", "--", "--debug", "--no-bundle"],
    { cwd: CLIENT, stdio: "inherit" },
  );
  if (result.status !== 0) throw new Error("The app build failed.");
  const target = process.env.CARGO_TARGET_DIR
    ? resolve(CLIENT, process.env.CARGO_TARGET_DIR)
    : join(CLIENT, "src-tauri/target");
  return join(target, "debug/ror-desktop");
}

function git(...args) {
  const result = spawnSync("git", args, { cwd: CLIENT, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.on("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// The processes of a process group, from pgrep.
function groupPids(pgid) {
  const result = spawnSync("pgrep", ["-g", String(pgid)], { encoding: "utf8" });
  return result.stdout.split("\n").filter(Boolean);
}

// xvfb-run starts Xvfb and tauri-driver; tauri-driver starts WebKitWebDriver,
// which starts the app. They all run in one new process group, so one kill
// stops them all, and nothing outside the group is touched.
function startDriver(env, port, nativePort) {
  const child = spawn(
    "xvfb-run",
    [
      "-a",
      "-s",
      `-screen 0 ${SCREEN}`,
      onPath("tauri-driver"),
      "--port",
      String(port),
      "--native-port",
      String(nativePort),
      "--native-driver",
      NATIVE_DRIVER,
    ],
    { env, detached: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  // The last output, printed only when the run fails.
  let output = "";
  const keep = (chunk) => {
    output = (output + chunk).slice(-8000);
  };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  let exited = false;
  child.on("exit", () => {
    exited = true;
  });
  return {
    exited: () => exited,
    output: () => output,
    async stop() {
      const pgid = child.pid;
      for (const signal of ["SIGTERM", "SIGKILL"]) {
        if (groupPids(pgid).length === 0) return;
        try {
          process.kill(-pgid, signal);
        } catch {}
        for (let i = 0; i < 50 && groupPids(pgid).length > 0; i++) {
          await sleep(100);
        }
      }
      const left = groupPids(pgid);
      if (left.length) {
        throw new Error(`Processes still run after SIGKILL: ${left.join(" ")}`);
      }
    },
  };
}

// Fails unless every folder the app reports is in the scratch copy.
function checkAppPaths(facts, scratch, real) {
  if (facts.failure) throw new Error(`Startup check failed: ${facts.failure}`);
  if (!/^(tauri:|http:\/\/tauri\.localhost)/.test(facts.href)) {
    throw new Error(
      `The app page is ${facts.href}, not the embedded frontend.`,
    );
  }
  const paths = {
    notesFolder: facts.notesFolder,
    appData: facts.appData,
    appConfig: facts.appConfig,
  };
  for (const [name, path] of Object.entries(paths)) {
    const inside = (dir) => path === dir || path.startsWith(`${dir}/`);
    if (
      !inside(scratch) ||
      [real.dataDir, real.configDir, real.notesDir].some(inside)
    ) {
      throw new Error(`The app uses the real ${name} ${path}, not the copy.`);
    }
  }
  if (facts.visibility !== "visible" || !facts.frame) {
    throw new Error(
      `The page is ${facts.visibility} and drew ${facts.frame ? "a" : "no"} frame in 1 s.`,
    );
  }
}

async function measure(session, opts, notesDir) {
  const deadline = Date.now() + 30000;
  while (!(await session.run(appReady))) {
    if (Date.now() > deadline)
      throw new Error("The app did not show Notes in 30 s.");
    await sleep(200);
  }
  await sleep(opts.idle);
  await session.run(installIpcSpy);
  const idleFrameMs = await session.runAsync(idleFrameInterval, 1000);
  // A user works with a note open, so World -> Notes rebuilds its editor.
  const pick = pickNote(notesDir, opts.note);
  const opened = await session.runAsync(openNote, pick.path, pick.key);
  if (opened.failure) throw new Error(opened.failure);
  const note = { path: pick.path, size: pick.size, openMs: opened.openMs };
  console.log(
    `Opened note ${note.path} (${note.size} bytes) in ${note.openMs.toFixed(0)} ms`,
  );
  await sleep(opts.idle);
  const samples = [];
  for (let cycle = 0; cycle <= opts.cycles; cycle++) {
    let from = "Notes";
    for (const to of CYCLE) {
      const result = await session.runAsync(
        measureSwitch,
        to,
        WINDOW_MS,
        pick.key,
      );
      const transition = `${from} -> ${to}`;
      if (result.failure) throw new Error(`${transition}: ${result.failure}`);
      if (to === "World" && !result.peopleHeading) {
        throw new Error(
          `${transition}: World does not show People of interest.`,
        );
      }
      if (to === "World" && result.photos.cards === 0) {
        throw new Error(
          `${transition}: World shows no cards. The saved view may be the table.`,
        );
      }
      samples.push({ cycle, warmup: cycle === 0, transition, ...result });
      const photos = result.photos
        ? `, on-screen photos ${result.photos.onScreen.loaded}/${result.photos.onScreen.images}, all settled ${result.photosSettled.loaded}/${result.photosSettled.images}`
        : "";
      console.log(
        `${cycle === 0 ? "warm-up" : `cycle ${cycle}`} ${transition}: ${result.paintMs.toFixed(0)} ms, frame gap ${result.maxFrameGapMs.toFixed(0)} ms, UI stall ${result.maxUiStallMs.toFixed(0)} ms${photos}`,
      );
      await sleep(opts.idle);
      from = to;
    }
  }
  const sessionSample = samples.find((s) => s.headings);
  return { samples, idleFrameMs, note, sessionShows: sessionSample?.headings };
}

async function main() {
  const opts = options();
  const startedAt = new Date().toISOString();
  onPath("xvfb-run");
  onPath("tauri-driver");
  executable(NATIVE_DRIVER, "WebKitWebDriver");
  const binary = opts.binary ?? build();
  executable(binary, "The app binary");

  const real = realSources();
  const before = snapshot(real);
  mkdirSync(opts.work, { recursive: true });
  const scratch = mkdtempSync(join(opts.work, "data-"));
  let driver = null;
  let session = null;
  let failed = false;

  const cleanup = async () => {
    const errors = [];
    if (session) {
      await session.end().catch((e) => errors.push(e.message));
      session = null;
    }
    if (driver) {
      await driver.stop().catch((e) => errors.push(e.message));
      driver = null;
    }
    const changed = changedFiles(before, snapshot(real));
    if (changed.length) {
      errors.push(
        `REAL DATA CHANGED during the run (by this run or another app):\n  ${changed.join("\n  ")}`,
      );
    } else {
      console.log(`Real data unchanged (${Object.keys(before).length} files).`);
    }
    if (opts.keepData) console.log(`Scratch copy kept: ${scratch}`);
    else rmSync(scratch, { recursive: true, force: true });
    return errors;
  };

  // Ctrl+C, a kill or a closed terminal still stops the processes and
  // checks the data.
  const onSignal = async (signal) => {
    console.error(`Stopped by ${signal}.`);
    for (const e of await cleanup()) console.error(e);
    process.exit(1);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  process.once("SIGHUP", onSignal);

  try {
    const copy = makeScratchCopy(real, scratch);
    console.log(`Scratch copy: ${scratch}`);
    const [port, nativePort] = [await freePort(), await freePort()];
    const env = {
      ...process.env,
      XDG_DATA_HOME: copy.xdgData,
      XDG_CONFIG_HOME: copy.xdgConfig,
    };
    driver = startDriver(env, port, nativePort);
    const base = `http://127.0.0.1:${port}`;
    await waitForDriver(base, 15000, driver.exited);
    session = await createSession(base, binary);
    const facts = await session.runAsync(startupFacts);
    checkAppPaths(facts, scratch, real);
    console.log(`The app uses the copy: notes folder ${facts.notesFolder}`);

    // Other programs slow the app down, so the load goes in the result.
    const loadStart = loadavg()[0];
    const { samples, idleFrameMs, note, sessionShows } = await measure(
      session,
      opts,
      copy.notes,
    );
    const loadEnd = loadavg()[0];
    const summary = summarize(samples);
    const result = {
      startedAt,
      binary,
      binaryModified: statSync(binary).mtime.toISOString(),
      checkout: opts.binary
        ? null
        : {
            commit: git("rev-parse", "HEAD"),
            branch: git("rev-parse", "--abbrev-ref", "HEAD"),
            dirty: Boolean(git("status", "--porcelain")),
          },
      options: { cycles: opts.cycles, idleMs: opts.idle, windowMs: WINDOW_MS },
      environment: {
        display: `Xvfb ${SCREEN}`,
        href: facts.href,
        idleFrameMs,
        note,
        sessionShows,
        cpus: availableParallelism(),
        loadAverage1m: { start: loadStart, end: loadEnd },
      },
      summary,
      samples,
    };
    mkdirSync(dirname(opts.out), { recursive: true });
    writeFileSync(opts.out, `${JSON.stringify(result, null, 2)}\n`);
    console.log(`\nIdle frame interval: ${idleFrameMs?.toFixed(1)} ms`);
    console.log(
      `Load average (1 min) at start and end: ${loadStart.toFixed(1)}, ${loadEnd.toFixed(1)} on ${availableParallelism()} CPUs`,
    );
    console.log(`Session shows: ${sessionShows?.join(" / ")}`);
    console.log(formatTable(summary));
    console.log(`\nResults: ${opts.out}`);
  } catch (e) {
    failed = true;
    console.error(`\nperf failed: ${e.message}`);
    if (driver)
      console.error(`tauri-driver output (last part):\n${driver.output()}`);
  }
  const errors = await cleanup();
  for (const e of errors) console.error(e);
  if (failed || errors.length) process.exit(1);
}

main().catch((e) => {
  console.error(`perf failed: ${e.message}`);
  process.exit(1);
});
