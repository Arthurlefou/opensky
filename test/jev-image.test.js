const test = require("node:test");
const assert = require("node:assert/strict");
const { fit, toScreen, drawMarker } = require("../app/jev-image");

const win = { x: 73.3, y: 83.3, w: 478.5, h: 549.4 };
const plain = fit(1378, 989);
const padded = fit(200, 150);
const RED = [0, 0, 255, 255];
const GREY = [7, 7, 7, 7];

const image = (width, height, extra = 0) =>
  Buffer.alloc(width * height * 4 + extra, 7);
const pixel = (buffer, width, x, y) => [
  ...buffer.subarray((y * width + x) * 4, (y * width + x + 1) * 4),
];
function redCount(buffer, width, height) {
  let count = 0;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (pixel(buffer, width, x, y).join() === RED.join()) count++;
  return count;
}

test("a large window is scaled down to a 1568 px long edge", () => {
  const info = fit(2756, 1978);
  assert.ok(Math.abs(info.scale - 0.569) < 0.001, String(info.scale));
  assert.equal(info.imageW, 1568);
  assert.equal(info.imageH, 1125);
  assert.equal(info.canvasW, 1568);
  assert.equal(info.canvasH, 1125);
  assert.equal(info.padX, 0);
  assert.equal(info.padY, 0);
});

test("a window that already fits is neither scaled nor padded", () => {
  assert.deepEqual(plain, {
    scale: 1,
    imageW: 1378,
    imageH: 989,
    canvasW: 1378,
    canvasH: 989,
    padX: 0,
    padY: 0,
  });
});

test("a small window is centred on a 280 px canvas", () => {
  assert.deepEqual(padded, {
    scale: 1,
    imageW: 200,
    imageH: 150,
    canvasW: 280,
    canvasH: 280,
    padX: 40,
    padY: 65,
  });
});

test("a long thin window is scaled first, then padded", () => {
  const info = fit(3000, 100);
  assert.equal(info.imageW, 1568);
  assert.equal(info.imageH, 52);
  assert.equal(info.canvasW, 1568);
  assert.equal(info.canvasH, 280);
  assert.equal(info.padX, 0);
  assert.equal(info.padY, 114);
});

test("fit rejects an image without a usable size", () => {
  for (const [width, height] of [
    [0, 10],
    [10, 0],
    [-5, 10],
    [10, Number.NaN],
    [Infinity, 10],
    ["10", 10],
  ])
    assert.throws(() => fit(width, height), `${width}×${height}`);
});

test("the box centre maps back to whole-screen coordinates", () => {
  assert.deepEqual(
    toScreen({ left: 0.4, right: 0.6, top: 0.4, bottom: 0.6 }, plain, win),
    { x: 313, y: 358 },
  );
});

test("the padding is removed before mapping a padded image", () => {
  // Centre (0.3, 0.4) of a 280 px canvas is (44, 47) in the 200×150 image.
  assert.deepEqual(
    toScreen({ left: 0.25, right: 0.35, top: 0.35, bottom: 0.45 }, padded, win),
    { x: 179, y: 255 },
  );
});

test("a box centred in the padding is not found", () => {
  // The image covers 40–240 across and 65–215 down the 280 px canvas.
  for (const box of [
    { left: 0, right: 0.1, top: 0.4, bottom: 0.6 },
    { left: 0.9, right: 1, top: 0.4, bottom: 0.6 },
    { left: 0.4, right: 0.6, top: 0, bottom: 0.2 },
    { left: 0.4, right: 0.6, top: 0.85, bottom: 0.95 },
  ])
    assert.equal(toScreen(box, padded, win), null, JSON.stringify(box));
  // Only the centre counts: a box reaching into the padding still maps.
  assert.ok(
    toScreen({ left: 0.05, right: 0.55, top: 0.4, bottom: 0.6 }, padded, win),
  );
});

test("boxes outside 0–1 or without width or height are not found", () => {
  for (const box of [
    { left: -0.1, right: 0.3, top: 0.4, bottom: 0.6 },
    { left: 0.4, right: 1.2, top: 0.4, bottom: 0.6 },
    { left: 0.4, right: 0.6, top: -0.2, bottom: 0.6 },
    { left: 0.4, right: 0.6, top: 0.4, bottom: 1.01 },
    { left: 0.5, right: 0.5, top: 0.4, bottom: 0.6 },
    { left: 0.4, right: 0.6, top: 0.5, bottom: 0.5 },
    { left: 0.6, right: 0.4, top: 0.4, bottom: 0.6 },
    { left: 0.4, right: 0.6, top: 0.6, bottom: 0.4 },
    { left: Number.NaN, right: 0.6, top: 0.4, bottom: 0.6 },
    { left: "0.4", right: 0.6, top: 0.4, bottom: 0.6 },
    { right: 0.6, top: 0.4, bottom: 0.6 },
    null,
  ])
    assert.equal(toScreen(box, plain, win), null, JSON.stringify(box));
});

test("no window box means no screen coordinates", () => {
  const box = { left: 0.4, right: 0.6, top: 0.4, bottom: 0.6 };
  assert.equal(toScreen(box, plain, null), null);
  assert.equal(toScreen(box, plain, { x: 10, y: 10, w: 0, h: 50 }), null);
});

test("the marker is a 3 px red frame, 40 px wide, around the point", () => {
  const buffer = image(60, 60);
  drawMarker(buffer, 60, 60, 30, 30);
  assert.deepEqual(pixel(buffer, 60, 30, 30), GREY);
  for (const [x, y] of [
    [10, 30],
    [12, 30],
    [47, 30],
    [49, 30],
    [30, 10],
    [30, 12],
    [30, 47],
    [30, 49],
    [10, 10],
    [49, 49],
  ])
    assert.deepEqual(pixel(buffer, 60, x, y), RED, `${x},${y}`);
  for (const [x, y] of [
    [9, 30],
    [13, 30],
    [46, 30],
    [50, 30],
    [30, 9],
    [30, 13],
    [30, 46],
    [30, 50],
  ])
    assert.deepEqual(pixel(buffer, 60, x, y), GREY, `${x},${y}`);
  assert.equal(redCount(buffer, 60, 60), 40 * 40 - 34 * 34);
});

test("a marker on a 4×4 image is clipped without writing past it", () => {
  const centred = image(4, 4, 16);
  drawMarker(centred, 4, 4, 2, 2);
  assert.deepEqual(centred, image(4, 4, 16));

  // The frame's top-left corner covers columns 0–1 and rows 0–1.
  const corner = image(4, 4, 16);
  drawMarker(corner, 4, 4, 19, 19);
  for (let y = 0; y < 4; y++)
    for (let x = 0; x < 4; x++)
      assert.deepEqual(
        pixel(corner, 4, x, y),
        x <= 1 || y <= 1 ? RED : GREY,
        `${x},${y}`,
      );
  assert.deepEqual([...corner.subarray(64)], Array(16).fill(7));
});

test("a frame past the right edge never wraps into the next row", () => {
  // The right side (columns 42–44) is off a 30 px wide image. Written
  // unclipped it would land on columns 12–14 of the next row.
  const buffer = image(30, 60);
  drawMarker(buffer, 30, 60, 25, 30);
  for (const x of [12, 13, 14, 29])
    assert.deepEqual(pixel(buffer, 30, x, 30), GREY, String(x));
  assert.deepEqual(pixel(buffer, 30, 5, 30), RED);
  assert.equal(redCount(buffer, 30, 60), 3 * 34 + 6 * 25);
});
