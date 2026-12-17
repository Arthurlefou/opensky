const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { EventEmitter } = require("node:events");
const { saveConfig, readKey, credentials } = require("../app/providers");
const { JevRouter } = require("../app/jev");
const { translate } = require("../app/i18n");

// Only synthetic keys, fake key storage and fake drivers. Every call passes
// its own environment and platform, so the real environment is never read.
const storage = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(text),
  decryptString: (buffer) => buffer.toString(),
};
const secret = Buffer.from("sk-or-synthetic").toString("base64");
const model = "google/gemini-4-neon";
const prefs = (values) => ({
  provider: "jev",
  model,
  key: "",
  remove: false,
  preferences: "",
  slow: false,
  reviewMode: "jev",
  shareControls: true,
  autoListen: false,
  ...values,
});
const save = (config, values, platform = "win32", env = {}) =>
  saveConfig(config, prefs(values), storage, env, platform);
const routerConfig = (values) => ({
  provider: "openrouter",
  models: { openrouter: model },
  routerSecret: secret,
  reviewMode: "never",
  shareControls: false,
  ...values,
});
const jevConfig = (values) => ({
  provider: "jev",
  models: { jev: model },
  routerSecret: secret,
  reviewMode: "jev",
  shareControls: true,
  jevRiskThreshold: 0.3,
  ...values,
});

test("the Jev connection is saved only on Windows", () => {
  for (const platform of ["darwin", "linux"])
    assert.throws(
      () => save(routerConfig(), {}, platform),
      /Jev is available on Windows only\./,
    );
  assert.equal(save(routerConfig(), {}).provider, "jev");
});

test("Jev shares the OpenRouter key and its checks", () => {
  assert.throws(
    () => save({}, { key: "abc" }),
    /Use an OpenRouter key beginning with sk-or-\./,
  );
  assert.throws(() => save({}, {}), /Enter your OpenRouter API key\./);
  const next = save({}, { key: "sk-or-synthetic" });
  assert.equal(readKey("jev", next, storage, {}), "sk-or-synthetic");
  assert.equal(readKey("openrouter", next, storage, {}), "sk-or-synthetic");
  assert.deepEqual(credentials(next, {}).jev, { saved: true, env: null });
  const env = { OPENROUTER_API_KEY: "sk-or-synthetic-env" };
  const fromEnv = save({}, {}, "win32", env);
  assert.equal(readKey("jev", fromEnv, storage, env), "sk-or-synthetic-env");
  assert.equal(credentials(fromEnv, env).jev.env, "OPENROUTER_API_KEY");
});

test("Let Jev decide applies only to the Jev connection", () => {
  assert.equal(save(jevConfig(), { reviewMode: "jev" }).reviewMode, "jev");
  const router = (config, reviewMode) =>
    saveConfig(
      config,
      prefs({ provider: "openrouter", reviewMode }),
      storage,
      {},
      "win32",
    ).reviewMode;
  assert.equal(router(routerConfig(), "jev"), "all");
  // A hand-edited file cannot carry it over either.
  assert.equal(router(routerConfig({ reviewMode: "jev" }), "unknown"), "all");
});

test("switching to Jev keeps a submitted Let Jev decide and sharing choice", () => {
  for (const shareControls of [true, false]) {
    const next = save(routerConfig(), { reviewMode: "jev", shareControls });
    assert.equal(next.reviewMode, "jev");
    assert.equal(next.shareControls, shareControls);
  }
});

test("switching to Jev resets any other approval level", () => {
  for (const reviewMode of ["all", "clicks", "never"])
    assert.equal(save(routerConfig(), { reviewMode }).reviewMode, "all");
});

test("leaving Jev resets approval to Ask for sensitive actions", () => {
  for (const reviewMode of ["jev", "never"])
    assert.equal(
      saveConfig(
        jevConfig(),
        prefs({ provider: "openrouter", reviewMode }),
        storage,
        {},
        "win32",
      ).reviewMode,
      "all",
    );
});

test("the risk threshold is rounded to a 0.05 step within 0.05–0.95", () => {
  for (const [value, stored] of [
    [0.33, 0.35],
    [0.05, 0.05],
    [0.95, 0.95],
    [0.6, 0.6],
    [0.03, 0.05],
    [0.97, 0.95],
  ])
    assert.equal(
      save(jevConfig({ jevRiskThreshold: 0.5 }), { jevRiskThreshold: value })
        .jevRiskThreshold,
      stored,
      String(value),
    );
});

test("an invalid risk threshold keeps the saved one, else 0.3", () => {
  for (const value of [
    "abc",
    1,
    0,
    0.02,
    -0.3,
    NaN,
    Infinity,
    null,
    undefined,
    "0.4",
    true,
  ])
    assert.equal(
      save(jevConfig({ jevRiskThreshold: 0.6 }), { jevRiskThreshold: value })
        .jevRiskThreshold,
      0.6,
      String(value),
    );
  for (const saved of [undefined, 5, "0.6"])
    assert.equal(
      save(jevConfig({ jevRiskThreshold: saved }), { jevRiskThreshold: "abc" })
        .jevRiskThreshold,
      0.3,
      String(saved),
    );
});

test("a connection change keeps the risk threshold", () => {
  const away = saveConfig(
    jevConfig({ jevRiskThreshold: 0.6 }),
    prefs({ provider: "openrouter", reviewMode: "all" }),
    storage,
    {},
    "win32",
  );
  assert.equal(away.jevRiskThreshold, 0.6);
  assert.equal(save(away, {}).jevRiskThreshold, 0.6);
});

// Settings runs in the bar's renderer. Load the real scripts into a fake DOM.
const html = fs.readFileSync(require.resolve("../app/bar.html"), "utf8");
const settings = (values) => ({
  provider: "openrouter",
  platform: "win32",
  onboarded: true,
  locale: "en",
  language: "auto",
  languages: [{ id: "en", label: "English" }],
  liveModels: {},
  defaults: { openrouter: model, jev: model },
  models: { openrouter: model, jev: model },
  credentials: {
    openrouter: { saved: true, env: null },
    jev: { saved: true, env: null },
    custom: { saved: false, env: null, envBaseUrl: "" },
  },
  reviewMode: "clicks",
  shareControls: false,
  jevRiskThreshold: 0.3,
  preferences: "",
  slow: false,
  autoListen: false,
  shortcut: "Ctrl + Space",
  version: "0.0.0",
  packaged: false,
  automaticUpdates: false,
  pointerMode: "normal",
  fallbackProvider: "gemini",
  permissions: {},
  ...values,
});
async function openSettings(saved, catalog = [{ id: model, audio: true }]) {
  const elements = new Map();
  const invoked = [];
  function element(id) {
    return {
      id,
      value: "",
      checked: false,
      hidden: false,
      disabled: false,
      textContent: "",
      title: "",
      placeholder: "",
      htmlFor: "",
      children: [],
      childElementCount: 0,
      replaceChildren(...nodes) {
        this.children = nodes;
        this.childElementCount = nodes.length;
      },
      add(node) {
        this.replaceChildren(...this.children, node);
      },
      append(...nodes) {
        this.children.push(...nodes);
      },
      setAttribute() {},
      focus() {},
      scrollIntoView() {},
    };
  }
  class Option {
    constructor(text = "", value = text) {
      Object.assign(this, element("option"), { textContent: text, value });
    }
  }
  const document = {
    documentElement: {},
    body: {},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, element(id));
      return elements.get(id);
    },
    createElement: (tag) => element(tag),
    createTreeWalker: () => ({ nextNode: () => null }),
    querySelectorAll: () => [],
  };
  const replies = {
    settings: saved,
    routerModels: catalog,
    save: (values) => settings(values),
  };
  const context = vm.createContext({
    document,
    $: (id) => document.getElementById(id),
    Option,
    Intl,
    window: { addEventListener() {} },
    input: { focus() {} },
    sky: {
      invoke: async (name, value) => {
        invoked.push([name, value]);
        const reply = replies[name];
        return typeof reply === "function" ? reply(value) : reply;
      },
      send() {},
    },
    applyLanguage() {},
    resizeBar() {},
    beginVoice: async () => {},
    fail: (error) => {
      throw error;
    },
    showApprovalReset() {},
  });
  for (const file of ["i18n.js", "gateway-url.js", "setup.js"])
    vm.runInContext(
      fs.readFileSync(path.join(__dirname, "..", "app", file), "utf8"),
      context,
      { filename: file },
    );
  // Let the startup apply the UI language, as the bar does before Settings.
  await new Promise(setImmediate);
  await context.openSettings(saved);
  const $ = context.$;
  return {
    $,
    invoked,
    choose: (id) => {
      $("provider").value = id;
      return $("provider").onchange();
    },
    save: () => context.save(false),
  };
}

test("Settings markup offers Jev, Let Jev decide and a threshold row", () => {
  const select = (id) =>
    html.match(new RegExp(`<select id="${id}"[^>]*>([\\s\\S]*?)</select>`))[1];
  assert.match(
    select("provider"),
    /<option value="jev" id="jevProvider">Jev · OpenRouter<\/option>/,
  );
  assert.match(
    select("reviewMode"),
    /<option value="jev" id="jevReview">Let Jev decide<\/option>/,
  );
  const row = html.match(/<div id="jevRisk" hidden>([\s\S]*?)<\/div>/)[1];
  for (const id of ["jevRiskThreshold", "jevRiskNumber"]) {
    const input = row.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`))[0];
    assert.match(input, /min="0\.05"/);
    assert.match(input, /max="0\.95"/);
    assert.match(input, /step="0\.05"/);
  }
  assert.match(row, /type="range"[^>]*id="jevRiskThreshold"/);
  assert.match(row, /type="number"[^>]*id="jevRiskNumber"/);
  assert.match(row, /<p id="jevRiskHint">/);
});

test("Settings hides Jev outside Windows", async () => {
  for (const platform of ["darwin", "linux"]) {
    const { $ } = await openSettings(settings({ platform }));
    for (const id of ["jevProvider", "jevReview"]) {
      assert.equal($(id).hidden, true, platform + " " + id);
      assert.equal($(id).disabled, true, platform + " " + id);
    }
    assert.equal($("jevRisk").hidden, true);
  }
  const { $ } = await openSettings(settings());
  assert.equal($("jevProvider").hidden, false);
  assert.equal($("jevProvider").disabled, false);
});

test("choosing Jev selects Let Jev decide and shares control names", async () => {
  const page = await openSettings(settings());
  const { $ } = page;
  assert.equal($("jevReview").disabled, true);
  assert.equal($("jevRisk").hidden, true);
  await page.choose("jev");
  assert.equal($("reviewMode").value, "jev");
  assert.equal($("shareControls").checked, true);
  assert.equal($("jevReview").hidden, false);
  assert.equal($("jevReview").disabled, false);
  assert.equal($("jevRisk").hidden, false);
  // Back to the saved connection: its own choices return.
  await page.choose("openrouter");
  assert.equal($("reviewMode").value, "clicks");
  assert.equal($("shareControls").checked, false);
  assert.equal($("jevReview").disabled, true);
  assert.equal($("jevRisk").hidden, true);
});

test("a saved Jev connection reopens with its own choices", async () => {
  const saved = settings({
    provider: "jev",
    reviewMode: "never",
    shareControls: false,
    jevRiskThreshold: 0.6,
  });
  const page = await openSettings(saved);
  const { $ } = page;
  assert.equal($("reviewMode").value, "never");
  assert.equal($("shareControls").checked, false);
  assert.equal($("jevRisk").hidden, true);
  assert.equal($("jevRiskThreshold").value, "0.6");
  assert.equal($("jevRiskNumber").value, "0.6");
  // Leaving Jev drops Let Jev decide, which no other connection has.
  $("reviewMode").value = "jev";
  $("reviewMode").onchange();
  assert.equal($("jevRisk").hidden, false);
  await page.choose("openrouter");
  assert.equal($("reviewMode").value, "all");
  assert.equal($("jevRisk").hidden, true);
});

test("the threshold slider and number box stay on the same 0.05 step", async () => {
  const { $ } = await openSettings(settings({ provider: "jev" }));
  $("jevRiskThreshold").value = "0.45";
  $("jevRiskThreshold").oninput();
  assert.equal($("jevRiskNumber").value, "0.45");
  for (const [typed, shown] of [
    ["0.33", "0.35"],
    ["abc", "0.35"],
    ["1", "0.35"],
    ["0.05", "0.05"],
  ]) {
    $("jevRiskNumber").value = typed;
    $("jevRiskNumber").onchange();
    assert.equal($("jevRiskNumber").value, shown, typed);
    assert.equal($("jevRiskThreshold").value, shown, typed);
  }
});

test("saving Jev sends the threshold, approval and sharing choice", async () => {
  const page = await openSettings(settings());
  await page.choose("jev");
  // A typed value counts even when Enter saves before the box loses focus.
  page.$("jevRiskNumber").value = "0.33";
  await page.save();
  const [, sent] = page.invoked.find(([name]) => name === "save");
  assert.equal(sent.provider, "jev");
  assert.equal(sent.reviewMode, "jev");
  assert.equal(sent.shareControls, true);
  assert.equal(sent.jevRiskThreshold, 0.35);
  assert.equal(page.$("activeModel").textContent, "Jev · " + model);
});

test("Jev uses the OpenRouter catalog and key hints", async () => {
  const saved = settings({
    credentials: {
      ...settings().credentials,
      jev: { saved: false, env: null },
    },
  });
  const page = await openSettings(saved, []);
  await page.choose("jev");
  const { $ } = page;
  assert.equal($("key").placeholder, "sk-or-…");
  assert.equal($("modelList").value, model);
  assert.equal($("save").disabled, false);
  assert.match(
    $("setupError").textContent,
    /Could not load the OpenRouter catalog/,
  );
});

test("the Jev notice says what Jev receives in every UI language", async () => {
  const notices = {};
  for (const locale of ["en", "ko", "zh-Hans", "zh-Hant"]) {
    const page = await openSettings(settings({ locale }));
    await page.choose("jev");
    notices[locale] = page.$("notice").textContent;
  }
  for (const fact of [
    /TypeSafe/,
    /OpenRouter/,
    /active window/,
    /Let Jev decide/,
    /up to 200 characters/,
    /typed request/,
    /control names/,
    // Typing is reviewed by the person and its text never goes to Jev.
    /typing always asks you first/,
    /never gets the text to type/,
  ])
    assert.match(notices.en, fact);
  for (const locale of ["ko", "zh-Hans", "zh-Hant"]) {
    assert.notEqual(notices[locale], notices.en, locale);
    for (const fact of [
      "TypeSafe",
      "OpenRouter",
      "200",
      translate(locale, "Let Jev decide"),
    ])
      assert.ok(notices[locale].includes(fact), locale + ": " + fact);
  }
});

// Load the real main process with fake Electron, input and accessibility.
const folder = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-jev-"));
test.after(() => fs.rmSync(folder, { recursive: true, force: true }));
let loaded = 0;
function loadMain({ platform = "win32", config = {} } = {}) {
  const sent = [];
  const handlers = new Map();
  const opened = [];
  const reads = [];
  const ipcMain = new EventEmitter();
  ipcMain.handle = (name, handler) => handlers.set(name, handler);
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
      app: {
        requestSingleInstanceLock: () => false,
        quit() {},
        on() {},
        getVersion: () => "0.0.0",
        isPackaged: false,
      },
      ipcMain,
      globalShortcut: {
        register: () => true,
        unregister() {},
        isRegistered: () => true,
      },
      screen: {
        getPrimaryDisplay: () => ({
          bounds: { x: 0, y: 0, width: 1000, height: 1000 },
        }),
        getCursorScreenPoint: () => ({ x: 0, y: 0 }),
        dipToScreenRect: (_, rect) => rect,
      },
      safeStorage: storage,
      shell: { openExternal: async (url) => opened.push(url) },
    },
    "./native": driver,
    "./linux": { linux: () => driver },
    "./updates": { Updates: class {} },
    "./login": {
      Login: class {
        status() {
          return { available: false, enabled: false, error: "" };
        }
      },
      LOGIN_FLAG: "--opensky-login",
    },
    "./permissions": { permissions: () => ({}), requestMicrophone() {} },
    "./controls/platform": {
      platformAccess: () => ({
        close() {},
        run: async (...args) => {
          reads.push(args);
          throw Error("No accessibility read in this test.");
        },
      }),
    },
    "./controls/review": {
      reviewing: () => false,
      reviewCount: () => 0,
      patchMatches: (a, b) => a === b,
      approve: async () => true,
    },
    "node:timers/promises": { setTimeout: async () => {} },
  };
  const filename = require.resolve("../app/main");
  const load = createRequire(filename);
  const boot = vm.compileFunction(
    fs.readFileSync(filename, "utf8") +
      `\nbar = { isDestroyed: () => false, isFocused: () => false, webContents: { send: (...args) => state.sent.push(args) } };
      visibility = { park: () => false, restore() {} };
      configPath = state.configPath;
      config = state.config;
      return { guard, connect, settings, stop, setConfig: (value) => (config = value), getConfig: () => config };`,
    ["require", "process", "state"],
    { filename },
  );
  const state = {
    sent,
    config,
    configPath: path.join(folder, `preferences-${++loaded}.json`),
  };
  const main = boot(
    (name) => mocks[name] ?? load(name),
    { platform, env: {}, argv: [] },
    state,
  );
  return Object.assign(main, { sent, handlers, opened, reads, ipcMain });
}
const window = { x: 100, y: 120, w: 500, h: 400 };
const item = { name: "Dark mode", role: "button", x: 300, y: 300 };

test("main connects Jev with the OpenRouter key", () => {
  const main = loadMain({ config: jevConfig() });
  const live = main.connect();
  assert.ok(live instanceof JevRouter);
  assert.equal(live.key, "sk-or-synthetic");
  assert.equal(typeof live.scan, "function");
  assert.equal(typeof live.crop, "function");
  const missing = loadMain({ config: jevConfig({ routerSecret: undefined }) });
  assert.throws(
    () => missing.connect(),
    /^Error: Add your OpenRouter API key in Settings\.$/,
  );
  const elsewhere = loadMain({ platform: "linux", config: jevConfig() });
  assert.throws(
    () => elsewhere.connect(),
    /^Error: Jev is available on Windows only\.$/,
  );
});

test("Jev reuses the controls read for the planner's screen", async () => {
  const main = loadMain({ config: jevConfig() });
  const live = main.connect();
  main.guard.observation = { frame: "frame", map: Promise.resolve([item]) };
  main.guard.lastWindow = window;
  assert.deepEqual(await live.scan(), { items: [item], window });
  assert.deepEqual(main.reads, []);
  // Without a pending read, it reads the window now.
  let fresh = 0;
  main.guard.map = async () => {
    fresh++;
    main.guard.lastWindow = { ...window, x: 0 };
    return [item];
  };
  for (const observation of [null, { frame: "frame", map: null }]) {
    main.guard.observation = observation;
    assert.deepEqual(await live.scan(), {
      items: [item],
      window: { ...window, x: 0 },
    });
  }
  assert.equal(fresh, 2);
});

test("Jev crops the active window from the bar's screen stream", async () => {
  const main = loadMain({ config: jevConfig() });
  const live = main.connect();
  const image = live.crop(window);
  const [, , request] = main.sent.find(
    ([channel, name]) => channel === "ui" && name === "media",
  );
  assert.equal(request.kind, "crop");
  assert.deepEqual(request.arg, window);
  main.ipcMain.emit("result", {}, request.id, "data:image/png;base64,AAAA");
  assert.equal(await image, "data:image/png;base64,AAAA");
});

test("Guard asks the live Jev connection to judge risk, else nobody", async () => {
  const main = loadMain({ config: jevConfig() });
  assert.equal(await main.guard.judge({ step: { action: "click" } }), null);
  const live = main.connect();
  const asked = [];
  live.judgeRisk = async (proposal) => {
    asked.push(proposal);
    return 0.12;
  };
  const proposal = { step: { action: "click", x: 1, y: 2 }, window };
  assert.equal(await main.guard.judge(proposal), 0.12);
  assert.deepEqual(asked, [proposal]);
  main.stop();
  assert.equal(await main.guard.judge(proposal), null);
});

test("while Jev judges a step the bar says so, then shows the step again", async () => {
  // The real Guard, main.js wiring and JevRouter. Only the image and the
  // network are fake. The double-click is inside the window box.
  const frame = "data:image/jpeg;base64,RlJBTUU=";
  const step = { action: "double_click", x: 350, y: 320 };
  const connected = (respond) => {
    const main = loadMain({ config: jevConfig() });
    const live = main.connect();
    live.prepareImage = async () => ({ url: "data:image/jpeg;base64,SkVW" });
    live.request = (url, init) => respond(init, main);
    main.guard.observation = { frame, map: Promise.resolve([]) };
    main.guard.lastWindow = window;
    return { main, live };
  };
  const shown = (main) =>
    main.sent
      .filter(([channel, name]) => channel === "ui" && name === "status")
      .map(([, , text]) => text);
  const pending = (init) =>
    new Promise((resolve, reject) =>
      init.signal.addEventListener("abort", () => reject(init.signal.reason), {
        once: true,
      }),
    );
  // An answer or an error: the step's own status comes back.
  for (const respond of [
    () => Response.json({ answers: { risky: { noul: 0.2 } } }),
    () => new Response("", { status: 500 }),
  ]) {
    const { main } = connected(respond);
    await main.guard.judged(step, null, frame, async () => {});
    assert.deepEqual(shown(main), [
      "Jev is checking this step…",
      "double click…",
    ]);
  }
  // Stop shows its own status. The abandoned request adds nothing.
  const stopped = connected((init, main) => {
    main.stop();
    return pending(init);
  }).main;
  await assert.rejects(
    stopped.guard.judged(step, null, frame, async () => {}),
    {
      name: "AbortError",
    },
  );
  assert.equal(shown(stopped)[0], "Jev is checking this step…");
  assert.equal(shown(stopped).at(-1), "");
  assert.ok(!shown(stopped).includes("double click…"));
  // Takeover: nothing restores the step, and the provider reports the pause.
  let out = false;
  const taken = connected((init) => {
    out = true;
    return pending(init);
  });
  await assert.rejects(
    taken.main.guard.judged(step, null, frame, async () => {
      if (out) throw Error("Paused · You took control");
    }),
    /You took control/,
  );
  assert.deepEqual(shown(taken.main), ["Jev is checking this step…"]);
  taken.live.fail("Paused · You took control");
  assert.equal(shown(taken.main).at(-1), "Paused · You took control");
});

test("Guard and Settings get a valid risk threshold", () => {
  const main = loadMain({ config: jevConfig() });
  for (const [saved, used] of [
    [0.6, 0.6],
    [0.33, 0.35],
    [undefined, 0.3],
    [5, 0.3],
    ["0.6", 0.3],
  ]) {
    main.setConfig(jevConfig({ jevRiskThreshold: saved }));
    assert.equal(main.guard.riskThreshold(), used, String(saved));
    assert.equal(main.settings().jevRiskThreshold, used, String(saved));
  }
});

test("saving Jev records whether its planning model hears audio", async () => {
  const main = loadMain({ config: routerConfig() });
  const save = main.handlers.get("save");
  await save({}, prefs({ autoListen: true }));
  assert.equal(main.getConfig().provider, "jev");
  assert.equal(main.getConfig().routerAudio, true);
  assert.equal(main.getConfig().autoListen, true);
  await save({}, prefs({ model: "acme/vision-1", autoListen: true }));
  assert.equal(main.getConfig().routerAudio, false);
  assert.equal(main.getConfig().autoListen, false);
});

test("Jev opens the OpenRouter key page and prepares OpenRouter voice", async () => {
  const main = loadMain({ config: jevConfig({ routerAudio: false }) });
  await main.handlers.get("getKey")({}, "jev");
  assert.deepEqual(main.opened, ["https://openrouter.ai/settings/keys"]);
  await assert.rejects(
    main.handlers.get("voice")({}, false),
    /Choose an OpenRouter model with audio input in Settings\./,
  );
  const shown = main.sent
    .filter(([channel, name]) => channel === "ui" && name === "status")
    .map(([, , text]) => text);
  assert.ok(shown.includes("Preparing OpenRouter…"), shown.join(" | "));
});

test("Jev's settings text and messages are translated", () => {
  for (const text of [
    "Let Jev decide",
    "Jev risk threshold",
    "Jev is checking this step…",
    "Jev is available on Windows only.",
    "Couldn’t find: {target}",
    "Couldn’t find: {target} ({reason})",
    "Check your OpenRouter API key.",
    "OpenRouter needs more credits.",
    "Jev rate limit reached. Try again shortly.",
    "Jev timed out. Try again.",
    "Jev request failed. Check your network and API key.",
    "Invalid response from Jev.",
    "No answers from Jev.",
    "Add your OpenRouter API key in Settings.",
  ])
    for (const locale of ["ko", "zh-Hans", "zh-Hant"])
      assert.notEqual(translate(locale, text), text, locale + ": " + text);
  const hint = html
    .match(/<p id="jevRiskHint">([^<]+)<\/p>/)[1]
    .trim()
    .replace(/\s+/g, " ");
  for (const locale of ["ko", "zh-Hans", "zh-Hant"]) {
    assert.notEqual(translate(locale, hint), hint, locale);
    assert.match(
      translate(locale, "Couldn’t find: {target} ({reason})", {
        target: "夜间模式",
        reason: "x",
      }),
      /夜间模式.*x/,
    );
  }
});
