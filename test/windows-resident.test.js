const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { PassThrough } = require("node:stream");
const { spawnSync } = require("node:child_process");
const { compileFunction } = require("node:vm");
const { createAdapter } = require("../app/controls/windows");
const { Access } = require("../app/controls/platform");

const window = "a".repeat(64);
const control = {
  id: "b".repeat(64),
  role: "button",
  name: "Save",
  x: 100,
  y: 50,
  width: 80,
  height: 30,
};
const target = { window, control };
const snapshot = { window, controls: [control] };
const read = { ...snapshot, bounds: null };
const empty = { window, controls: [], bounds: null };
const self = process.pid;
const tick = () => new Promise(setImmediate);
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
// The per-call press script as of 0c3c4c0. Task 9 must not change it.
const pressScript =
  "e2b6c7b3a6ae99134c88941ede39ca9f9ff4f496cd2320eaf24bc612c664106f";
const allowlist = [
  "APPDATA",
  "ComSpec",
  "LOCALAPPDATA",
  "PATH",
  "PSModulePath",
  "ProgramData",
  "ProgramFiles",
  "SystemRoot",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "WINDIR",
];

// Fake helpers: each spawn returns a new child. Nothing calls UI Automation.
function helpers(t) {
  const children = [];
  const adapter = createAdapter((file, args, options) => {
    const child = new EventEmitter();
    child.command = { file, args, options };
    child.resident = args.at(-1).includes("$writer.WriteLine('ready')");
    child.exitCode = null;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.lines = [];
    child.stdin.on("data", (chunk) =>
      child.lines.push(...chunk.toString().split("\n").filter(Boolean)),
    );
    child.stdin.on("finish", () => (child.ended = true));
    child.exit = (code = 1) => {
      if (child.exitCode !== null) return;
      child.exitCode = code;
      child.emit("exit", code);
      child.emit("close", code);
    };
    child.kill = () => {
      child.killed = true;
      child.exit(1);
    };
    child.ready = () => child.stdout.write("ready\r\n");
    child.reply = (id, value) =>
      child.stdout.write(id + " " + JSON.stringify(value) + "\r\n");
    child.raw = (text) => child.stdout.write(text);
    child.requests = () => child.lines.map((line) => JSON.parse(line));
    children.push(child);
    return child;
  });
  t?.after(() => adapter.dispose());
  return { adapter, children };
}

test("one helper serves several reads and compiles once", async (t) => {
  const { adapter, children } = helpers(t);
  const first = adapter.snapshot();
  assert.equal(children.length, 1);
  const [child] = children;
  assert.equal(child.resident, true);
  assert.deepEqual(child.lines, []);
  child.ready();
  assert.deepEqual(child.requests(), [{ id: 1, self }]);
  child.reply(1, snapshot);
  assert.deepEqual(await first, read);
  for (const id of [2, 3]) {
    const pending = adapter.snapshot();
    assert.deepEqual(child.requests().at(-1), { id, self });
    child.reply(id, { window, controls: [] });
    assert.deepEqual(await pending, empty);
  }
  assert.equal(children.length, 1);
  assert.equal(child.killed, undefined);
});

test("warm starts the helper without reading anything", (t) => {
  const { adapter, children } = helpers(t);
  adapter.warm();
  adapter.warm();
  assert.equal(children.length, 1);
  children[0].ready();
  adapter.warm();
  assert.equal(children.length, 1);
  assert.deepEqual(children[0].lines, []);
});

test("requests carry only an id, a pid, a window token and a point", async (t) => {
  const { adapter, children } = helpers(t);
  adapter.warm();
  const [child] = children;
  child.ready();
  const pending = adapter.matches({ ...target, check: async () => true });
  assert.deepEqual(child.requests(), [{ id: 1, self, window, x: 140, y: 65 }]);
  assert.ok(!child.lines[0].includes(control.name));
  assert.ok(!child.lines[0].includes("press"));
  child.reply(1, snapshot);
  assert.equal(await pending, true);
});

test("reads wait for ready and never reach the helper after they expire", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { adapter, children } = helpers(t);
  let settled = false;
  const pending = adapter.snapshot().finally(() => (settled = true));
  t.mock.timers.tick(1849);
  await tick();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  assert.equal(await pending, null);
  const [child] = children;
  assert.equal(child.killed, undefined);
  child.ready();
  assert.deepEqual(child.lines, []);
});

test("a starting helper is stopped only by the startup limit", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { adapter, children } = helpers(t);
  adapter.warm();
  t.mock.timers.tick(14_999);
  assert.equal(children[0].killed, undefined);
  t.mock.timers.tick(1);
  assert.equal(children[0].killed, true);
  // It counts as a failure. The first one restarts at once.
  assert.equal(children.length, 2);
});

test("a read still running at its deadline kills the helper and a fresh one starts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { adapter, children } = helpers(t);
  adapter.warm();
  children[0].ready();
  const pending = adapter.matches(target);
  assert.equal(children[0].lines.length, 1);
  t.mock.timers.tick(1850);
  assert.equal(await pending, false);
  assert.equal(children[0].killed, true);
  assert.equal(children.length, 2);
  assert.equal(children[1].resident, true);
});

test("stop while busy kills the helper, returns at once and restarts in the background", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { adapter, children } = helpers(t);
  adapter.warm();
  const [old] = children;
  old.ready();
  const controller = new AbortController();
  const pending = adapter.snapshot({ signal: controller.signal });
  assert.equal(old.lines.length, 1);
  controller.abort();
  // No timer has run: the abort alone ends the read.
  assert.equal(await pending, null);
  assert.equal(old.killed, true);
  assert.equal(children.length, 2);
  const fresh = children[1];
  assert.equal(fresh.resident, true);
  fresh.ready();
  const next = adapter.snapshot();
  assert.deepEqual(fresh.requests(), [{ id: 2, self }]);
  fresh.reply(2, snapshot);
  assert.deepEqual(await next, read);
});

test("cancelling a queued request does not kill", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { adapter, children } = helpers(t);
  const controller = new AbortController();
  const pending = adapter.snapshot({ signal: controller.signal });
  const [child] = children;
  controller.abort();
  assert.equal(await pending, null);
  assert.equal(child.killed, undefined);
  child.ready();
  assert.deepEqual(child.lines, []);
  assert.equal(children.length, 1);
});

test("an idle Access.close() leaves the helper running", async (t) => {
  const { adapter, children } = helpers(t);
  assert.equal("close" in adapter, false);
  const access = new Access(adapter, 2000);
  access.warm();
  const [child] = children;
  child.ready();
  const pending = access.run("snapshot");
  child.reply(1, snapshot);
  assert.deepEqual(await pending, read);
  access.close();
  assert.equal(child.killed, undefined);
  assert.equal(children.length, 1);
});

test("a busy Access.close() kills the helper", async (t) => {
  const { adapter, children } = helpers(t);
  const access = new Access(adapter, 2000);
  access.warm();
  const [child] = children;
  child.ready();
  const pending = access.run("snapshot");
  assert.equal(child.lines.length, 1);
  access.close();
  assert.equal(await pending, null);
  assert.equal(child.killed, true);
  assert.equal(children.length, 2);
});

test("a killed helper's late output and events never touch the new helper", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { adapter, children } = helpers(t);
  adapter.warm();
  const [old] = children;
  old.ready();
  const controller = new AbortController();
  const first = adapter.snapshot({ signal: controller.signal });
  controller.abort();
  assert.equal(await first, null);
  const fresh = children[1];
  fresh.ready();
  const second = adapter.snapshot();
  assert.deepEqual(fresh.requests(), [{ id: 2, self }]);
  // Late output from the old process, even with the id now in use.
  old.reply(2, snapshot);
  old.raw("garbage\n");
  old.emit("error", Error("late"));
  old.emit("exit", 0);
  old.emit("close", 0);
  old.stdin.emit("error", Error("EPIPE"));
  fresh.reply(2, { window, controls: [] });
  assert.deepEqual(await second, empty);
  assert.equal(fresh.killed, undefined);
  assert.equal(children.length, 2);
  // Nothing was counted: a failure now is still the first one.
  fresh.exit(1);
  assert.equal(children.length, 3);
});

test("a wrong id is a protocol error even on a live helper", async (t) => {
  const { adapter, children } = helpers(t);
  adapter.warm();
  const [child] = children;
  child.ready();
  const first = adapter.snapshot();
  child.reply(1, snapshot);
  assert.deepEqual(await first, read);
  const second = adapter.snapshot();
  child.reply(1, snapshot);
  assert.equal(await second, null);
  assert.equal(child.killed, true);
});

// Like the per-call helper: an error while checking a reply fails the read and
// ends the helper. It must never escape the stdout handler.
test("an error while checking a reply fails the read and ends the helper", async (t) => {
  const { adapter, children } = helpers(t);
  adapter.warm();
  const [child] = children;
  child.ready();
  let reads = 0;
  const signal = {
    get aborted() {
      if (++reads > 1) throw Error("synthetic");
      return false;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  const pending = adapter.matches({ ...target, signal });
  assert.equal(child.lines.length, 1);
  child.reply(1, snapshot);
  assert.equal(await pending, false);
  assert.equal(child.killed, true);
});

test("lines are split on newline with one carriage return removed", async (t) => {
  {
    const { adapter, children } = helpers(t);
    const pending = adapter.snapshot();
    const [child] = children;
    child.raw("rea");
    child.raw("dy\r");
    assert.deepEqual(child.lines, []);
    child.raw("\n");
    assert.equal(child.lines.length, 1);
    const text = "1 " + JSON.stringify(snapshot) + "\r\n";
    child.raw(text.slice(0, 7));
    child.raw(text.slice(7));
    assert.deepEqual(await pending, read);
    assert.equal(child.killed, undefined);
  }
  {
    // The first line answers. The extra line has no request: protocol error.
    const { adapter, children } = helpers(t);
    const pending = adapter.snapshot();
    const [child] = children;
    child.ready();
    child.raw("1 " + JSON.stringify(snapshot) + "\r\n1 null\r\n");
    assert.deepEqual(await pending, read);
    assert.equal(child.killed, true);
  }
  {
    const { adapter, children } = helpers(t);
    adapter.warm();
    children[0].raw("ready\r\r\n");
    assert.equal(children[0].killed, true);
  }
});

test("unsolicited, mismatched or oversized lines kill the helper", async (t) => {
  const long = "x".repeat(96 * 1024 + 1);
  for (const [stage, text] of [
    ["starting", "hello\n"],
    ["starting", long],
    ["idle", "1 null\n"],
    ["busy", "ready\n"],
    ["busy", "x1 null\n"],
    ["busy", "01 null\n"],
    ["busy", "1\n"],
    ["busy", "1 {oops\n"],
    ["busy", "2 null\n"],
    ["busy", "1 " + long + "\n"],
    ["busy", "1 " + long],
  ]) {
    const { adapter, children } = helpers(t);
    adapter.warm();
    const [child] = children;
    if (stage !== "starting") child.ready();
    const pending = stage === "busy" && adapter.snapshot();
    child.raw(text);
    assert.equal(child.killed, true, stage + ": " + text.slice(0, 12));
    if (pending) assert.equal(await pending, null);
  }
});

test("the first failure restarts at once; later ones wait for the next warm or read", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { adapter, children } = helpers(t);
  adapter.warm();
  children[0].exit(1);
  assert.equal(children.length, 2, "the first failure restarts at once");
  children[1].exit(1);
  assert.equal(await adapter.snapshot(), null);
  assert.equal(children.length, 2, "no read starts a helper while it rests");
  t.mock.timers.tick(999);
  adapter.warm();
  assert.equal(children.length, 2);
  t.mock.timers.tick(1);
  assert.equal(children.length, 2, "no timer restarts the helper");
  adapter.warm();
  assert.equal(children.length, 3);
  children[2].exit(1);
  t.mock.timers.tick(4999);
  assert.equal(await adapter.matches(target), false);
  assert.equal(children.length, 3);
  t.mock.timers.tick(1);
  const pending = adapter.snapshot();
  assert.equal(children.length, 4, "a read starts it after the wait");
  children[3].ready();
  const [{ id }] = children[3].requests();
  children[3].reply(id, snapshot);
  assert.deepEqual(await pending, read);
  // A good reply clears the count.
  children[3].exit(1);
  assert.equal(children.length, 5);
});

test("later failures wait 1, 5, 30 and then 60 seconds", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { adapter, children } = helpers(t);
  adapter.warm();
  children[0].exit(1);
  for (const wait of [1000, 5000, 30_000, 60_000, 60_000]) {
    children.at(-1).exit(1);
    const count = children.length;
    t.mock.timers.tick(wait - 1);
    adapter.warm();
    assert.equal(children.length, count, "still resting before " + wait);
    t.mock.timers.tick(1);
    adapter.warm();
    assert.equal(children.length, count + 1, "started after " + wait);
  }
});

test("timeout and cancel kills restart at once and are not failures", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { adapter, children } = helpers(t);
  adapter.warm();
  children[0].ready();
  const slow = adapter.snapshot();
  t.mock.timers.tick(1850);
  assert.equal(await slow, null);
  assert.equal(children.length, 2);
  children[1].ready();
  const controller = new AbortController();
  const stopped = adapter.snapshot({ signal: controller.signal });
  controller.abort();
  assert.equal(await stopped, null);
  assert.equal(children.length, 3);
  // Still the first counted failure, so it restarts at once.
  children[2].exit(1);
  assert.equal(children.length, 4);
});

test("exit before ready counts as a failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { adapter, children } = helpers(t);
  const pending = adapter.snapshot();
  // For example, the compiler failed. The read waits for the restart.
  children[0].exit(1);
  assert.equal(children.length, 2);
  // The second failure rests, so the waiting read fails now.
  children[1].exit(1);
  assert.equal(await pending, null);
  assert.equal(children.length, 2);
});

test("dispose is idempotent and stops everything", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { adapter, children } = helpers(t);
  adapter.warm();
  const [child] = children;
  child.ready();
  const busy = adapter.snapshot();
  const queued = adapter.matches(target);
  adapter.dispose();
  assert.equal(await busy, null);
  assert.equal(await queued, false);
  await tick();
  assert.equal(child.ended, true);
  assert.equal(child.killed, true);
  adapter.dispose();
  adapter.warm();
  assert.equal(await adapter.snapshot(), null);
  assert.equal(await adapter.matches(target), false);
  assert.equal(children.length, 1);
});

test("the resident helper gets only the allowlisted environment", (t) => {
  process.env.OPENSKY_SYNTHETIC_API_KEY = "synthetic";
  t.after(() => delete process.env.OPENSKY_SYNTHETIC_API_KEY);
  const { adapter, children } = helpers(t);
  adapter.warm();
  const { file, args, options } = children[0].command;
  assert.match(file, /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
  assert.deepEqual(args.slice(0, -1), [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-Mta",
    "-Command",
  ]);
  assert.equal(options.shell, false);
  assert.equal(options.windowsHide, true);
  assert.deepEqual(options.stdio, ["pipe", "pipe", "ignore"]);
  assert.deepEqual(Object.keys(options.env).sort(), allowlist.sort());
  assert.match(options.env.PSModulePath, /WindowsPowerShell\\v1\.0\\Modules$/i);
});

test("the resident script shares the exact C# and never presses", (t) => {
  const { adapter, children } = helpers(t);
  adapter.warm();
  adapter.press(target);
  const [resident, press] = children;
  assert.equal(resident.resident, true);
  assert.equal(press.resident, false);
  const original = press.command.args.at(-1);
  assert.equal(sha256(original), pressScript);
  const end = original.indexOf("\n'@\n") + 4;
  assert.ok(end > 4);
  const source = resident.command.args.at(-1);
  assert.equal(source.slice(0, end), original.slice(0, end));
  const loop = source.slice(end);
  assert.ok(loop.startsWith("$writer.WriteLine('ready')\n"));
  assert.ok(!loop.includes("Press("));
  assert.ok(!loop.includes("invoke"));
  assert.ok(loop.includes("$null = $view.Walk()"));
  assert.ok(loop.includes("$null = $view.Probe($request.x, $request.y)"));
  press.exit(1);
});

test("press still opens its own helper with the unchanged script", async (t) => {
  const { adapter, children } = helpers(t);
  adapter.warm();
  const [resident] = children;
  resident.ready();
  const pending = adapter.press({ ...target, check: async () => true });
  const press = children[1];
  assert.equal(press.resident, false);
  assert.equal(sha256(press.command.args.at(-1)), pressScript);
  assert.deepEqual(press.requests(), [
    { self, window, x: 140, y: 65, press: true },
  ]);
  press.raw(JSON.stringify(snapshot) + "\r\n");
  await tick();
  assert.deepEqual(press.lines.slice(1), ["invoke"]);
  press.raw("true\r\n");
  press.exit(0);
  assert.equal(await pending, true);
  assert.deepEqual(resident.lines, []);
});

test("a busy resident helper does not block press", async (t) => {
  const { adapter, children } = helpers(t);
  adapter.warm();
  const [resident] = children;
  resident.ready();
  const reading = adapter.snapshot();
  assert.equal(resident.lines.length, 1);
  const pressing = adapter.press({ ...target, check: async () => true });
  const press = children[1];
  press.raw(JSON.stringify(snapshot) + "\r\n");
  await tick();
  press.raw("true\r\n");
  press.exit(0);
  assert.equal(await pressing, true);
  assert.equal(resident.lines.length, 1);
  resident.reply(1, snapshot);
  assert.deepEqual(await reading, read);
});

// Run the real resident script without touching the desktop: the only call
// that reads a window is replaced, so every request answers null.
test(
  "the resident script compiles once and answers numbered requests offline",
  { skip: process.platform !== "win32" },
  (t) => {
    const { adapter, children } = helpers(t);
    adapter.warm();
    const { file, args, options } = children[0].command;
    const source = args.at(-1);
    const firstDesktopCall = "$view = [ActiveWindow]::new($request.self)";
    assert.equal(source.split(firstDesktopCall).length, 2);
    const offline = source.replace(firstDesktopCall, "throw 'offline'");
    assert.ok(!offline.includes(firstDesktopCall));
    assert.ok(!offline.includes("[ActiveWindow]::new("));
    const input = [
      { id: 1, self },
      { id: 2, self, window, x: 1, y: 2 },
      { id: 3, self },
      { id: 4, self, press: true },
    ]
      .map((request) => JSON.stringify(request) + "\n")
      .join("");
    const result = spawnSync(file, [...args.slice(0, -1), offline], {
      ...options,
      stdio: "pipe",
      input,
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(
      result.status,
      0,
      [result.error?.code, result.stderr].filter(Boolean).join("\n"),
    );
    assert.equal(
      result.stdout.replaceAll("\r\n", "\n"),
      "ready\n1 null\n2 null\n3 null\n4 null\n",
    );
  },
);

// Load main.js with fakes, like keyboard-approval.test.js, to check where the
// resident helper starts and stops.
function bootMain(access) {
  const ipcMain = new EventEmitter();
  ipcMain.handle = () => {};
  const driver = {
    typing: () => false,
    move() {},
    click() {},
    press() {},
    type() {},
    active: () => "editor",
  };
  const mocks = {
    electron: {
      app: { requestSingleInstanceLock: () => false, quit() {}, on() {} },
      ipcMain,
      globalShortcut: { unregister() {}, unregisterAll() {} },
      screen: {
        getPrimaryDisplay: () => ({
          bounds: { x: 0, y: 0, width: 1000, height: 1000 },
        }),
        getCursorScreenPoint: () => ({ x: 0, y: 0 }),
        dipToScreenPoint: (point) => point,
      },
    },
    "./native": driver,
    "./linux": { linux: () => driver },
    "./updates": {
      Updates: class {
        schedule() {}
      },
    },
    "./controls/platform": { platformAccess: () => access },
    "./controls/review": {
      reviewing: () => false,
      patchMatches: (a, b) => a === b,
      approve: async () => false,
    },
    "node:timers/promises": { setTimeout: async () => {} },
  };
  const filename = require.resolve("../app/main");
  const load = createRequire(filename);
  const boot = compileFunction(
    readFileSync(filename, "utf8") +
      `\nbar = { isDestroyed: () => false, isFocused: () => true, show() {}, focus() {}, webContents: { send() {} } };
      visibility = { park: () => false, restore() {} };
      return { show, cleanup };`,
    ["require", "process"],
    { filename },
  );
  return boot((name) => mocks[name] ?? load(name), {
    platform: "win32",
    env: {},
    argv: [],
  });
}

test("showing the bar warms the control reader and cleanup disposes it", async () => {
  const calls = [];
  const main = bootMain({
    close() {},
    warm: () => calls.push("warm"),
    dispose: () => calls.push("dispose"),
  });
  await main.show();
  assert.deepEqual(calls, ["warm"]);
  // Both the bar's closed event and will-quit run cleanup.
  main.cleanup();
  main.cleanup();
  assert.deepEqual(calls, ["warm", "dispose", "dispose"]);
  // Access objects without these methods still work.
  const plain = bootMain({ close() {} });
  await plain.show();
  plain.cleanup();
});
