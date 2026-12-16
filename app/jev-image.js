// Fit a window image for Jev and map Jev's answers back to the screen.
// Only prepareImage needs Electron. The geometry stays plain so it can be
// tested without a desktop, and loading this file never loads Electron.

const LONG_EDGE = 1568;
const SHORT_EDGE = 280;
const QUALITY = 85;
const MARKER = 40;
const LINE = 3;

// Scale down to the long edge (never up), then pad any short side with
// black to SHORT_EDGE, keeping the image centred on the canvas.
function fit(width, height) {
  if (
    ![width, height].every(
      (n) => typeof n === "number" && n > 0 && n < Infinity,
    )
  )
    throw Error("The window image has no size.");
  const scale = Math.min(1, LONG_EDGE / Math.max(width, height));
  const imageW = Math.max(1, Math.round(width * scale)),
    imageH = Math.max(1, Math.round(height * scale));
  const canvasW = Math.max(imageW, SHORT_EDGE),
    canvasH = Math.max(imageH, SHORT_EDGE);
  return {
    scale,
    imageW,
    imageH,
    canvasW,
    canvasH,
    padX: Math.floor((canvasW - imageW) / 2),
    padY: Math.floor((canvasH - imageH) / 2),
  };
}

const unit = (n) => typeof n === "number" && n >= 0 && n <= 1;

// Jev's box is untrusted and relative to the canvas it saw, padding included.
// A box centred in the padding, outside 0–1 or without area is not found.
function toScreen(box, info, win) {
  if (
    !box ||
    ![box.left, box.right, box.top, box.bottom].every(unit) ||
    box.left >= box.right ||
    box.top >= box.bottom ||
    !info ||
    !win ||
    ![win.x, win.y, win.w, win.h].every(Number.isFinite) ||
    win.w <= 0 ||
    win.h <= 0
  )
    return null;
  const fx =
    (((box.left + box.right) / 2) * info.canvasW - info.padX) / info.imageW;
  const fy =
    (((box.top + box.bottom) / 2) * info.canvasH - info.padY) / info.imageH;
  if (!(fx >= 0 && fx <= 1 && fy >= 0 && fy <= 1)) return null;
  return {
    x: Math.round(win.x + fx * win.w),
    y: Math.round(win.y + fy * win.h),
  };
}

// Draw a red square outline around (px, py) in place. Every row is clipped
// on its own, so a frame past an edge never wraps into the next row.
function drawMarker(bgra, width, height, px, py) {
  if (![px, py].every(Number.isFinite)) return;
  const left = Math.round(px) - MARKER / 2,
    top = Math.round(py) - MARKER / 2;
  const right = left + MARKER,
    bottom = top + MARKER;
  for (let y = Math.max(0, top); y < Math.min(height, bottom); y++) {
    const edge = y < top + LINE || y >= bottom - LINE;
    for (let x = Math.max(0, left); x < Math.min(width, right); x++) {
      if (!edge && x >= left + LINE && x < right - LINE) continue;
      const i = (y * width + x) * 4;
      bgra[i] = 0;
      bgra[i + 1] = 0;
      bgra[i + 2] = 255;
      bgra[i + 3] = 255;
    }
  }
}

// crop: an optional 0–1000 window box to cut from a whole-screen frame.
// marker: an optional 0–1 point inside the window to outline.
async function prepareImage(dataUrl, { crop, marker } = {}) {
  const { nativeImage } = require("electron");
  let image = nativeImage.createFromDataURL(dataUrl);
  if (image.isEmpty()) throw Error("Cannot read the window image.");
  if (crop) {
    const { width, height } = image.getSize();
    if (
      ![crop.x, crop.y, crop.w, crop.h].every(Number.isFinite) ||
      crop.w <= 0 ||
      crop.h <= 0
    )
      throw Error("The window is not on the screen.");
    const x = Math.max(0, Math.floor((width * crop.x) / 1000)),
      y = Math.max(0, Math.floor((height * crop.y) / 1000));
    const w = Math.min(
        width - x,
        Math.max(1, Math.floor((width * crop.w) / 1000)),
      ),
      h = Math.min(
        height - y,
        Math.max(1, Math.floor((height * crop.h) / 1000)),
      );
    if (w < 1 || h < 1) throw Error("The window is not on the screen.");
    image = image.crop({ x, y, width: w, height: h });
  }
  const size = image.getSize();
  const info = fit(size.width, size.height);
  if (info.imageW !== size.width || info.imageH !== size.height)
    image = image.resize({
      width: info.imageW,
      height: info.imageH,
      quality: "best",
    });
  const scaled = image.getSize(),
    bitmap = image.toBitmap();
  if (
    scaled.width !== info.imageW ||
    scaled.height !== info.imageH ||
    bitmap.length !== info.imageW * info.imageH * 4
  )
    throw Error("Cannot read the window image.");
  let canvas = bitmap;
  if (info.canvasW !== info.imageW || info.canvasH !== info.imageH) {
    canvas = Buffer.alloc(info.canvasW * info.canvasH * 4);
    for (let i = 3; i < canvas.length; i += 4) canvas[i] = 255;
    const row = info.imageW * 4;
    for (let y = 0; y < info.imageH; y++)
      bitmap.copy(
        canvas,
        ((info.padY + y) * info.canvasW + info.padX) * 4,
        y * row,
        (y + 1) * row,
      );
  }
  if (marker)
    drawMarker(
      canvas,
      info.canvasW,
      info.canvasH,
      info.padX + marker.x * info.imageW,
      info.padY + marker.y * info.imageH,
    );
  const out = nativeImage.createFromBitmap(canvas, {
    width: info.canvasW,
    height: info.canvasH,
  });
  return {
    url: "data:image/jpeg;base64," + out.toJPEG(QUALITY).toString("base64"),
    fit: info,
  };
}

module.exports = { fit, toScreen, drawMarker, prepareImage };
