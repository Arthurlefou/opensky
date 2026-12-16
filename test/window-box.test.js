const test = require("node:test");
const assert = require("node:assert/strict");
const { windowBox } = require("../app/controls/map");
const { Guard } = require("../app/controls/guard");
const { Access } = require("../app/controls/platform");

const screen = { x: 0, y: 0, width: 2880, height: 1800 };
const window = "a".repeat(64);
const shot = (bounds) => ({ window, controls: [], bounds });

function near(actual, expected) {
  assert.ok(actual, "expected a box");
  assert.deepEqual(Object.keys(actual).sort(), ["h", "w", "x", "y"]);
  for (const key of Object.keys(expected))
    assert.ok(
      Math.abs(actual[key] - expected[key]) < 0.05,
      `${key}: ${actual[key]} vs ${expected[key]}`,
    );
}

test("window bounds become a 0–1000 box on the screen", () => {
  near(windowBox(shot({ x: 211, y: 150, width: 1378, height: 989 }), screen), {
    x: 73.3,
    y: 83.3,
    w: 478.5,
    h: 549.4,
  });
});

test("a window partly off the screen is clipped to it", () => {
  near(
    windowBox(shot({ x: -1440, y: 900, width: 2880, height: 1800 }), screen),
    { x: 0, y: 500, w: 500, h: 500 },
  );
  // Screens need not start at the origin.
  near(
    windowBox(shot({ x: 2400, y: 0, width: 1440, height: 900 }), {
      ...screen,
      x: 1440,
    }),
    { x: 333.3, y: 0, w: 500, h: 500 },
  );
});

test("a window off the screen, a sliver or missing bounds give null", () => {
  for (const bounds of [
    { x: 3000, y: 0, width: 800, height: 600 },
    // A minimized window reports its parking position far off screen.
    { x: -32000, y: -32000, width: 160, height: 28 },
    // Less than 5 of 1000 remains after clipping.
    { x: 2870, y: 0, width: 800, height: 600 },
    null,
  ])
    assert.equal(windowBox(shot(bounds), screen), null);
  assert.equal(windowBox(null, screen), null);
  assert.equal(
    windowBox(shot({ x: 0, y: 0, width: 9, height: 9 }), null),
    null,
  );
  assert.equal(
    windowBox(shot({ x: 0, y: 0, width: 9, height: 9 }), {
      ...screen,
      width: 0,
    }),
    null,
  );
});

test("Guard remembers the last window box and forgets it on reset", async () => {
  let next = shot({ x: 211, y: 150, width: 1378, height: 989 });
  const guard = new Guard({
    access: new Access({ snapshot: async () => next }, 120),
    bounds: () => screen,
    read: async () => null,
    approve: async () => false,
    patchMatches: () => false,
    showLabel: () => {},
  });
  assert.equal(guard.lastWindow, null);
  assert.deepEqual(await guard.map(), []);
  near(guard.lastWindow, { x: 73.3, y: 83.3, w: 478.5, h: 549.4 });
  guard.reset();
  assert.equal(guard.lastWindow, null);
  // Opensky itself or a minimized window yields no snapshot at all.
  next = null;
  await guard.map();
  assert.equal(guard.lastWindow, null);
});
