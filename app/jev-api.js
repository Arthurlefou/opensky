const JEV_MODEL = "typesafe/jev-1.14";
const JEV_ENDPOINT = "https://openrouter.ai/api/v1/decisions";
const JEV_TIMEOUT = 5000;

// A rejected request can quote the Authorization header and a response body
// can quote anything. Match only known causes. Never show the raw error.
function failure(error) {
  if (error?.name === "TimeoutError") return Error("Jev timed out. Try again.");
  return Error("Jev request failed. Check your network and API key.");
}

function aborted() {
  return new DOMException("The Jev request was aborted.", "AbortError");
}

// One request, no retries. Stop or takeover aborts `signal` and the answer,
// even one that arrives late, is discarded.
async function askJev({
  key,
  imageUrl,
  caption,
  questions,
  signal,
  request = fetch,
}) {
  const requestSignal = AbortSignal.any(
    [signal, AbortSignal.timeout(JEV_TIMEOUT)].filter(Boolean),
  );
  let res;
  try {
    res = await request(JEV_ENDPOINT, {
      method: "POST",
      redirect: "error",
      signal: requestSignal,
      headers: {
        ...(key ? { Authorization: "Bearer " + key } : {}),
        "Content-Type": "application/json",
        "X-Title": "Opensky",
      },
      body: JSON.stringify({
        model: JEV_MODEL,
        state: [caption, { type: "image_url", image_url: { url: imageUrl } }],
        questions,
      }),
    });
  } catch (e) {
    if (signal?.aborted) throw aborted();
    throw failure(e);
  }
  if (signal?.aborted) throw aborted();
  if (!res.ok)
    throw Error(
      {
        401: "Check your OpenRouter API key.",
        402: "OpenRouter needs more credits.",
        429: "Jev rate limit reached. Try again shortly.",
      }[res.status] || "Jev returned " + res.status + ".",
    );
  let data;
  try {
    data = await res.json();
  } catch (e) {
    if (signal?.aborted) throw aborted();
    if (e?.name === "TimeoutError") throw failure(e);
    throw Error("Invalid response from Jev.");
  }
  if (signal?.aborted) throw aborted();
  const answers = data?.answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers))
    throw Error("No answers from Jev.");
  return answers;
}

function unit(value) {
  return typeof value === "number" && value >= 0 && value <= 1 ? value : null;
}

function parseProbability(answer) {
  return unit(answer?.noul);
}

// Jev always returns a box, even for a missing target. Callers must also
// check the matching probability before using it.
function parseBox(answer) {
  const top = unit(answer?.box?.top),
    bottom = unit(answer?.box?.bottom),
    left = unit(answer?.box?.left),
    right = unit(answer?.box?.right),
    confidence = unit(answer?.confidence);
  if ([top, bottom, left, right, confidence].includes(null)) return null;
  if (top >= bottom || left >= right) return null;
  return { box: { top, bottom, left, right }, confidence };
}

module.exports = {
  JEV_MODEL,
  JEV_ENDPOINT,
  JEV_TIMEOUT,
  askJev,
  parseProbability,
  parseBox,
};
