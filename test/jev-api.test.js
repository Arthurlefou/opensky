const test = require("node:test");
const assert = require("node:assert/strict");
const {
  JEV_MODEL,
  JEV_ENDPOINT,
  JEV_TIMEOUT,
  askJev,
  parseProbability,
  parseBox,
} = require("../app/jev-api");

const image = "data:image/jpeg;base64,AA==";
const questions = {
  present: { type: "noul", instructions: "Is the Save button visible?" },
  where: { type: "box", instructions: "The Save button" },
};

function ask(request, signal = new AbortController().signal) {
  return askJev({
    key: "k",
    imageUrl: image,
    caption: "Notepad window",
    questions,
    signal,
    request,
  });
}

test("sends one decisions request with image and questions", async () => {
  const calls = [];
  const answers = await ask(async (url, options) => {
    calls.push({ url, options });
    return Response.json({ answers: { present: { noul: 0.9 } } });
  });
  assert.equal(JEV_MODEL, "typesafe/jev-1.14");
  assert.equal(JEV_ENDPOINT, "https://openrouter.ai/api/v1/decisions");
  assert.equal(JEV_TIMEOUT, 5000);
  assert.equal(calls.length, 1);
  const [{ url, options }] = calls;
  assert.equal(url, "https://openrouter.ai/api/v1/decisions");
  assert.equal(options.method, "POST");
  assert.equal(options.redirect, "error");
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.headers.Authorization, "Bearer k");
  assert.equal(options.headers["Content-Type"], "application/json");
  assert.equal(options.headers["X-Title"], "Opensky");
  const body = JSON.parse(options.body);
  assert.equal(body.model, "typesafe/jev-1.14");
  assert.equal(body.state[0], "Notepad window");
  assert.equal(body.state[1].type, "image_url");
  assert.equal(body.state[1].image_url.url, image);
  assert.deepEqual(body.questions, questions);
  assert.deepEqual(answers, { present: { noul: 0.9 } });
});

test("aborts when the turn signal aborts", async () => {
  const turn = new AbortController();
  let calls = 0,
    requestSignal;
  const pending = ask((url, options) => {
    calls++;
    requestSignal = options.signal;
    return new Promise((resolve, reject) =>
      options.signal.addEventListener("abort", () =>
        reject(options.signal.reason),
      ),
    );
  }, turn.signal);
  turn.abort();
  assert.equal(requestSignal.aborted, true);
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(calls, 1);
});

test("an answer that arrives after the turn aborts is discarded", async () => {
  const turn = new AbortController();
  let calls = 0;
  const pending = ask(async () => {
    calls++;
    turn.abort();
    return Response.json({ answers: { present: { noul: 0.9 } } });
  }, turn.signal);
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(calls, 1);
});

test("maps HTTP 401/402/429 to fixed messages without echoing the body", async () => {
  const expected = {
    401: "Check your OpenRouter API key.",
    402: "OpenRouter needs more credits.",
    429: "Jev rate limit reached. Try again shortly.",
    500: "Jev returned 500.",
  };
  for (const [status, message] of Object.entries(expected)) {
    let calls = 0;
    await assert.rejects(
      ask(async () => {
        calls++;
        return new Response(
          JSON.stringify({ error: { message: "Bad key sk-or-secret" } }),
          { status: Number(status) },
        );
      }),
      (error) => {
        assert.equal(error.message, message);
        assert.equal(error.cause, undefined);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
});

test("network failures, timeouts and malformed bodies use fixed messages", async () => {
  const cases = [
    [
      async () => {
        throw new TypeError("Invalid header value: Bearer sk-or-secret\n");
      },
      "Jev request failed. Check your network and API key.",
    ],
    [
      async () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
      "Jev timed out. Try again.",
    ],
    [
      async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new DOMException("The operation timed out.", "TimeoutError");
        },
      }),
      "Jev timed out. Try again.",
    ],
    [
      async () => new Response("sk-or-secret is not JSON", { status: 200 }),
      "Invalid response from Jev.",
    ],
    [
      async () => Response.json({ error: "sk-or-secret" }),
      "No answers from Jev.",
    ],
    [async () => Response.json({ answers: [0.9] }), "No answers from Jev."],
  ];
  for (const [request, message] of cases)
    await assert.rejects(ask(request), (error) => {
      assert.equal(error.message, message);
      assert.equal(error.cause, undefined);
      return true;
    });
});

const box = { top: 0.1, bottom: 0.3, left: 0.2, right: 0.4 };

test("parseBox keeps only the box edges and confidence", () => {
  assert.deepEqual(
    parseBox({ box: { ...box, label: "Save" }, confidence: 0.7, note: "x" }),
    { box, confidence: 0.7 },
  );
  assert.deepEqual(
    parseBox({ box: { top: 0, bottom: 1, left: 0, right: 1 }, confidence: 0 }),
    { box: { top: 0, bottom: 1, left: 0, right: 1 }, confidence: 0 },
  );
});

test("parseBox rejects missing, malformed and out-of-range answers", () => {
  const invalid = [
    undefined,
    null,
    "box",
    {},
    { confidence: 0.7 },
    { box: null, confidence: 0.7 },
    { box: { top: 0.1, bottom: 0.3, left: 0.2 }, confidence: 0.7 },
    { box: { ...box, top: "0.1" }, confidence: 0.7 },
    { box: { ...box, left: NaN }, confidence: 0.7 },
    { box: { ...box, top: 0.3, bottom: 0.3 }, confidence: 0.7 },
    { box: { ...box, top: 0.5, bottom: 0.3 }, confidence: 0.7 },
    { box: { ...box, left: 0.4, right: 0.4 }, confidence: 0.7 },
    { box: { ...box, left: 0.6, right: 0.4 }, confidence: 0.7 },
    { box: { ...box, top: -0.01 }, confidence: 0.7 },
    { box: { ...box, right: 1.01 }, confidence: 0.7 },
    { box: { ...box, bottom: Infinity }, confidence: 0.7 },
    { box },
    { box, confidence: -0.1 },
    { box, confidence: 1.1 },
    { box, confidence: "0.7" },
    { box, confidence: NaN },
  ];
  for (const answer of invalid)
    assert.equal(parseBox(answer), null, JSON.stringify(answer));
});

test("parseProbability reads noul in the 0–1 range", () => {
  assert.equal(parseProbability({ noul: 0 }), 0);
  assert.equal(parseProbability({ noul: 0.42 }), 0.42);
  assert.equal(parseProbability({ noul: 1 }), 1);
});

test("parseProbability rejects non-numbers and values outside 0–1", () => {
  const invalid = [
    undefined,
    null,
    0.5,
    {},
    { noul: "0.5" },
    { noul: true },
    { noul: null },
    { noul: NaN },
    { noul: Infinity },
    { noul: -0.01 },
    { noul: 1.01 },
  ];
  for (const answer of invalid)
    assert.equal(parseProbability(answer), null, String(answer?.noul));
});
