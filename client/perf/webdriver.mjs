// A small W3C WebDriver client over Node's fetch.

async function request(base, method, path, body, timeoutMs) {
  let response;
  let json;
  try {
    response = await fetch(`${base}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    json = await response.json();
  } catch (e) {
    const why = e.name === "TimeoutError" ? `no answer in ${timeoutMs} ms` : e;
    throw new Error(`WebDriver ${method} ${path}: ${why}`);
  }
  if (!response.ok || json.value?.error) {
    throw new Error(
      `WebDriver ${method} ${path}: ${json.value?.error}: ${json.value?.message}`,
    );
  }
  return json.value;
}

// Waits until the driver on `base` answers /status.
export async function waitForDriver(base, timeoutMs, exited) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (exited()) throw new Error("tauri-driver exited at start.");
    try {
      await request(base, "GET", "/status", undefined, 1000);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  throw new Error(`tauri-driver did not answer on ${base} in ${timeoutMs} ms.`);
}

// Starts the app and returns a session.
export async function createSession(base, application) {
  let value;
  try {
    value = await request(
      base,
      "POST",
      "/session",
      {
        capabilities: { alwaysMatch: { "tauri:options": { application } } },
      },
      60000,
    );
  } catch (e) {
    throw new Error(`The app ${application} did not start. ${e.message}`);
  }
  const path = `/session/${value.sessionId}`;
  const call = (method, sub, body, timeoutMs = 90000) =>
    request(base, method, `${path}${sub}`, body, timeoutMs);
  // The script source calls `fn` with the arguments; async scripts get the
  // WebDriver callback as the last argument.
  const source = (fn) => `return (${fn}).apply(null, arguments);`;
  await call("POST", "/timeouts", { script: 60000 });
  return {
    run: (fn, ...args) =>
      call("POST", "/execute/sync", { script: source(fn), args }),
    runAsync: (fn, ...args) =>
      call("POST", "/execute/async", { script: source(fn), args }),
    end: () => call("DELETE", "", undefined, 10000),
  };
}
