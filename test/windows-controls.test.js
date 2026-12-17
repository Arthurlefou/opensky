const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { spawnSync } = require("node:child_process");
const { createAdapter } = require("../app/controls/windows");

const window = "a".repeat(64);
const control = {
  id: "b".repeat(64),
  role: "button",
  name: "Save '日本語' $(example)",
  x: -279.5,
  y: 50,
  width: 101,
  height: 37,
};
const target = { window, control };
const snapshot = { window, controls: [control] };

// No UI Automation calls. The test drives both sides of the helper handshake.
function bridge() {
  const child = new EventEmitter();
  child.exitCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.lines = [];
  child.stdin.on("data", (chunk) => child.lines.push(chunk.toString().trim()));
  child.kill = () => {
    child.killed = true;
  };
  child.close = (code = 0) => {
    child.exitCode = code;
    child.emit("close", code);
  };
  child.send = (value) => {
    const bytes = Buffer.from(JSON.stringify(value) + "\r\n");
    const split = Math.max(1, bytes.indexOf("日") + 1);
    child.stdout.write(bytes.subarray(0, split));
    child.stdout.write(bytes.subarray(split));
  };
  child.adapter = createAdapter((file, args, options) => {
    child.command = { file, args, options };
    return child;
  });
  return child;
}

// The resident helper for snapshot and matches: it says "ready", then answers
// numbered lines. Each spawn returns a new child.
function resident(t) {
  const children = [];
  const adapter = createAdapter((file, args, options) => {
    const child = new EventEmitter();
    child.command = { file, args, options };
    child.exitCode = null;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.lines = [];
    child.stdin.on("data", (chunk) =>
      child.lines.push(...chunk.toString().split("\n").filter(Boolean)),
    );
    child.kill = () => {
      child.killed = true;
      child.exitCode = 1;
      child.emit("exit", 1);
      child.emit("close", 1);
    };
    child.ready = () => child.stdout.write("ready\r\n");
    child.send = (id, value) => {
      const bytes = Buffer.from(id + " " + JSON.stringify(value) + "\r\n");
      const split = Math.max(1, bytes.indexOf("日") + 1);
      child.stdout.write(bytes.subarray(0, split));
      child.stdout.write(bytes.subarray(split));
    };
    children.push(child);
    return child;
  });
  t.after(() => adapter.dispose());
  return {
    adapter,
    children,
    get child() {
      return children.at(-1);
    },
  };
}

test("Windows returns only visible control metadata and filters sensitive labels", async (t) => {
  const helper = resident(t);
  const result = helper.adapter.snapshot();
  const child = helper.child;
  const { file, args, options } = child.command;
  assert.match(file, /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
  assert.equal(options.windowsHide, true);
  assert.equal(options.shell, false);
  assert.ok(args.includes("-NoProfile"));
  assert.ok(args.includes("-NonInteractive"));
  assert.ok(!args.at(-1).includes("Add-Type -AssemblyName"));
  assert.match(options.env.PSModulePath, /WindowsPowerShell\\v1\.0\\Modules$/i);
  assert.equal(options.env.OPENAI_API_KEY, undefined);
  assert.equal(options.env.OPENSKY_CUSTOM_API_KEY, undefined);
  assert.ok(!args.join(" ").includes(control.name));
  assert.deepEqual(child.lines, []);
  child.ready();
  assert.deepEqual(child.lines, [JSON.stringify({ id: 1, self: process.pid })]);
  child.send(1, {
    window,
    title: "Window title",
    controls: [
      { ...control, value: "private", help: "unneeded" },
      { ...control, role: "edit" },
      { ...control, name: "Password" },
      { ...control, name: "token: 123456" },
      { ...control, name: "person@example.com" },
      { ...control, name: "A".repeat(80) },
      { ...control, width: 0 },
      { ...control, x: "0" },
      { ...control, id: "" },
    ],
  });
  assert.deepEqual(await result, { ...snapshot, bounds: null });
});

test("snapshot keeps valid window bounds", async (t) => {
  const bounds = { x: 211, y: 150, width: 1378, height: 989 };
  const helper = resident(t);
  const result = helper.adapter.snapshot();
  helper.child.ready();
  helper.child.send(1, {
    ...snapshot,
    bounds: { ...bounds, extra: "dropped" },
  });
  assert.deepEqual(await result, { ...snapshot, bounds });
});

test("snapshot drops invalid bounds but keeps controls", async (t) => {
  const good = { x: 211, y: 150, width: 1378, height: 989 };
  for (const bounds of [
    { ...good, width: 0 },
    { ...good, height: -3 },
    { ...good, x: "NaN" },
    { ...good, y: null },
    { ...good, x: 2_000_000 },
    { ...good, width: -1_000_001 },
    "box",
    [],
  ]) {
    const helper = resident(t);
    const result = helper.adapter.snapshot();
    helper.child.ready();
    helper.child.send(1, { ...snapshot, bounds });
    assert.deepEqual(await result, { ...snapshot, bounds: null });
  }
});

test("Windows compares the entire control before acknowledging a press", async (t) => {
  {
    const helper = resident(t);
    const result = helper.adapter.matches({
      ...target,
      check: async () => true,
    });
    const reader = helper.child;
    reader.ready();
    assert.deepEqual(reader.lines.map(JSON.parse), [
      { id: 1, self: process.pid, window, x: -229, y: 68 },
    ]);
    assert.ok(!reader.command.args.join(" ").includes(control.name));
    reader.send(1, snapshot);
    assert.equal(reader.lines.length, 1);
    assert.equal(await result, true);
  }
  const child = bridge();
  const result = child.adapter.press({
    ...target,
    check: async () => true,
  });
  assert.deepEqual(child.lines.map(JSON.parse), [
    { self: process.pid, window, x: -229, y: 68, press: true },
  ]);
  assert.ok(!child.command.args.join(" ").includes(control.name));
  child.send(snapshot);
  assert.equal(child.lines.length, 1);
  await new Promise(setImmediate);
  assert.deepEqual(child.lines.slice(1), ["invoke"]);
  child.send(true);
  child.close();
  assert.equal(await result, true);
});

test("Windows matches only the same control in the same window", async (t) => {
  const helper = resident(t);
  helper.adapter.warm();
  helper.child.ready();
  const responses = [
    { ...snapshot, window: "f".repeat(64) },
    { window, controls: [] },
    { window, controls: [control, control] },
    ...[
      { id: "c".repeat(64) },
      { role: "link" },
      { name: "Save" },
      { x: 0 },
      { y: 0 },
      { width: 2 },
      { height: 2 },
    ].map((change) => ({ window, controls: [{ ...control, ...change }] })),
  ];
  for (const [index, response] of responses.entries()) {
    const result = helper.adapter.matches(target);
    helper.child.send(index + 1, response);
    assert.equal(await result, false);
  }
  assert.equal(helper.children.length, 1);
});

test("Windows rejects stale, missing and ambiguous hits before invoking", async () => {
  for (const response of [
    { ...snapshot, window: "f".repeat(64) },
    { window, controls: [] },
    { window, controls: [control, control] },
    ...[
      { id: "c".repeat(64) },
      { role: "link" },
      { name: "Save" },
      { x: 0 },
      { y: 0 },
      { width: 2 },
      { height: 2 },
    ].map((change) => ({ window, controls: [{ ...control, ...change }] })),
  ]) {
    const child = bridge();
    const result = child.adapter.press(target);
    child.send(response);
    child.close();
    assert.equal(await result, false);
    assert.equal(child.lines.length, 1);
  }
});

test("Windows never presses non-buttons or retries an uncertain invocation", async () => {
  for (const role of [
    "link",
    "tab",
    "menuitem",
    "radio",
    "switch",
    "checkbox",
    "edit",
  ]) {
    const child = bridge();
    assert.equal(
      await child.adapter.press({ window, control: { ...control, role } }),
      false,
    );
    assert.equal(child.command, undefined);
  }
  for (const [reply, code] of [
    [false, 0],
    ["true", 0],
    [true, 1],
    [undefined, 0],
  ]) {
    const child = bridge();
    const result = child.adapter.press(target);
    child.send(snapshot);
    if (reply !== undefined) child.send(reply);
    child.close(code);
    assert.equal(await result, false);
    assert.deepEqual(child.lines.slice(1), ["invoke"]);
  }
});

test("Windows suppresses malformed, oversized and duplicate snapshots", async (t) => {
  for (const [payload, killed] of [
    ["no JSON", true],
    ["x".repeat(98_305), true],
    [JSON.stringify({ window, controls: [control, control] }), false],
    [JSON.stringify({ window, controls: Array(97).fill(null) }), false],
  ]) {
    const helper = resident(t);
    const result = helper.adapter.snapshot();
    const child = helper.child;
    child.ready();
    child.stdout.write("1 " + payload + "\n");
    assert.equal(await result, null);
    assert.equal(child.killed === true, killed);
  }
});

test("Windows kills a cancelled probe and ignores late data", async () => {
  const child = bridge();
  const controller = new AbortController();
  const result = child.adapter.press({ ...target, signal: controller.signal });
  controller.abort();
  child.send(snapshot);
  assert.equal(await result, false);
  assert.equal(child.killed, true);
  assert.equal(child.lines.length, 1);
  const fresh = bridge();
  assert.equal(
    await fresh.adapter.snapshot({ signal: controller.signal }),
    null,
  );
  assert.equal(fresh.command, undefined);
});

test("Windows bounds unresponsive helpers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const helper = resident(t);
  helper.adapter.warm();
  const child = helper.child;
  child.ready();
  const result = helper.adapter.matches(target);
  t.mock.timers.tick(1999);
  assert.equal(child.killed, true);
  assert.equal(await result, false);
  assert.equal(helper.children.length, 2);
});

// Send a real newline-delimited request. Stop just before the first desktop
// call so the test exercises the compiler and both directions of the pipe
// even on a runner with no active foreground window.
test(
  "Windows compiles the fixed UIA script offline",
  { skip: process.platform !== "win32" },
  async () => {
    const child = bridge();
    const pending = child.adapter.press(target);
    child.close(1);
    await pending;
    const { file, args, options } = child.command;
    const line = child.lines[0];
    const source = args.at(-1);
    const firstDesktopCall = "$view = [ActiveWindow]::new($request.self)";
    assert.ok(source.includes(firstDesktopCall));
    const probe = source
      .replace(
        "$wpf =",
        "[Console]::Error.WriteLine('loading assemblies')\n$wpf =",
      )
      .replace(
        "Import-Module -Name",
        "[Console]::Error.WriteLine('loading utility module')\nImport-Module -Name",
      )
      .replace(
        "Add-Type -ReferencedAssemblies",
        "[Console]::Error.WriteLine('compiling')\nAdd-Type -ReferencedAssemblies",
      )
      .replace(
        "$line = [Console]::ReadLine()",
        "[Console]::Error.WriteLine('reading input')\n$line = [Console]::ReadLine()",
      )
      .replace(
        firstDesktopCall,
        `$writer.WriteLine([ActiveWindow].Name + ':' + $request.self)
exit 0`,
      );
    const result = spawnSync(file, [...args.slice(0, -1), probe], {
      ...options,
      stdio: "pipe",
      input: line + "\n",
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(
      result.status,
      0,
      [result.error?.code, result.stderr, result.stdout]
        .filter(Boolean)
        .join("\n"),
    );
    assert.equal(result.stdout.trim(), "ActiveWindow:" + process.pid);
  },
);

test("Windows checks for takeover after startup and before invocation", async () => {
  const child = bridge();
  let checks = 0;
  const result = child.adapter.press({
    ...target,
    async check() {
      checks++;
      throw Error("User moved the pointer");
    },
  });
  assert.equal(checks, 0);
  child.send(snapshot);
  assert.equal(await result, false);
  assert.equal(checks, 1);
  assert.equal(child.lines.length, 1);
});

test("Windows cannot proceed after cancellation during an async check", async () => {
  const child = bridge();
  const controller = new AbortController();
  const { promise, resolve } = Promise.withResolvers();
  const result = child.adapter.press({
    ...target,
    signal: controller.signal,
    check: () => promise,
  });
  child.send(snapshot);
  assert.equal(child.lines.length, 1);
  controller.abort();
  resolve(true);
  assert.equal(await result, false);
  assert.equal(child.lines.length, 1);
});
