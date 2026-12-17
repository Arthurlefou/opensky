// A planner names what to click. Find it by accessibility name first, then
// ask Jev on a screenshot of the active window, never the whole screen.
// Every located click still runs through act() and Guard.
const { OpenRouter } = require("./openrouter");
const { tool, validate } = require("./commands");
const { askJev, parseBox, parseProbability } = require("./jev-api");
const { toScreen, prepareImage } = require("./jev-image");

const PRESENT_MIN = 0.5;
const CONFIDENCE_MIN = 0.5;
const clicks = ["click", "double_click", "right_click"];

// A copy, so other connections keep the shared tool.
const jevTool = structuredClone(tool);
jevTool.parameters.properties.steps.items.properties.target = {
  type: "string",
  maxLength: 160,
  description:
    "What to click, as the user would name it. Prefer this over x,y.",
};
const targetHint =
  "For click, double_click and right_click give target (the control's visible name or a short description, in the user's language) instead of x,y.";

// The fixed failures from jev-api. No other error text reaches the person.
const reasons = [
  "Check your OpenRouter API key.",
  "OpenRouter needs more credits.",
  "Jev rate limit reached. Try again shortly.",
  "Jev timed out. Try again.",
  "Jev request failed. Check your network and API key.",
  "Invalid response from Jev.",
  "No answers from Jev.",
];

const normalize = (name) =>
  name
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLowerCase()
    .replace(/\s*(?:按钮|按鈕|button)$/u, "");

// Several controls with the same name are not found. Never guess.
function matchControl(items, target) {
  const key = normalize(target);
  if (!key) return null;
  const matches = items.filter(
    (item) => typeof item?.name === "string" && normalize(item.name) === key,
  );
  return matches.length === 1 ? matches[0] : null;
}

// Only clicks take a target. A missing or null target keeps the step as is.
function targetOf(step) {
  if (!clicks.includes(step?.action) || step.target == null) return null;
  const { target } = step;
  if (
    typeof target !== "string" ||
    !target.trim() ||
    target.length > 160 ||
    /[\p{Cc}\p{Cf}]/u.test(target)
  )
    throw Error("Invalid target");
  return target.trim();
}

function withoutTarget(step) {
  if (!Object.hasOwn(step, "target")) return step;
  const copy = { ...step };
  delete copy.target;
  return copy;
}

// Check the whole batch before any lookup. A target click gets a placeholder
// position here and its real one after the lookup.
function checkBatch(rawSteps) {
  validate(
    Array.isArray(rawSteps)
      ? rawSteps.map((step) =>
          targetOf(step) == null
            ? { ...step }
            : { action: step.action, x: 0, y: 0 },
        )
      : rawSteps,
  );
}

const notRun = (from, to) =>
  `Steps ${from}–${to} were not run. Check the new screen and plan them again.`;

// Risk questions quote at most this many characters of the person's words
// or of key names.
const TEXT_MAX = 200;
const clip = (text) => Array.from(text).slice(0, TEXT_MAX).join("");

// Describe only the step. Control names stay on this computer: they can hold
// hidden text, can be misleading and may not be shared with models. Text to
// type is never quoted either: the planner writes it after reading the
// screen, and it could rewrite the question.
function describe(step) {
  switch (step.action) {
    case "click":
      return "单击红框处";
    case "double_click":
      return "双击红框处";
    case "right_click":
      return "右键单击红框处";
    case "type":
      return "输入一段文字";
    case "press":
      // Validation allows only key names here, such as ctrl+enter.
      return `按键 ${typeof step.text === "string" ? clip(step.text) : ""}`;
    case "record":
      return `录制屏幕 ${step.seconds} 秒`;
    case "copy_region":
      return "截取屏幕的一块区域，替换剪贴板内容";
    default:
      return String(step.action);
  }
}

function notFound(tr, target, reason) {
  const say = (text, values = {}) =>
    tr?.(text, values) ??
    text.replace(/\{([a-z]+)\}/g, (token, key) => values[key] ?? token);
  return reason
    ? say("Couldn’t find: {target} ({reason})", { target, reason: say(reason) })
    : say("Couldn’t find: {target}", { target });
}

class JevRouter extends OpenRouter {
  constructor(key, callbacks, request) {
    super(key, callbacks, request);
    this.prepareImage ??= prepareImage;
  }
  toolDefinition() {
    return jevTool;
  }
  systemPrompt() {
    return super.systemPrompt() + "\n" + targetHint;
  }
  // Keep typed words for the risk question. A spoken request reaches the
  // planner as audio: Jev gets no words for it, and never the audio.
  ask(text, audio, pending) {
    this.said = !audio && typeof text === "string" ? clip(text.trim()) : "";
    return super.ask(text, audio, pending);
  }
  // For the "Let Jev decide" approval level. Guard passes the frame it
  // compares before input. Jev sees only the active window cut from it, with
  // a click marked. Without a window or a click inside it nothing is sent.
  // Typing is never sent: Guard asks the person about every typing step.
  // Guard asks the person on null and on any error.
  async judgeRisk({ step, frame, window, signal }) {
    signal?.throwIfAborted();
    if (step?.action === "type") return null;
    if (
      !window ||
      ![window.x, window.y, window.w, window.h].every(Number.isFinite) ||
      window.w <= 0 ||
      window.h <= 0
    )
      return null;
    const click = clicks.includes(step?.action);
    const options = { crop: window };
    if (click) {
      // The step is on the 0–1000 screen. The marker is 0–1 in the window.
      const marker = {
        x: (step.x - window.x) / window.w,
        y: (step.y - window.y) / window.h,
      };
      if (!(marker.x >= 0 && marker.x <= 1 && marker.y >= 0 && marker.y <= 1))
        return null;
      options.marker = marker;
    }
    const image = await this.prepareImage(frame, options);
    signal?.throwIfAborted();
    // The bar says why the step waits, from the request to its answer, error
    // or timeout. Stop and takeover abort the signal and show their own
    // status, so they get no end call that would overwrite it.
    this.judging?.(true, step);
    try {
      const answers = await askJev({
        key: this.key,
        imageUrl: image.url,
        caption: click
          ? "当前窗口的截图。红框标出将要点击的位置。"
          : "当前窗口的截图。",
        questions: {
          risky: {
            type: "noul",
            instructions:
              `执行这一步（${describe(step)}）是否可能造成难以撤销或对外的影响，例如发送、删除、购买、发布、提交、更改账户或安全设置？` +
              (this.said ? `用户原话：${this.said}` : ""),
          },
        },
        signal,
        request: this.request,
      });
      return parseProbability(answers.risky);
    } finally {
      if (!signal?.aborted) this.judging?.(false, step);
    }
  }
  async runSteps(rawSteps, signal) {
    // ask() checks its turn just before this call, so this is the same turn.
    const turn = this.turn?.signal === signal ? this.turn : null;
    const { steps, note, missing, reason } = await this.resolve(
      rawSteps,
      signal,
    );
    if (signal.aborted) return "";
    if (!steps) {
      const message = notFound(this.tr, missing, reason);
      if (!turn) throw Error(message);
      this.done(message);
      // ask() returns quietly once its turn is aborted: no other request,
      // no error and no second done().
      turn.abort();
      return "";
    }
    const result = await this.act(validate(steps));
    return [result, note].filter(Boolean).join(" ");
  }
  // Steps with a target become plain clicks. One read of the controls per
  // batch. After a step that Jev located the batch ends, because the screen
  // changes and later targets need a new screenshot.
  async resolve(rawSteps, signal) {
    checkBatch(rawSteps);
    const total = rawSteps.length;
    const steps = [];
    let view;
    for (const [index, step] of rawSteps.entries()) {
      const target = targetOf(step);
      if (target == null) {
        steps.push(withoutTarget(step));
        continue;
      }
      view ??= await this.view(signal);
      const item = matchControl(view.items, target);
      if (item) {
        steps.push({ action: step.action, x: item.x, y: item.y });
        continue;
      }
      const { point, reason } = await this.locate(target, view.window, signal);
      const number = index + 1;
      if (!point) {
        // The target may appear only after the earlier steps. Run those and
        // let the planner look again. Never look up the steps after it.
        if (index)
          return {
            steps,
            note:
              `The target of step ${number} was not found before the earlier steps ran. ` +
              notRun(number, total),
          };
        return { steps: null, missing: target, reason };
      }
      steps.push({ action: step.action, ...point });
      return {
        steps,
        note:
          number < total
            ? `Step ${number} was located on a screenshot. ` +
              notRun(number + 1, total)
            : "",
      };
    }
    return { steps, note: "" };
  }
  // A failed read finds nothing. Without a window box Jev is never asked.
  async view(signal) {
    let found = null;
    try {
      found = await this.scan();
    } catch {}
    signal.throwIfAborted();
    return {
      items: Array.isArray(found?.items) ? found.items : [],
      window: found?.window ?? null,
    };
  }
  // Jev's answer is untrusted. Anything short of both thresholds is not found.
  async locate(target, window, signal) {
    if (!window) return {};
    let image;
    try {
      const png = await this.crop(window);
      signal.throwIfAborted();
      image = await this.prepareImage(png);
    } catch {
      signal.throwIfAborted();
      return {};
    }
    signal.throwIfAborted();
    let answers;
    try {
      answers = await askJev({
        key: this.key,
        imageUrl: image.url,
        caption: "当前窗口的截图。",
        questions: {
          present: {
            type: "noul",
            instructions: `截图中能看到“${target}”吗？`,
          },
          where: { type: "box", instructions: target },
        },
        signal,
        request: this.request,
      });
    } catch (error) {
      signal.throwIfAborted();
      return {
        reason: reasons.includes(error?.message) ? error.message : undefined,
      };
    }
    const present = parseProbability(answers.present);
    const where = parseBox(answers.where);
    if (
      present == null ||
      where == null ||
      present < PRESENT_MIN ||
      where.confidence < CONFIDENCE_MIN
    )
      return {};
    const point = toScreen(where.box, image.fit, window);
    return point ? { point } : {};
  }
}

module.exports = {
  JevRouter,
  PRESENT_MIN,
  CONFIDENCE_MIN,
  jevTool,
  matchControl,
};
