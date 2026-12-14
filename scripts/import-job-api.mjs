import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { copyFile, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { reviewCutout, reviewDetection, reviewWorn, untilApproved, withFeedback } from "./ai-review.mjs";
import { createAIProvider } from "./openai-provider.mjs";
import { parseChangelog } from "./changelog.mjs";
import { createKeyedLock, createQueue } from "./queue.mjs";
import { DATE, DEFAULT_WEARS, PALETTES, WEATHERS, buildPlanPrompt, historyFor, includeIssues, layerIssues, pairIssues, planIssues, planSchema, repeatedGarmentsForAll, restyleIssues, rotationIssues, swapIssues, validatePlan } from "./outfit-planner.mjs";

const API_ROOT = "/api/import/jobs";
const ASSET_ROOT = "/api/import/assets";
const LIBRARY_ASSET_ROOT = "/api/import/library";
const STAGES = new Set(["crop", "garment", "modeled"]);
const DECISIONS = new Set(["approve", "reject"]);
const PARTS = new Set(["upperbody", "midlayer", "wholebody_up", "lowerbody", "accessories_up", "shoes"]);
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
// Bumped when the app needs endpoints or fields an older server lacks; the app compares it with its minimum.
export const API_VERSION = 6;
const SETTINGS = { checks: new Set(["thorough", "fast"]) };
// wears: how many times each category is worn before washing, unless a piece sets its own.
const DEFAULT_SETTINGS = { checks: "thorough", wears: DEFAULT_WEARS };
// Generations tried before the best one goes to the user with the reviewer's remaining notes.
const CUTOUT_ATTEMPTS = 3;
const TRY_ON_ATTEMPTS = 3;
const DETECT_ATTEMPTS = 2;
const PLAN_ATTEMPTS = 3;

function json(res, status, value) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(value));
}

function jsonBuffer(res, status, buffer) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Length", buffer.length);
  res.end(buffer);
}

async function body(req, limit = 25 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error("Request body too large"), { status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw Object.assign(new Error("Expected a JSON request body"), { status: 400 }); }
}

function publicJob(job) {
  const copy = structuredClone(job);
  delete copy.internal;
  return copy;
}

function extension(mime = "image/png") {
  return ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" })[mime] || "png";
}

function decodeImage(input) {
  const raw = input.imageDataUrl || input.imageBase64;
  if (!raw || typeof raw !== "string") throw Object.assign(new Error("imageDataUrl or imageBase64 is required"), { status: 400 });
  const match = raw.match(/^data:([^;]+);base64,(.+)$/s);
  const mime = match?.[1] || input.mimeType || "image/png";
  const data = Buffer.from(match?.[2] || raw, "base64");
  if (!data.length) throw Object.assign(new Error("Image payload is empty"), { status: 400 });
  return { data, mime };
}

function normalizeMetadata(value = {}) {
  const metadata = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const color = typeof metadata.color === "string" && HEX_COLOR.test(metadata.color) ? metadata.color.toLowerCase() : "#d8d0c2";
  const secondaryColor = typeof metadata.secondaryColor === "string" && HEX_COLOR.test(metadata.secondaryColor) ? metadata.secondaryColor.toLowerCase() : null;
  return {
    name: typeof metadata.name === "string" ? metadata.name.trim().slice(0, 120) || "New piece" : "New piece",
    part: PARTS.has(metadata.part) ? metadata.part : "upperbody",
    color,
    secondaryColor,
    description: typeof metadata.description === "string" ? metadata.description.trim().slice(0, 400) : "",
    text: typeof metadata.text === "string" ? metadata.text.trim().slice(0, 200) : "",
    backText: typeof metadata.backText === "string" ? metadata.backText.trim().slice(0, 200) : "",
    tags: Array.isArray(metadata.tags) ? metadata.tags.filter((tag) => typeof tag === "string").map((tag) => tag.trim().toLowerCase().slice(0, 40)).filter(Boolean).slice(0, 12) : [],
    boundingBox: normalizeBoundingBox(metadata.boundingBox),
  };
}

function normalizeBoundingBox(value = {}) {
  const box = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const number = (key, fallback) => Number.isFinite(Number(box[key])) ? Math.round(Number(box[key])) : fallback;
  const x = Math.max(0, Math.min(999, number("x", 0)));
  const y = Math.max(0, Math.min(999, number("y", 0)));
  const width = Math.max(1, Math.min(1000 - x, number("width", 1000 - x)));
  const height = Math.max(1, Math.min(1000 - y, number("height", 1000 - y)));
  return { x, y, width, height };
}

// 2048px is more than the AI uses; bigger photos only make every copy, upload and preview slower.
async function normalizeImage(bytes) {
  const meta = await sharp(bytes).metadata();
  if (meta.format === "png" && (!meta.orientation || meta.orientation === 1) && meta.width <= 2048 && meta.height <= 2048 && meta.space === "srgb") {
    return bytes;
  }
  return sharp(bytes).rotate().resize(2048, 2048, { fit: "inside", withoutEnlargement: true }).toColorspace("srgb").png({ compressionLevel: 3 }).toBuffer();
}

// Photos kept on disk have no alpha to keep, so JPEG stores them in a fraction of the PNG's size. Cutouts stay PNG.
const photoJpeg = (bytes) => sharp(bytes).flatten({ background: "#ffffff" }).jpeg({ quality: 90 }).toBuffer();

const previewWidth = (url) => {
  const width = Number(url.searchParams.get("w"));
  return Number.isInteger(width) && width >= 64 && width <= 2048 ? width : null;
};

// bytes is the already normalized photo (or pre-decoded raw { data, info } when cropping multiple items).
async function cropDetectedItem(normalized, boundingBox, rawSource = null) {
  const { width, height } = rawSource ? rawSource.info : await sharp(normalized).metadata();
  const box = normalizeBoundingBox(boundingBox);
  const rawLeft = (box.x / 1000) * width;
  const rawTop = (box.y / 1000) * height;
  const rawWidth = (box.width / 1000) * width;
  const rawHeight = (box.height / 1000) * height;
  const padding = Math.max(12, Math.round(Math.max(rawWidth, rawHeight) * 0.08));
  const left = Math.max(0, Math.floor(rawLeft - padding));
  const top = Math.max(0, Math.floor(rawTop - padding));
  const right = Math.min(width, Math.ceil(rawLeft + rawWidth + padding));
  const bottom = Math.min(height, Math.ceil(rawTop + rawHeight + padding));
  const source = rawSource ? sharp(rawSource.data, { raw: rawSource.info }) : sharp(normalized);
  return source.extract({ left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) }).png({ compressionLevel: 2 }).toBuffer();
}

// The key farthest from both of the garment's colors, so a white tee's green logo doesn't get a green backdrop.
export function chooseChromaKey(primary = "#808080", secondary = null) {
  const colors = [primary, secondary].filter((value) => HEX_COLOR.test(value || ""));
  const sources = (colors.length ? colors : ["#808080"]).map((value) => [1, 3, 5].map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16)));
  const candidates = [[0, 255, 0], [255, 0, 255], [0, 255, 255]];
  const distance = (color) => Math.min(...sources.map((source) => color.reduce((total, channel, index) => total + ((channel - source[index]) ** 2), 0)));
  const selected = candidates.sort((a, b) => distance(b) - distance(a))[0];
  return `#${selected.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

// side "back" makes Image 2 the existing front cutout; fromCutout means Image 1 is the piece's current cutout, not a photo.
export function buildGarmentPrompt(metadata = {}, chromaKey = "#00ff00", { transparent = false, side = "front", fromCutout = false } = {}) {
  const name = metadata.name || "clothing item";
  const category = metadata.part || "wardrobe item";
  const primary = metadata.color || "the exact visible color";
  const secondary = metadata.secondaryColor ? ` with distinct secondary color ${metadata.secondaryColor}` : "";
  const details = Array.isArray(metadata.tags) && metadata.tags.length
    ? metadata.tags.join(", ")
    : "all visible construction and design details";
  const lettering = metadata.text
    ? `\n\nText on the garment: ${metadata.text}. Reproduce every word letter for letter with the same font style, size and placement. Never substitute a different or more familiar word.`
    : "";
  const description = metadata.description ? `\nDescription: ${metadata.description}` : "";
  const subject = side === "back" ? "the BACK of this garment" : "this garment";
  const first = fromCutout
    ? `Image 1 is the current cutout of ${subject}. Recreate the same real garment as a cleaner cutout; where its text or details contradict the description and text below, follow the description and text.`
    : `Image 1 is the photo the user selected of ${subject}, cropped to it, either by itself or worn by a person.`;
  const second = side === "back"
    ? " Image 2 is the existing front cutout of the same garment: keep color, material and proportions consistent with it, but do not copy front-only details such as buttons, plackets or chest graphics onto the back."
    : fromCutout ? "" : " Image 2, when present, is the full selected photo for context on true color, texture and how the garment sits.";

  return `Use case: background-extraction
Asset type: ecommerce catalog product cutout source

Input images: ${first}${second} Reconstruct exactly this real garment from them; do not design a new one.

Primary request: Reconstruct ONLY the complete empty ${name} (${category}) as a clean, ${side === "back" ? "straight-on back view" : "front-facing"} ecommerce catalog product photograph. If a wearer is present, remove them. Remove every other garment, object, and background element. Show the complete item with no person, body, mannequin, or hanger visible.

Straighten: Lay the garment out straight and symmetrical, as if freshly steamed and neatly flat-laid. Smooth away wrinkles, creases and folds that come from how it was photographed, untwist it, and extend sleeves, legs, hoods, collars and hems naturally instead of bunched, folded over or tucked. Keep features that belong to the garment itself, such as pleats, ribbing, distressing, quilting or an intentionally crinkled fabric.

Garment fidelity: Preserve the reference garment's exact primary color ${primary}${secondary}, material and texture, silhouette, neckline, sleeves, fastenings, pattern, and distinctive details (${details}).${description} Preserve any clearly legible existing graphic or logo exactly, but do not invent or reinterpret uncertain logos, text, pockets, seams, hardware, colors, or decoration.${lettering}

Composition: Centered straight-on product view. Keep the entire garment inside the frame with generous, even padding on every side. No cropping or truncation.

Background: ${transparent
    ? `Fully transparent background with a real alpha channel: only the garment is opaque. No backdrop, floor, shadow, or reflection. Only if true transparency is impossible, use a perfectly flat uniform solid ${chromaKey} instead.`
    : `Perfectly flat, absolutely uniform solid ${chromaKey} chroma-key color, edge-to-edge. No shadows, gradient, texture, vignette, floor, horizon, reflection, or lighting variation.`}

Lighting: Neutral diffuse product lighting contained on the garment only.

Avoid: person, body, skin, hair, mannequin, hanger, props, other garments, wrinkles, folded or twisted sleeves, retail tags, cast shadow, contact shadow, reflection, watermark, caption, border, background variation, or chroma spill.

Critical: Use no ${chromaKey} anywhere in the garment. Produce exactly one complete garment with a crisp, separable outer silhouette.`;
}

function cleanupTolerance(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(18, Math.min(110, Math.round(parsed))) : 46;
}

function parseChromaChannels(key) {
  const tr = Number.parseInt(key.slice(1, 3), 16);
  const tg = Number.parseInt(key.slice(3, 5), 16);
  const tb = Number.parseInt(key.slice(5, 7), 16);
  const target = [tr, tg, tb];
  const keyed = [];
  const neutral = [];
  for (let i = 0; i < 3; i += 1) {
    if (target[i] > 200) keyed.push(i);
    else if (target[i] < 55) neutral.push(i);
  }
  return { tr, tg, tb, keyed, neutral };
}

function removeKeyedSpillFast(data, index, keyed, neutralLevel) {
  const kLen = keyed.length;
  if (kLen === 1) {
    const c0 = index + keyed[0];
    const remaining = Math.ceil(data[c0] - neutralLevel);
    if (remaining > 0) data[c0] = data[c0] > remaining ? data[c0] - remaining : 0;
    return;
  }
  if (kLen === 2) {
    const c0 = index + keyed[0];
    const c1 = index + keyed[1];
    let v0 = data[c0];
    let v1 = data[c1];
    let remaining = Math.ceil((v0 + v1) - (neutralLevel * 2));
    while (remaining > 0 && (v0 > 0 || v1 > 0)) {
      if (v0 > 0 && v1 > 0) {
        const share = Math.ceil(remaining * 0.5);
        const r0 = v0 < share ? v0 : (share < remaining ? share : remaining);
        v0 -= r0;
        remaining -= r0;
        if (remaining > 0) {
          const r1 = v1 < share ? v1 : (share < remaining ? share : remaining);
          v1 -= r1;
          remaining -= r1;
        }
      } else if (v0 > 0) {
        const r0 = v0 < remaining ? v0 : remaining;
        v0 -= r0;
        remaining -= r0;
      } else {
        const r1 = v1 < remaining ? v1 : remaining;
        v1 -= r1;
        remaining -= r1;
      }
    }
    data[c0] = v0;
    data[c1] = v1;
    return;
  }
  let sum = 0;
  for (let i = 0; i < kLen; i += 1) sum += data[index + keyed[i]];
  let remaining = Math.ceil(sum - (neutralLevel * kLen));
  let active = keyed.filter((channel) => data[index + channel] > 0);
  while (remaining > 0 && active.length) {
    const share = Math.ceil(remaining / active.length);
    const next = [];
    for (const channel of active) {
      const reduction = Math.min(data[index + channel], share, remaining);
      data[index + channel] -= reduction;
      remaining -= reduction;
      if (data[index + channel] > 0) next.push(channel);
    }
    active = next;
  }
}

function makeSpillComputer(keyed, neutral) {
  const kLen = keyed.length;
  const nLen = neutral.length;
  if (kLen === 1 && nLen === 2) {
    const k0 = keyed[0], n0 = neutral[0], n1 = neutral[1];
    return {
      levels: (data, idx) => {
        const neutralLevel = (data[idx + n0] + data[idx + n1]) * 0.5;
        return [data[idx + k0], neutralLevel];
      },
      spill: (data, idx) => data[idx + k0] - (data[idx + n0] + data[idx + n1]) * 0.5,
    };
  }
  if (kLen === 2 && nLen === 1) {
    const k0 = keyed[0], k1 = keyed[1], n0 = neutral[0];
    return {
      levels: (data, idx) => [(data[idx + k0] + data[idx + k1]) * 0.5, data[idx + n0]],
      spill: (data, idx) => (data[idx + k0] + data[idx + k1]) * 0.5 - data[idx + n0],
    };
  }
  return {
    levels: (data, idx) => {
      let ks = 0;
      for (let i = 0; i < kLen; i += 1) ks += data[idx + keyed[i]];
      let ns = 0;
      for (let i = 0; i < nLen; i += 1) ns += data[idx + neutral[i]];
      return [ks / kLen, ns / nLen];
    },
    spill: (data, idx) => {
      let ks = 0;
      for (let i = 0; i < kLen; i += 1) ks += data[idx + keyed[i]];
      let ns = 0;
      for (let i = 0; i < nLen; i += 1) ns += data[idx + neutral[i]];
      return (ks / kLen) - (ns / nLen);
    },
  };
}

// Marks the backdrop and the pixels around it: everything reachable from a fully transparent pixel through pixels
// that look like backdrop (keyish(index), e.g. shading of the key color), plus `radius` px around that for the
// blended edge. Chroma spill can only sit there; cleaning it anywhere else eats into the garment itself, e.g. navy
// turning see-through on a magenta key or a white tee's green logo being punched out.
export function edgeBand(data, width, height, keyish = () => false, radius = 4) {
  const size = width * height;
  const region = new Uint8Array(size);
  const queue = new Int32Array(size);
  let head = 0;
  let tail = 0;
  // Pass 1: mark all fully transparent pixels in region.
  for (let pixel = 0, idx = 3; pixel < size; pixel += 1, idx += 4) {
    if (data[idx] === 0) region[pixel] = 1;
  }
  // Pass 2: seed BFS only from opaque pixels directly adjacent to transparent ones (frontier only).
  // Transparent interior pixels (often 60%+ of the image) never need to enter the queue.
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const p = row + x;
      if (region[p]) continue;
      if (
        (x > 0 && region[p - 1])
        || (x < wMinus1 && region[p + 1])
        || (y > 0 && region[p - width])
        || (y < hMinus1 && region[p + width])
      ) {
        if (keyish(p << 2)) {
          region[p] = 1;
          queue[tail++] = p;
        }
      }
    }
  }
  const lastRowStart = size - width;
  while (head < tail) {
    const pixel = queue[head++];
    const x = pixel % width;
    if (x > 0) {
      const n = pixel - 1;
      if (!region[n] && keyish(n << 2)) { region[n] = 1; queue[tail++] = n; }
    }
    if (x < wMinus1) {
      const n = pixel + 1;
      if (!region[n] && keyish(n << 2)) { region[n] = 1; queue[tail++] = n; }
    }
    if (pixel >= width) {
      const n = pixel - width;
      if (!region[n] && keyish(n << 2)) { region[n] = 1; queue[tail++] = n; }
    }
    if (pixel < lastRowStart) {
      const n = pixel + width;
      if (!region[n] && keyish(n << 2)) { region[n] = 1; queue[tail++] = n; }
    }
  }
  // Cache-friendly separable linear-time square dilation with branchless interior loops.
  const horiz = new Uint8Array(size);
  const initW = radius < width ? radius : width;
  const midStartX = radius + 1;
  const midEndX = width - radius;
  const rPlus1 = radius + 1;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let count = 0;
    for (let x = 0; x < initW; x += 1) count += region[row + x];
    if (midStartX < midEndX) {
      for (let x = 0; x < midStartX; x += 1) {
        if (x + radius < width) count += region[row + x + radius];
        if (count > 0) horiz[row + x] = 1;
      }
      for (let x = midStartX; x < midEndX; x += 1) {
        count += region[row + x + radius] - region[row + x - rPlus1];
        if (count > 0) horiz[row + x] = 1;
      }
      for (let x = midEndX; x < width; x += 1) {
        if (x - rPlus1 >= 0) count -= region[row + x - rPlus1];
        if (count > 0) horiz[row + x] = 1;
      }
    } else {
      for (let x = 0; x < width; x += 1) {
        if (x + radius < width) count += region[row + x + radius];
        if (x - rPlus1 >= 0) count -= region[row + x - rPlus1];
        if (count > 0) horiz[row + x] = 1;
      }
    }
  }
  const out = new Uint8Array(size);
  const colCounts = new Int32Array(width);
  const initH = radius < height ? radius : height;
  for (let y = 0; y < initH; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) colCounts[x] += horiz[row + x];
  }
  // Merged single-pass per row: update colCounts (add/sub) and write out[row + x] in one sweep.
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    const addY = y + radius;
    const subY = y - rPlus1;
    if (addY < height && subY >= 0) {
      const addRow = addY * width;
      const subRow = subY * width;
      for (let x = 0; x < width; x += 1) {
        const c = colCounts[x] + horiz[addRow + x] - horiz[subRow + x];
        colCounts[x] = c;
        if (c > 0) out[row + x] = 1;
      }
    } else if (addY < height) {
      const addRow = addY * width;
      for (let x = 0; x < width; x += 1) {
        const c = colCounts[x] + horiz[addRow + x];
        colCounts[x] = c;
        if (c > 0) out[row + x] = 1;
      }
    } else if (subY >= 0) {
      const subRow = subY * width;
      for (let x = 0; x < width; x += 1) {
        const c = colCounts[x] - horiz[subRow + x];
        colCounts[x] = c;
        if (c > 0) out[row + x] = 1;
      }
    } else {
      for (let x = 0; x < width; x += 1) {
        if (colCounts[x] > 0) out[row + x] = 1;
      }
    }
  }
  return out;
}

const STRONG_SPILL = 60;

// Removes keyed spill from the opaque pixels of an RGBA buffer that sit in the edge band.
function removeEdgeSpill(data, band, keyed, neutral) {
  const kLen = keyed.length;
  const nLen = neutral.length;
  if (kLen === 1 && nLen === 2) {
    const k0 = keyed[0], n0 = neutral[0], n1 = neutral[1];
    for (let pixel = 0, index = 0; index < data.length; pixel += 1, index += 4) {
      if (data[index + 3] === 0 || !band[pixel]) continue;
      const neutralLevel = (data[index + n0] + data[index + n1]) * 0.5;
      const c0 = index + k0;
      const diff = data[c0] - neutralLevel;
      if (diff > 0) {
        const remaining = Math.ceil(diff);
        data[c0] = data[c0] > remaining ? data[c0] - remaining : 0;
      }
    }
    return;
  }
  if (kLen === 2 && nLen === 1) {
    const k0 = keyed[0], k1 = keyed[1], n0 = neutral[0];
    for (let pixel = 0, index = 0; index < data.length; pixel += 1, index += 4) {
      if (data[index + 3] === 0 || !band[pixel]) continue;
      const neutralLevel = data[index + n0];
      if ((data[index + k0] + data[index + k1]) * 0.5 > neutralLevel) {
        removeKeyedSpillFast(data, index, keyed, neutralLevel);
      }
    }
    return;
  }
  const { levels } = makeSpillComputer(keyed, neutral);
  for (let pixel = 0, index = 0; index < data.length; pixel += 1, index += 4) {
    if (data[index + 3] === 0 || !band[pixel]) continue;
    const [keyedLevel, neutralLevel] = levels(data, index);
    if (keyedLevel > neutralLevel) removeKeyedSpillFast(data, index, keyed, neutralLevel);
  }
}

async function frameTransparentGarmentRaw(data, info, canvasSize = 1024, occupancy = 0.88) {
  const { width, height } = info;
  const rowStride = width * 4;
  let minY = -1;
  topScan: for (let y = 0; y < height; y += 1) {
    for (let idx = y * rowStride + 3, end = (y + 1) * rowStride; idx < end; idx += 4) {
      if (data[idx] > 8) { minY = y; break topScan; }
    }
  }
  if (minY === -1) throw new Error("Background removal did not leave a visible garment");
  let maxY = minY;
  bottomScan: for (let y = height - 1; y >= minY; y -= 1) {
    for (let idx = y * rowStride + 3, end = (y + 1) * rowStride; idx < end; idx += 4) {
      if (data[idx] > 8) { maxY = y; break bottomScan; }
    }
  }
  let minX = width;
  let maxX = -1;
  for (let y = minY; y <= maxY; y += 1) {
    const rowBase = y * rowStride;
    for (let x = 0; x < minX; x += 1) {
      if (data[rowBase + (x << 2) + 3] > 8) { minX = x; break; }
    }
    for (let x = width - 1; x > maxX; x -= 1) {
      if (data[rowBase + (x << 2) + 3] > 8) { maxX = x; break; }
    }
    if (minX === 0 && maxX === width - 1) break;
  }

  const targetSize = Math.max(1, Math.round(canvasSize * Math.max(0.5, Math.min(0.96, occupancy))));
  const resized = await sharp(data, { raw: info })
    .extract({ left: minX, top: minY, width: maxX - minX + 1, height: maxY - minY + 1 })
    .resize(targetSize, targetSize, { fit: "inside", withoutEnlargement: false })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const rw = resized.info.width;
  const rh = resized.info.height;
  const left = Math.floor((canvasSize - rw) / 2);
  const top = Math.floor((canvasSize - rh) / 2);
  const canvas = Buffer.alloc(canvasSize * canvasSize * 4);
  const rowBytes = rw * 4;
  const dstStride = canvasSize * 4;
  const leftBytes = left * 4;
  for (let y = 0; y < rh; y += 1) {
    resized.data.copy(canvas, (top + y) * dstStride + leftBytes, y * rowBytes, (y + 1) * rowBytes);
  }
  return { data: canvas, info: { width: canvasSize, height: canvasSize, channels: 4 } };
}

function verifyNoChromaSpillRaw(data, info, keyed, neutral, existingBand = null) {
  const { spill, levels } = makeSpillComputer(keyed, neutral);
  // Only the backdrop's edge can carry spill; the garment's own colors may lean toward the key.
  const band = existingBand || edgeBand(data, info.width, info.height, (index) => spill(data, index) > STRONG_SPILL);
  let contaminatedPixels = 0;
  let maxSpill = 0;
  for (let pixel = 0, index = 0; index < data.length; pixel += 1, index += 4) {
    if (data[index + 3] === 0 || !band[pixel]) continue;
    const [keyedLevel, neutralLevel] = levels(data, index);
    const amount = keyedLevel > neutralLevel ? keyedLevel - neutralLevel : 0;
    if (amount > maxSpill) maxSpill = amount;
    if (amount > 1.5) contaminatedPixels += 1;
  }
  return { contaminatedPixels, maxSpill };
}

export async function processChromaBackground(bytes, key, options = {}) {
  const tolerance = cleanupTolerance(options.tolerance);
  const feather = 80;
  const toleranceSq = tolerance * tolerance;
  const featherLimit = tolerance + feather;
  const featherLimitSq = featherLimit * featherLimit;
  const { tr, tg, tb, keyed, neutral } = parseChromaChannels(key);
  const { spill: spillOf, levels: levelsOf } = makeSpillComputer(keyed, neutral);
  const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });

  // The backdrop goes first, so the band around it can be found; feathering and spill only touch that band.
  for (let index = 0; index < data.length; index += 4) {
    const dr = data[index] - tr;
    const dg = data[index + 1] - tg;
    const db = data[index + 2] - tb;
    if ((dr * dr + dg * dg + db * db) <= toleranceSq) {
      data[index] = 0;
      data[index + 1] = 0;
      data[index + 2] = 0;
      data[index + 3] = 0;
    }
  }
  // Backdrop shading beyond the tolerance is reached through near-key or strongly key-tinted pixels.
  const band = edgeBand(data, info.width, info.height, (index) => {
    const dr = data[index] - tr;
    const dg = data[index + 1] - tg;
    const db = data[index + 2] - tb;
    return (dr * dr + dg * dg + db * db) < featherLimitSq || spillOf(data, index) > STRONG_SPILL;
  });
  for (let pixel = 0, index = 0; index < data.length; pixel += 1, index += 4) {
    if (data[index + 3] === 0 || !band[pixel]) continue;
    const dr = data[index] - tr;
    const dg = data[index + 1] - tg;
    const db = data[index + 2] - tb;
    const distSq = dr * dr + dg * dg + db * db;
    if (distSq < featherLimitSq) {
      const distance = Math.sqrt(distSq);
      data[index + 3] = Math.round(data[index + 3] * ((distance - tolerance) / feather));
    }
    const [keyedLevel, neutralLevel] = levelsOf(data, index);
    const spill = keyedLevel - neutralLevel;
    if (spill > 0) {
      const spillAlpha = Math.max(0, 1 - (Math.max(0, spill - 4) / 150));
      data[index + 3] = Math.round(data[index + 3] * spillAlpha);
      removeKeyedSpillFast(data, index, keyed, neutralLevel);
    }
    if (data[index + 3] <= 8) {
      data[index] = 0;
      data[index + 1] = 0;
      data[index + 2] = 0;
      data[index + 3] = 0;
    }
  }
  // Stay in raw RGBA across framing, post-resize spill cleanup, and verification — single PNG encode at the end.
  const framed = await frameTransparentGarmentRaw(data, info);
  const { data: framedData, info: framedInfo } = framed;
  // Resizing into the frame blends edge pixels again; clean and verify against the same edge band.
  const framedBand = edgeBand(framedData, framedInfo.width, framedInfo.height, (index) => spillOf(framedData, index) > STRONG_SPILL);
  removeEdgeSpill(framedData, framedBand, keyed, neutral);
  const verification = verifyNoChromaSpillRaw(framedData, framedInfo, keyed, neutral, framedBand);
  const output = await sharp(framedData, { raw: framedInfo }).png({ compressionLevel: 3 }).toBuffer();
  return { bytes: output, verification, tolerance };
}

export async function removeChromaBackground(bytes, key, options = {}) {
  const result = await processChromaBackground(bytes, key, options);
  if (options.strict !== false && result.verification.contaminatedPixels > 1) {
    throw new Error(`Background cleanup left ${result.verification.contaminatedPixels} chroma-contaminated pixels`);
  }
  return result.bytes;
}

export async function frameTransparentGarment(bytes, canvasSize = 1024, occupancy = 0.88) {
  const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const framed = await frameTransparentGarmentRaw(data, info, canvasSize, occupancy);
  return sharp(framed.data, { raw: framed.info }).png({ compressionLevel: 3 }).toBuffer();
}

// Turns a generated image into a framed transparent cutout, keying out the chroma backdrop when it has no alpha.
async function cleanCutout(bytes, chromaKey) {
  return await hasTransparentBackground(bytes) ? frameTransparentGarment(bytes) : removeChromaBackground(bytes, chromaKey);
}

// True when an image already has a real transparent backdrop (at least 5% fully clear pixels, all four corners clear).
export async function hasTransparentBackground(bytes) {
  const meta = await sharp(bytes).metadata();
  if (!meta.hasAlpha) return false;
  const { data, info } = await sharp(bytes).extractChannel(3).raw().toBuffer({ resolveWithObject: true });
  const w = info.width;
  const h = info.height;
  if (data[0] > 8 || data[w - 1] > 8 || data[(h - 1) * w] > 8 || data[h * w - 1] > 8) return false;
  const total = data.length;
  const needed = Math.ceil(total * 0.05);
  let clear = 0;
  for (let i = 0; i < total; i += 1) {
    if (data[i] <= 8) {
      clear += 1;
      if (clear >= needed) return true;
    } else if (clear + (total - i - 1) < needed) {
      return false;
    }
  }
  return clear / total >= 0.05;
}

// Pre-rendered numbered badge overlays for garmentSheet so librsvg doesn't re-parse SVG per tile.
const sheetLabelCache = new Map();
function sheetLabel(number) {
  let promise = sheetLabelCache.get(number);
  if (!promise) {
    const svg = Buffer.from(`<svg width="96" height="96"><circle cx="48" cy="48" r="34" fill="#222"/><text x="48" y="62" font-size="40" font-family="Helvetica" font-weight="bold" fill="#fff" text-anchor="middle">${number}</text></svg>`);
    promise = sharp(svg).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    sheetLabelCache.set(number, promise);
  }
  return promise;
}

// The garments' cutouts on one light sheet, numbered in reading order, for when separate images would pass the input limit.
export async function garmentSheet(cutouts) {
  const columns = cutouts.length <= 4 ? 2 : 3;
  const cell = 768;
  const rows = Math.ceil(cutouts.length / columns);
  const tiles = await Promise.all(cutouts.map(async (bytes, index) => {
    const [{ data, info }, label] = await Promise.all([
      sharp(bytes).resize(cell - 120, cell - 120, { fit: "inside" }).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
      sheetLabel(index + 1),
    ]);
    const left = (index % columns) * cell, top = Math.floor(index / columns) * cell;
    return [
      { input: data, raw: { width: info.width, height: info.height, channels: info.channels }, left: left + Math.round((cell - info.width) / 2), top: top + Math.round((cell - info.height) / 2) },
      { input: label.data, raw: { width: label.info.width, height: label.info.height, channels: label.info.channels }, left: left + 12, top: top + 12 },
    ];
  }));
  return sharp({ create: { width: columns * cell, height: rows * cell, channels: 3, background: "#ededed" } }).composite(tiles.flat()).png({ compressionLevel: 1 }).toBuffer();
}

const PART_NAMES = { upperbody: "base top", midlayer: "mid layer", wholebody_up: "outer layer", lowerbody: "bottom", shoes: "shoes", accessories_up: "accessory" };

// Try-ons edit the user's own photo: their pose and face stay, only the clothes and the scene change. Regenerating them
// in a new pose (as a back view once did) loses who they are, so each garment is referenced by its front cutout only.
export function tryOnReferences(garments) {
  return garments.map((item) => ({ item, side: "front", image: item.image }));
}

// One try-on per day and outfit: a restyled day's new outfit starts its own instead of waiting on the stale one.
export const tryOnLock = (date, garmentIds) => `try-on:${date}:${garmentIds.join("+")}`;

const LAYER_ORDER = ["upperbody", "midlayer", "wholebody_up", "lowerbody", "shoes", "accessories_up"];
const SCENES = { warm: "a sunny, warm day outdoors", mild: "a bright, mild day", cold: "a crisp, cold day with soft winter light", rain: "an overcast, rainy-looking day on damp pavement, without rain drops on the lens" };

// Codex's image tool takes at most this many input images; beyond it, the garments share one numbered sheet.
export const IMAGE_INPUT_LIMIT = 5;

// face adds a close-up of the user's head as Image 2, so the garments start at Image 3; sheet puts them all in one image.
export function buildTryOnPrompt(plan, garments, { face = false, sheet = false } = {}) {
  const first = face ? 3 : 2;
  const describe = (item) => `exact ${PART_NAMES[item.part] || "garment"} (${item.name}).${item.text ? ` Its text reads: ${item.text}.` : ""}`;
  const references = sheet
    ? `Image ${first}: a reference sheet with every garment, each numbered in its corner:\n${garments.map((item, index) => `${index + 1}. ${describe(item)}`).join("\n")}`
    : tryOnReferences(garments).map(({ item }, index) => `Image ${index + first}: ${describe(item)}`).join("\n");
  const worn = [...garments].sort((a, b) => LAYER_ORDER.indexOf(a.part) - LAYER_ORDER.indexOf(b.part))
    .map((item) => `${PART_NAMES[item.part] || "garment"}: ${item.name}`).join("; ");
  const layered = garments.some((item) => item.part === "wholebody_up" || item.part === "midlayer")
    ? "\nLayering: base top innermost, then the mid layer, then the outer layer. The base top shows naturally a little at the neckline or below the hem of the layer over it. Only open a layer if its reference has a real full front zipper or buttons; never invent a closure."
    : "";
  return `Use case: identity-preserving clothing edit
Asset type: vertical outfit try-on photograph

Image 1: a photo of the user. This is the photo to edit.${face ? "\nImage 2: a close-up of the same person's head from Image 1, the authority for their face, hair and glasses." : ""}
${sheet ? "The last image holds" : "The remaining images are"} product cutouts of the exact garments to put on them:
${references}

Edit Image 1: replace everything the person wears, including any shoes, watch, wristband and anything they hold, with exactly this outfit and nothing else: ${worn}. Replace the background with ${SCENES[plan.weather] || "a softly lit, real-world setting"} that suits a ${plan.style} outfit, simple and softly out of focus.

Keep the person exactly as they are in Image 1: the same face and features, hair color, length and style, glasses, skin, age, height and build, and the same pose, camera angle and full-body framing from head to shoes, facing the camera. This must be unmistakably the same real person, not a lookalike: do not beautify, slim, de-age or restyle their hair. ${garments.some((item) => item.part === "shoes") ? "" : "Plain understated shoes replace theirs because no shoe reference is provided. "}Hands hang relaxed and empty.${layered}

Garment fidelity: each garment matches its cutout exactly: color, material, fit, construction, pattern, graphics, logos, proportions and closures, worn with natural drape and creases on this body. Text reads letter for letter as listed; never swap in a different or more familiar word or symbol.

Realism: one real camera photograph with natural light, true-to-life colors, natural skin texture and believable fabric; the lighting on the person matches the new scene.

Avoid: a different face or hairstyle, a new pose or back view, any of the original clothes, shoes or accessories from Image 1, hidden or redesigned garments, changed logos or text, extra layers, hats, bags or jewelry, cropped head or feet, extra people, text overlays, watermarks, a studio cutout look, or synthetic AI polish.`;
}

async function atomicJson(file, value) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  // Flushed before the rename, so a power cut can't leave a renamed but empty file.
  const handle = await open(tmp, "w");
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, file);
  } catch (error) {
    if (!["EBUSY", "EXDEV", "EPERM"].includes(error.code)) {
      await rm(tmp, { force: true });
      throw error;
    }
    await copyFile(tmp, file);
    await rm(tmp, { force: true });
  }
}

function stageState() {
  return { status: "pending", decision: null, attempts: 0, assetUrl: null, failedAssetUrl: null, cleanupPreviewUrl: null, cleanupTolerance: 46, cleanupDiagnostics: null, error: null, prompt: null, updatedAt: null };
}

const ANALYZE_PROMPT = `Identify every distinct wearable clothing item visible in this image. A photo may show one isolated garment or a person wearing several items. Return one record per actual item that should enter a wardrobe. Ignore the person's body and non-wearable background objects. Only include items the photo is clearly meant to show: what the main person wears, or garments laid out or held as the subject. Leave out other people's clothes, things on hangers, chairs or floors in the background, items mostly out of frame, and layers hidden under others. Include small accessories such as glasses, watches, wristbands, jewelry or bags only when they are the clear focus of the photo, not when they are simply worn with an outfit. For each item, include a tight bounding box around only that item using integer coordinates normalized to a 1000 by 1000 image: x and y are the top-left corner, followed by width and height. Boxes may overlap when garments overlap, but each box must focus on one distinct item. Use only these category ids: upperbody (base tops worn against the skin: t-shirts, shirts, polos, tank tops, thin long-sleeve tees), midlayer (warm layers worn over a base top: hoodies, sweatshirts, sweaters, cardigans, fleeces, zip-up hoodies), wholebody_up (outerwear: jackets, coats, rain jackets, puffers, blazers, overshirts worn as jackets), lowerbody, accessories_up, shoes. Name each item specifically enough to tell it apart from similar pieces: color, distinguishing graphic or brand, and type, e.g. "Grey ROTATION LX varsity hoodie" or "Black Dickies chest-logo tee", not "Graphic hoodie". Give a primary hex color, an optional genuinely distinct secondary hex color, and 1-4 useful lowercase detail tags. description is one or two sentences a stylist can plan with: fabric and weight, fit, warmth, formality, and notable design details. text transcribes, letter for letter, every word printed, embroidered or patched on the outside of the item with its placement and relative size (leave out size, care and inside-neck labels), e.g. 'front: large arched "ROTATION", small "LX" centered below'; use an empty string when there is no legible text.`;

const ANALYZE_SCHEMA = { type: "object", additionalProperties: false, properties: { items: { type: "array", minItems: 0, maxItems: 8, items: { type: "object", additionalProperties: false, properties: { name: { type: "string" }, part: { type: "string", enum: [...PARTS] }, color: { type: "string", pattern: "^#[0-9A-Fa-f]{6}$" }, secondaryColor: { anyOf: [{ type: "string", pattern: "^#[0-9A-Fa-f]{6}$" }, { type: "null" }] }, description: { type: "string" }, text: { type: "string" }, tags: { type: "array", items: { type: "string" }, maxItems: 4 }, boundingBox: { type: "object", additionalProperties: false, properties: { x: { type: "integer", minimum: 0, maximum: 999 }, y: { type: "integer", minimum: 0, maximum: 999 }, width: { type: "integer", minimum: 1, maximum: 1000 }, height: { type: "integer", minimum: 1, maximum: 1000 } }, required: ["x", "y", "width", "height"] } }, required: ["name", "part", "color", "secondaryColor", "description", "text", "tags", "boundingBox"] } } }, required: ["items"] };

const HEX = { type: "string", pattern: "^#[0-9A-Fa-f]{6}$" };
const FACE_SCHEMA = { type: "object", additionalProperties: false, properties: { x: { type: "integer", minimum: 0, maximum: 999 }, y: { type: "integer", minimum: 0, maximum: 999 }, width: { type: "integer", minimum: 1, maximum: 1000 }, height: { type: "integer", minimum: 1, maximum: 1000 } }, required: ["x", "y", "width", "height"] };
const DETAILS_SCHEMA = { type: "object", additionalProperties: false, properties: { description: { type: "string" }, text: { type: "string" }, backText: { type: "string" }, tags: { type: "array", items: { type: "string" }, maxItems: 4 }, color: HEX, secondaryColor: { anyOf: [HEX, { type: "null" }] } }, required: ["description", "text", "backText", "tags", "color", "secondaryColor"] };

// Re-reads a piece's details from both sides once it has a back: colors, a description covering both, and each side's text.
async function describeBothSides(ai, record, front, back) {
  const flat = (bytes) => sharp(bytes).flatten({ background: "#e8e8e8" }).jpeg({ quality: 85 }).toBuffer();
  const current = { description: record.description, text: record.text, tags: record.tags, color: record.color, secondaryColor: record.secondaryColor };
  return ai.json({ kind: "vision", schema: DETAILS_SCHEMA, images: await Promise.all([flat(front), flat(back)]), prompt: `Image 1 is the front and Image 2 the back of the same piece in a wardrobe app: ${record.name} (${record.part}).
Its current details: ${JSON.stringify(current)}
Update them so they describe the whole piece, front and back.
- description: one or two sentences for a stylist: fabric and weight, fit, warmth, formality, and notable design details on either side.
- text: every word on the outside of the FRONT, letter for letter, with placement and relative size, e.g. 'chest: small "DICKIES"'. Leave out size, care and inside-neck labels. Keep the current text unless Image 1 clearly shows otherwise. The same words can appear on both sides in different sizes and styles; then list them on each side, never move them from one to the other.
- backText: the same for the BACK, e.g. 'large "GO BROKE FOR PORSCHE" across the shoulders'. Empty when the back has no legible text.
- tags: 1-4 lowercase details.
- color: the main hex color; secondaryColor: a genuinely distinct second color across both sides, or null.` });
}

async function analyzeClothes(ai, image, feedback = []) {
  const parsed = await ai.json({ prompt: withFeedback(ANALYZE_PROMPT, feedback), images: [image], schema: ANALYZE_SCHEMA, kind: "vision" });
  if (!Array.isArray(parsed.items)) throw new Error("Clothing analysis returned an invalid clothing list");
  return parsed.items;
}

// Detects pieces, has a reviewer drop the ones the user isn't adding, and runs detection again when crops or labels are off.
async function detectClothes(ai, photo, report, run = untilApproved) {
  const { result } = await run({
    attempts: DETECT_ATTEMPTS,
    make: async (feedback) => {
      if (!feedback.length) report("Finding clothes…");
      const items = (await analyzeClothes(ai, photo, feedback)).map(normalizeMetadata);
      if (!items.length) return [];
      const rawSource = items.length > 1 ? await sharp(photo).raw().toBuffer({ resolveWithObject: true }) : null;
      return Promise.all(items.map(async (metadata) => ({ metadata, crop: await cropDetectedItem(photo, metadata.boundingBox, rawSource) })));
    },
    check: async (found) => {
      if (!found.length) return [];
      report(found.length === 1 ? "Checking the piece…" : `Checking ${found.length} pieces…`);
      const { keep, problems } = await reviewDetection(ai, { photo, found });
      // Dropped pieces leave the result in place, so a final attempt with notes still returns only kept ones.
      for (let index = found.length - 1; index >= 0; index -= 1) if (!keep[index]) found.splice(index, 1);
      return problems;
    },
    onRetry: (problems, attempt) => report(`Taking another look (${attempt}/${DETECT_ATTEMPTS}): ${problems[0]}`),
  }).catch((error) => { throw Object.assign(error, { status: 502 }); });
  return result;
}

export function wardrobeImportApi(options = {}) {
  let root;
  let jobsDir;
  let importedFile;
  let libraryAssetDir;
  let plansFile;
  let outfitDir;
  // Vite restarts the server inside the same process when the config or these scripts change, and work already in
  // flight keeps running in the old copy of this plugin. All live state is shared through globalThis, so the new copy
  // sees that work instead of resuming it a second time, and both copies queue their file writes in one line.
  const shared = (globalThis.__wardrobe ??= {});
  const running = (shared.running ??= new Map());
  const detectQueue = (shared.detectQueue ??= createQueue(2));
  const jobLock = (shared.jobLock ??= createKeyedLock());
  // Photos being searched for clothes in the background, by id. Their photo stays on disk until done, so a restart resumes them.
  const detections = (shared.detections ??= new Map());
  // Detections that finished and left the list, by id, so a retried upload doesn't search the same photo again.
  const finishedDetections = (shared.finishedDetections ??= new Map());
  // Days being styled in the background, by date; a failure stays until the app has seen it.
  const styling = (shared.styling ??= new Map());
  // One stylist at a time: each plans against the outfits the previous one saved, and Codex isn't flooded.
  const planQueue = (shared.planQueue ??= createQueue(1));
  let stylingDir;
  let previewCacheDir;
  // Small WebP previews of stored PNGs, keyed by file, width and change time.
  const previews = (shared.previews ??= new Map());
  // Stat metadata for immutable library & outfit image files (evicted on delete/write).
  const imageStatCache = new Map();
  // mtime+size-validated JSON file caches + pre-serialized response buffers.
  const jsonFileCache = new Map();
  let versionCache = null;
  let planListCache = null;
  const waiters = (shared.waiters ??= new Set());
  const releaseRunning = (key) => {
    running.delete(key);
    if (!running.size && waiters.size) {
      for (const wake of waiters) wake();
      waiters.clear();
    }
  };
  let detectionsDir;
  // Live status lines for running AI work ("Checking the cutout…"), keyed by what they belong to; the app polls them.
  const progress = (shared.progress ??= new Map());
  const say = (key, message) => { if (key) (message ? progress.set(key, message) : progress.delete(key)); };
  const waiting = (key) => (ahead) => say(key, ahead ? `Waiting in line, ${ahead} ahead…` : "Up next…");
  const queued = (key, task) => imageQueue(() => { say(key, null); return task(); }, waiting(key));
  const retrying = (key, total) => (problems, attempt) => say(key, `Retrying (${attempt}/${total}): ${problems[0]}`);
  // Background work nobody awaits: a rejection would otherwise be unhandled and stop the whole server.
  const logFailure = (what) => (error) => console.error(`${what} failed: ${error.message}`);
  const cancelled = () => Object.assign(new Error("No longer wanted"), { cancelled: true });
  const libraryFile = (url) => path.join(libraryAssetDir, path.basename(url));
  let settingsFile;

  async function readJsonCached(file, fallback, normalize = (v) => v) {
    let info;
    try { info = await stat(file); } catch (error) {
      if (error.code === "ENOENT") {
        const cached = jsonFileCache.get(file);
        if (cached && cached.stamp === "ENOENT") return cached;
        const value = normalize(fallback());
        const entry = { stamp: "ENOENT", value, jsonBuf: Buffer.from(JSON.stringify(value)) };
        jsonFileCache.set(file, entry);
        return entry;
      }
      throw error;
    }
    const stamp = `${info.mtimeMs}:${info.size}`;
    const cached = jsonFileCache.get(file);
    if (cached && cached.stamp === stamp) return cached;
    const value = normalize(JSON.parse(await readFile(file, "utf8")));
    const entry = { stamp, value, jsonBuf: Buffer.from(JSON.stringify(value)) };
    jsonFileCache.set(file, entry);
    return entry;
  }

  async function saveJsonFile(file, value) {
    await atomicJson(file, value);
    jsonFileCache.delete(file);
    planListCache = null;
  }

  async function loadSettingsCached() {
    return readJsonCached(
      settingsFile,
      () => structuredClone(DEFAULT_SETTINGS),
      (saved) => ({ ...DEFAULT_SETTINGS, ...saved, wears: { ...DEFAULT_WEARS, ...saved.wears } }),
    );
  }

  async function loadSettings() {
    return structuredClone((await loadSettingsCached()).value);
  }

  // Unknown keys and values are ignored, so an older app can't write anything the server doesn't understand.
  async function saveSettings(input) {
    return serial(async () => {
      const next = await loadSettings();
      for (const [key, allowed] of Object.entries(SETTINGS)) if (allowed.has(input?.[key])) next[key] = input[key];
      for (const [part, wears] of Object.entries(input?.wears && typeof input.wears === "object" ? input.wears : {})) {
        if (PARTS.has(part) && Number.isInteger(wears) && wears >= 1 && wears <= 10) next.wears[part] = wears;
      }
      await saveJsonFile(settingsFile, next);
      return next;
    });
  }

  // Pieces without their own wear count get the user's default for their category, so the planner sees one number.
  const withWears = (items, settings) => items.map((item) => (Number.isInteger(item.wears) ? item : { ...item, wears: settings.wears[item.part] ?? 1 }));

  // The Fast setting skips the AI reviewer and its retries for image work and detection.
  const reviewed = async (options) => (((await loadSettingsCached()).value).checks === "fast" ? untilApproved({ ...options, attempts: 1, check: () => [] }) : untilApproved(options));

  async function versionInfoCached() {
    const pkgPath = path.join(root, "package.json");
    const clPath = path.join(root, "CHANGELOG.md");
    const [pkgStat, clStat] = await Promise.all([stat(pkgPath), stat(clPath).catch(() => null)]);
    const stamp = `${pkgStat.mtimeMs}:${pkgStat.size}|${clStat ? `${clStat.mtimeMs}:${clStat.size}` : "0"}`;
    if (versionCache && versionCache.stamp === stamp) return versionCache;
    const [pkgText, clText] = await Promise.all([readFile(pkgPath, "utf8"), clStat ? readFile(clPath, "utf8").catch(() => "") : Promise.resolve("")]);
    const pkg = JSON.parse(pkgText);
    const value = { version: pkg.version, api: API_VERSION, changelog: parseChangelog(clText) };
    versionCache = { stamp, value, jsonBuf: Buffer.from(JSON.stringify(value)) };
    return versionCache;
  }

  // The photo of the user that try-ons dress, uploaded from the phone instead of copied onto the Mac.
  async function saveModelReference(input) {
    const photo = await sharp(decodeImage(input).data).rotate().resize(2048, 2048, { fit: "inside", withoutEnlargement: true }).toColorspace("srgb").png().toBuffer();
    const file = path.resolve(root, setting("WARDROBE_MODEL_REFERENCE", "data/model-reference.png"));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, photo);
    return setupStatus();
  }
  shared.writeQueue ??= Promise.resolve();
  // Serializes read-modify-write cycles on library.json and plans.json.
  const serial = (task) => (shared.writeQueue = shared.writeQueue.then(task, task));
  const setting = (name, fallback = "") => options.env?.[name] || process.env[name] || fallback;
  const ai = createAIProvider(setting);
  // Image work (cutouts, try-ons) runs a few at a time so the Mac and the plan's rate limits aren't swamped; the rest wait in line.
  const imageQueue = (shared.imageQueue ??= createQueue(Math.max(1, Number(setting("WARDROBE_AI_CONCURRENCY", "2")) || 2)));

  async function setupStatus() {
    const { provider, hasApiKey, hasCodex } = await ai.status();
    const referenceSetting = setting("WARDROBE_MODEL_REFERENCE", "data/model-reference.png");
    const referencePath = path.resolve(root, referenceSetting);
    let hasModelReference = false;
    try {
      hasModelReference = (await stat(referencePath)).isFile();
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    return {
      // The photo of the user is optional: without it imports stop after the cutout.
      ready: Boolean(provider),
      provider,
      hasApiKey,
      hasCodex,
      hasModelReference,
      modelReference: referenceSetting,
    };
  }

  async function loadJob(id) {
    if (!/^[a-f0-9-]{36}$/i.test(id)) return null;
    try { return JSON.parse(await readFile(path.join(jobsDir, id, "job.json"), "utf8")); }
    catch (error) {
      if (error.code === "ENOENT") return null;
      // One damaged job must not take the list or the server's startup down with it; its folder is left for inspection.
      if (error instanceof SyntaxError) { console.warn(`Skipping unreadable job ${id}: ${error.message}`); return null; }
      throw error;
    }
  }

  async function saveJob(job) {
    job.updatedAt = new Date().toISOString();
    await atomicJson(path.join(jobsDir, job.id, "job.json"), job);
  }

  async function loadImportedCached() {
    return readJsonCached(importedFile, () => []);
  }

  async function loadImported() {
    return structuredClone((await loadImportedCached()).value);
  }

  async function loadPlansCached() {
    return readJsonCached(plansFile, () => ({}));
  }

  async function loadPlans() {
    return structuredClone((await loadPlansCached()).value);
  }

  async function planList(plans, preloadedItems = null, preloadedSettings = null) {
    const [rawItems, settings] = preloadedItems && preloadedSettings
      ? [preloadedItems, preloadedSettings]
      : await Promise.all([loadImportedCached().then((e) => e.value), loadSettingsCached().then((e) => e.value)]);
    const items = withWears(rawItems, settings);
    const repeatsByDate = repeatedGarmentsForAll(plans, items);
    return Object.values(plans)
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
      .map((plan) => ({ ...plan, repeats: repeatsByDate.get(plan.date) || [] }));
  }

  async function planListCached() {
    const [plansEntry, libEntry, settingsEntry] = await Promise.all([loadPlansCached(), loadImportedCached(), loadSettingsCached()]);
    const stamp = `${plansEntry.stamp}|${libEntry.stamp}|${settingsEntry.stamp}`;
    if (planListCache && planListCache.stamp === stamp) return planListCache;
    const value = await planList(plansEntry.value, libEntry.value, settingsEntry.value);
    planListCache = { stamp, value, jsonBuf: Buffer.from(JSON.stringify(value)) };
    return planListCache;
  }

  async function planOutfits(input) {
    if (!Array.isArray(input.days) || !input.days.length || input.days.length > 31) throw Object.assign(new Error("days must list 1-31 days"), { status: 400 });
    const days = input.days.map((day) => ({
      date: typeof day?.date === "string" && DATE.test(day.date) && !Number.isNaN(Date.parse(day.date)) ? day.date : null,
      style: typeof day?.style === "string" ? day.style.trim().slice(0, 80) || "everyday" : "everyday",
      weather: WEATHERS.has(day?.weather) ? day.weather : "auto",
      palette: PALETTES.has(day?.palette) ? day.palette : "any",
      include: typeof day?.include === "string" && day.include ? day.include : undefined,
      note: typeof day?.note === "string" ? day.note.trim().slice(0, 200) : "",
      replace: typeof day?.replace === "string" ? day.replace : undefined,
    }));
    if (days.some((day) => !day.date) || new Set(days.map((day) => day.date)).size !== days.length) throw Object.assign(new Error("Each day needs a unique YYYY-MM-DD date"), { status: 400 });
    const library = withWears(await loadImported(), await loadSettings());
    const items = library.filter((item) => !item.unavailable);
    if (!items.some((item) => item.part === "upperbody") || !items.some((item) => item.part === "lowerbody")) {
      throw Object.assign(new Error("Plan needs at least one available top and one available bottom"), { status: 409 });
    }
    for (const day of days) {
      if (day.include && !items.some((item) => item.id === day.include)) {
        throw Object.assign(new Error(`${library.find((item) => item.id === day.include)?.name || "That piece"} is in the wash or was removed`), { status: 409 });
      }
    }
    const plans = await loadPlans();
    // A swap keeps the rest of the day's outfit (whatever is still available) and only changes one piece.
    const swapBasis = new Map();
    for (const day of days) {
      const current = plans[day.date]?.garmentIds || [];
      if (!current.includes(day.replace)) { delete day.replace; continue; }
      swapBasis.set(day.date, current.join("+"));
      day.keep = current.filter((id) => id !== day.replace && items.some((item) => item.id === id));
      const part = library.find((item) => item.id === day.replace)?.part;
      if (!items.some((item) => item.part === part && item.id !== day.replace)) throw Object.assign(new Error(`No other ${PART_NAMES[part] || "piece"} to swap in`), { status: 409 });
    }
    // A day that already has an outfit is a restyle: the current one comes first, then ones seen before it.
    for (const day of days) {
      const current = plans[day.date];
      if (current && !day.replace) day.avoid = [current.garmentIds, ...(current.tried || []).toReversed()].slice(0, 5);
    }
    const prompt = buildPlanPrompt({ items, days, history: historyFor(plans, days.map((day) => day.date)) });
    const report = (message) => days.forEach((day) => say(`plan:${day.date}`, message));
    let planned;
    let leftover;
    // The stylist sees what it chose last time next to the rules that choice broke, so it can fix those days instead of starting over.
    let previous = null;
    try {
      ({ result: planned, problems: leftover } = await untilApproved({
        attempts: PLAN_ATTEMPTS,
        make: (feedback) => ai.json({ prompt: feedback.length ? `${prompt}\n\n${previous ? `Your previous attempt: ${JSON.stringify(previous.map(({ date, garmentIds }) => ({ date, garmentIds })))}\n` : ""}It broke these rules; fix them: ${feedback.join("; ")}.` : prompt, schema: planSchema, effort: setting("PLANNER_REASONING_EFFORT", "medium") })
          .then((result) => (previous = validatePlan(result, { items, days }))),
        check: (planned) => {
          const fresh = planned.filter((plan) => !days.find((day) => day.date === plan.date)?.replace);
          return [...planIssues(plans, planned, items), ...swapIssues(days, planned, library), ...layerIssues(days, planned, items), ...includeIssues(days, planned),
            ...restyleIssues(days, planned, items), ...pairIssues(plans, fresh, items), ...rotationIssues(plans, fresh, items, days)];
        },
        onRetry: (problems, attempt) => report(`Restyling to fix ${problems.length === 1 ? "a clash" : `${problems.length} clashes`} (${attempt}/${PLAN_ATTEMPTS})…`),
      }));
    } catch (error) {
      // AI and validation failures are upstream problems the app should be able to show, not opaque 500s.
      throw Object.assign(error, { status: 502 });
    } finally {
      report(null);
    }
    if (leftover.length) console.warn(`Planned ${days.map((day) => day.date).join(", ")} with soft rules still broken: ${leftover.join("; ")}`);
    // Repeats are soft rules, but a swap that changed more than the one piece would overwrite the user's outfit.
    if (swapIssues(days, planned, library).length) throw Object.assign(new Error("The stylist couldn't swap just that piece. Try again."), { status: 502 });
    return serial(async () => {
      // Pieces may have been removed or put in the wash while the stylist ran.
      const available = (await loadImported()).filter((item) => !item.unavailable);
      try { planned = validatePlan({ outfits: planned }, { items: available, days }); }
      catch (error) { throw Object.assign(error, { message: "Your closet changed while styling. Try again.", status: 409 }); }
      const fresh = await loadPlans();
      // Another restyle or swap of the same day finished first; this swap was based on the old outfit.
      if ([...swapBasis].some(([date, basis]) => (fresh[date]?.garmentIds || []).join("+") !== basis)) {
        throw Object.assign(new Error("This outfit changed while swapping. Try again."), { status: 409 });
      }
      const createdAt = new Date().toISOString();
      const replacedTryOns = planned.map((plan) => fresh[plan.date]?.tryOn?.image);
      for (const plan of planned) {
        // Earlier outfits for the day, so restyling again doesn't swing back to one of them.
        const old = fresh[plan.date];
        const tried = old ? [...(old.tried || []), old.garmentIds].slice(-5) : undefined;
        fresh[plan.date] = { ...plan, createdAt, ...(tried && { tried }) };
      }
      await saveJsonFile(plansFile, fresh);
      await Promise.all(replacedTryOns.map(removeOutfitImage));
      return await planList(fresh);
    });
  }

  // Read-modify-write of one library record; returns the updated record or null if it is gone.
  function updateRecord(id, change) {
    return serial(async () => {
      const records = await loadImported();
      const record = records.find((item) => item.id === id);
      if (!record) return null;
      await change(record);
      await saveJsonFile(importedFile, records);
      return record;
    });
  }

  async function editRecord(id, input) {
    // Invalid values are ignored rather than normalized to defaults, so a bad category never turns a piece into a top.
    const valid = { name: (value) => typeof value === "string", part: (value) => PARTS.has(value), color: (value) => HEX_COLOR.test(value), secondaryColor: (value) => value === null || HEX_COLOR.test(value), description: (value) => typeof value === "string", text: (value) => typeof value === "string", backText: (value) => typeof value === "string", tags: Array.isArray, wears: (value) => value === null || (Number.isInteger(value) && value >= 1 && value <= 10) };
    const fields = Object.keys(valid).filter((key) => key in input && valid[key](input[key]));
    const record = await updateRecord(id, (record) => {
      const metadata = normalizeMetadata({ ...record, ...Object.fromEntries(fields.map((key) => [key, input[key]])) });
      Object.assign(record, { name: metadata.name, part: metadata.part, color: metadata.color, secondaryColor: metadata.secondaryColor, description: metadata.description, text: metadata.text, backText: metadata.backText, tags: metadata.tags, palette: [metadata.color, metadata.secondaryColor].filter(Boolean) });
      // null goes back to the category default.
      if (input.wears === null) delete record.wears;
      else if (fields.includes("wears")) record.wears = input.wears;
    });
    if (!record) throw Object.assign(new Error("Imported wardrobe item not found"), { status: 404 });
    return record;
  }

  // Makes a side's cutout again in the background like any other generation: from a new photo, else the photo kept
  // for that side, else its current cutout (older pieces kept no photo). A new photo is kept for the next redo.
  async function startCutout(id, side, input) {
    // input.photo is a pending upload resumed after a restart, stored as JPEG (older ones as PNG).
    const upload = input.photo ? await normalizeImage(input.photo) : (input.imageDataUrl || input.imageBase64 ? await normalizeImage(decodeImage(input).data) : null);
    const sourceKey = side === "back" ? "backSourceImage" : "sourceImage";
    const imageKey = side === "back" ? "backImage" : "image";
    if (!upload && side === "back" && !(await loadImported()).find((record) => record.id === id)?.backImage) {
      throw Object.assign(new Error("Add a photo of the back first"), { status: 400 });
    }
    const direction = typeof input.direction === "string" ? input.direction.trim().slice(0, 600) : "";
    const lock = `${side}:${id}`;
    if (running.has(lock)) throw Object.assign(new Error(side === "back" ? "The back is already being cut out" : "The cutout is already being redone"), { status: 409 });
    // Reserved before any await so a second request can't start a duplicate generation.
    running.set(lock, null);
    // A new photo is saved first, so a restart can still finish this cutout.
    const pendingFile = upload ? `${id}-${side}-pending.jpg` : null;
    const record = await (async () => {
      if (pendingFile) await writeFile(libraryFile(pendingFile), await photoJpeg(upload));
      return updateRecord(id, (record) => { record[side] = { status: "processing", pending: pendingFile, direction: direction || null }; });
    })().catch((error) => { releaseRunning(lock); throw error; });
    if (!record) {
      releaseRunning(lock);
      throw Object.assign(new Error("Imported wardrobe item not found"), { status: 404 });
    }
    const key = `cutout:${id}`;
    const task = queued(key, async () => {
      try {
        const chromaKey = chooseChromaKey(record.color, record.secondaryColor);
        const transparent = (await ai.status()).provider === "codex";
        const front = await normalizeImage(await readFile(libraryFile(record.image)));
        const current = side === "front" ? front : record.backImage ? await readFile(libraryFile(record.backImage)).then(normalizeImage) : null;
        const kept = !upload && record[sourceKey] ? await readFile(libraryFile(record[sourceKey])).then(normalizeImage).catch(() => null) : null;
        const photo = upload || kept || current;
        const fromCutout = photo === current;
        // The front's text describes the front only; the back photo speaks for itself.
        const metadata = side === "back" ? { ...record, name: `${record.name}, back view`, text: record.backText || "" } : record;
        let prompt = buildGarmentPrompt(metadata, chromaKey, { transparent, side, fromCutout });
        if (direction) prompt += `\nUser regeneration direction: ${direction}`;
        const images = side === "back"
          ? [{ data: photo, role: fromCutout ? "the current cutout of the back of the garment to recreate" : "the user's photo of the back of the garment; reproduce this exact back" }, { data: front, role: "the existing front cutout of the same garment, for consistency only" }]
          : [{ data: photo, role: fromCutout ? "the current cutout of the garment to recreate" : "the user's photo of the garment; reproduce this exact garment" }];
        const { result, problems } = await reviewed({
          attempts: CUTOUT_ATTEMPTS,
          make: async (feedback) => {
            // Deleted, or its back removed, while it waited or retried.
            if ((await loadImported()).find((item) => item.id === id)?.[side]?.status !== "processing") throw cancelled();
            return cleanCutout(await ai.editImage({ size: "1024x1024", quality: setting("OPENAI_IMAGE_QUALITY", "high"), transparent, prompt: withFeedback(prompt, feedback), images }), chromaKey);
          },
          check: (cutout) => { say(key, "Checking the cutout…"); return reviewCutout(ai, { photo, cutout, metadata, side, referenceIsCutout: fromCutout }); },
          onRetry: retrying(key, CUTOUT_ATTEMPTS),
        });
        // A back adds colors, text and details the front alone didn't show.
        let details = null;
        if (side === "back") {
          say(key, "Updating its details…");
          details = await describeBothSides(ai, record, front, result).catch((error) => { console.warn(`Back details skipped: ${error.message}`); return null; });
        }
        const stamp = Date.now();
        const file = `${id}-${side === "back" ? "back" : "garment"}-${stamp}.png`;
        const sourceFile = upload ? `${id}-${side}-source-${stamp}${path.extname(pendingFile)}` : null;
        await writeFile(path.join(libraryAssetDir, file), result);
        if (sourceFile) await rename(libraryFile(pendingFile), libraryFile(sourceFile));
        // removeBack clears the processing status; then this result is stale and is thrown away.
        let previous = [];
        let removed = false;
        const updated = await updateRecord(id, (record) => {
          if (record[side]?.status !== "processing") { removed = true; return; }
          previous = [record[imageKey], sourceFile && record[sourceKey]];
          record[imageKey] = `${LIBRARY_ASSET_ROOT}/${file}`;
          if (sourceFile) record[sourceKey] = `${LIBRARY_ASSET_ROOT}/${sourceFile}`;
          if (side === "front") record.thumbnail = record.image;
          if (details) {
            const metadata = normalizeMetadata({ ...record, ...details });
            Object.assign(record, { description: metadata.description, text: metadata.text, backText: metadata.backText, tags: metadata.tags, color: metadata.color, secondaryColor: metadata.secondaryColor, palette: [metadata.color, metadata.secondaryColor].filter(Boolean) });
          }
          record[side] = { status: "ready", warnings: problems, updatedAt: new Date().toISOString() };
        });
        if (!updated) removed = true;
        const stale = removed ? [file, sourceFile] : previous;
        await Promise.all(stale.filter(Boolean).map((name) => {
          const target = libraryFile(name);
          imageStatCache.delete(target);
          return rm(target, { force: true });
        }));
      } catch (error) {
        await updateRecord(id, (record) => { if (record[side]?.status === "processing") record[side] = { status: "failed", error: error.message, updatedAt: new Date().toISOString() }; });
        if (pendingFile) await rm(libraryFile(pendingFile), { force: true });
      } finally {
        say(key, null);
      }
    }).catch(logFailure(`The ${side} cutout of ${id}`)).finally(() => releaseRunning(lock));
    running.set(lock, task);
    return record;
  }

  async function removeBack(id) {
    let previous = null;
    const record = await updateRecord(id, (record) => { previous = [record.backImage, record.backSourceImage]; record.backImage = null; record.backSourceImage = null; record.back = null; });
    if (!record) throw Object.assign(new Error("Imported wardrobe item not found"), { status: 404 });
    await Promise.all(previous.filter(Boolean).map((image) => {
      const target = libraryFile(image);
      imageStatCache.delete(target);
      return rm(target, { force: true });
    }));
    return record;
  }

  async function readModelReference() {
    const modelPath = path.resolve(root, setting("WARDROBE_MODEL_REFERENCE", "data/model-reference.png"));
    try {
      return await readFile(modelPath);
    } catch (error) {
      if (error.code === "ENOENT") throw Object.assign(new Error("Add a photo of yourself at data/model-reference.png on your Mac to try outfits on."), { status: 409 });
      throw error;
    }
  }

  // A close-up of the user's head from the reference photo, where the face is often small; cached until the photo changes.
  // null when the AI can't find a face, and try-ons go on without it; an empty cache file remembers that for this photo.
  async function readFaceReference(reference) {
    const modelPath = path.resolve(root, setting("WARDROBE_MODEL_REFERENCE", "data/model-reference.png"));
    const facePath = modelPath.replace(/(\.[a-z]+)?$/i, "-face.png");
    const [photo, cached] = await Promise.all([stat(modelPath), stat(facePath).catch(() => null)]);
    if (cached && cached.mtimeMs >= photo.mtimeMs) return cached.size ? readFile(facePath) : null;
    try {
      const source = await sharp(reference).rotate().png().toBuffer();
      const { width, height } = await sharp(source).metadata();
      const box = await ai.json({ kind: "vision", schema: FACE_SCHEMA, images: [await sharp(source).resize(1024, 1024, { fit: "inside" }).png().toBuffer()],
        prompt: "Find the main person's head in this photo. Return a tight box around the whole head: hair, ears, glasses and chin. Use integers normalized to a 1000 by 1000 image: x and y are the top-left corner, then width and height." });
      // Room around the head for the neck and hair, kept square.
      const side = Math.max(box.width * width, box.height * height) / 1000 * 1.6;
      const left = Math.max(0, Math.round((box.x + box.width / 2) * width / 1000 - side / 2));
      const top = Math.max(0, Math.round((box.y + box.height / 2) * height / 1000 - side / 2));
      const size = Math.round(Math.min(side, width - left, height - top));
      if (size < 32) { await writeFile(facePath, ""); return null; }
      const face = await sharp(source).extract({ left, top, width: size, height: size }).resize(768, 768, { kernel: "lanczos3" }).png().toBuffer();
      await writeFile(facePath, face);
      return face;
    } catch (error) {
      console.warn(`Couldn't crop the face from the reference photo: ${error.message}`);
      return null;
    }
  }

  const removeOutfitImage = (image) => {
    if (!image) return;
    const target = path.join(outfitDir, path.basename(image));
    imageStatCache.delete(target);
    return rm(target, { force: true });
  };

  // Saves try-on progress only if the plan still has the same garments; a restyle discards stale results.
  function saveTryOn(date, key, tryOn) {
    return serial(async () => {
      const plans = await loadPlans();
      const plan = plans[date];
      if (!plan || plan.garmentIds.join("+") !== key) return await removeOutfitImage(tryOn.image);
      const previous = plan.tryOn?.image;
      plan.tryOn = { ...tryOn, updatedAt: new Date().toISOString() };
      await saveJsonFile(plansFile, plans);
      if (previous !== plan.tryOn.image) await removeOutfitImage(previous);
    });
  }

  async function startTryOn(date) {
    const plan = (await loadPlans())[date];
    if (!plan) throw Object.assign(new Error("No outfit planned for that day"), { status: 404 });
    const reference = await readModelReference();
    const library = await loadImported();
    const garments = plan.garmentIds.map((id) => library.find((item) => item.id === id));
    if (garments.some((item) => !item?.image)) throw Object.assign(new Error("A piece in this outfit was removed. Restyle the day first."), { status: 409 });
    const lock = tryOnLock(date, plan.garmentIds);
    if (!running.has(lock)) {
      // Reserved before any await so a second request can't start a duplicate generation.
      running.set(lock, null);
      const key = plan.garmentIds.join("+");
      await saveTryOn(date, key, { status: "processing" }).catch((error) => { releaseRunning(lock); throw error; });
      const status = `tryon:${date}`;
      const task = queued(status, async () => {
        try {
          const face = await readFaceReference(reference);
          const images = [{ data: reference, role: "identity reference: the exact person to dress" }, ...(face ? [{ data: face, role: "identity close-up: the same person's face and hair" }] : [])];
          const cutouts = await Promise.all(tryOnReferences(garments).map(({ image }) => readFile(libraryFile(image))));
          const sheet = images.length + cutouts.length > IMAGE_INPUT_LIMIT;
          if (sheet) images.push({ data: await garmentSheet(cutouts), role: "reference sheet of every garment to wear, numbered" });
          else garments.forEach((item, index) => images.push({ data: cutouts[index], role: `exact ${PART_NAMES[item.part] || "garment"} to wear: ${item.name} (transparent cutout)` }));
          const inputs = await Promise.all(images.map(async (image) => ({ ...image, data: await normalizeImage(image.data) })));
          const worn = garments.map((item, index) => ({ name: item.name, text: item.text, image: cutouts[index] }));
          const { result: bytes, problems } = await reviewed({
            attempts: TRY_ON_ATTEMPTS,
            make: async (feedback) => {
              // Restyled or removed while it waited or retried: the result would only be thrown away.
              if ((await loadPlans())[date]?.garmentIds.join("+") !== key) throw cancelled();
              return ai.editImage({ size: "1024x1536", quality: setting("OPENAI_IMAGE_QUALITY", "high"), images: inputs, prompt: withFeedback(buildTryOnPrompt(plan, garments, { face: Boolean(face), sheet }), feedback) });
            },
            check: (image) => { say(status, "Checking the photo…"); return reviewWorn(ai, { person: reference, face, image, garments: worn }); },
            onRetry: retrying(status, TRY_ON_ATTEMPTS),
          });
          await mkdir(outfitDir, { recursive: true });
          const file = `${date}-${Date.now()}.png`;
          await writeFile(path.join(outfitDir, file), bytes);
          await saveTryOn(date, key, { status: "ready", image: `/api/import/outfits/${file}`, warnings: problems });
        } catch (error) {
          await saveTryOn(date, key, { status: "failed", error: error.message });
        } finally {
          say(status, null);
        }
      }).catch(logFailure(`The try-on for ${date}`)).finally(() => releaseRunning(lock));
      running.set(lock, task);
    }
    return (await planListCached()).value;
  }

  // Held open until every running generation finishes (capped), so a phone's background download can wake it.
  // Event-driven: resolves immediately when running empties or the client disconnects instead of polling every 2s.
  async function waitForWork(since, gone = () => false, onClose = null) {
    if (running.size && !gone()) {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, 10 * 60 * 1000);
        waiters.add(done);
        onClose?.(done);
      });
    }
    if (gone()) return null;
    // Taken before reading results: the next wait starts here, so nothing finishing in between is missed.
    const cursor = Date.now();
    const [ids, plansEntry, libEntry] = await Promise.all([
      readdir(jobsDir).catch(() => []),
      loadPlansCached(),
      loadImportedCached(),
    ]);
    const jobs = (await Promise.all(ids.map((id) => loadJob(id)))).filter((job) => job && job.status !== "complete");
    const reviews = jobs.filter((job) => [job.stages.crop, job.stages.garment].some((stage) => stage?.status === "review" || stage?.status === "failed")).length;
    const tryOns = Object.values(plansEntry.value)
      .filter((plan) => plan.tryOn && plan.tryOn.status !== "processing" && Date.parse(plan.tryOn.updatedAt) >= since)
      .map((plan) => ({ date: plan.date, name: plan.name, status: plan.tryOn.status }));
    const backs = libEntry.value.flatMap((record) => ["back", "front"]
      .filter((side) => record[side] && record[side].status !== "processing" && Date.parse(record[side].updatedAt) >= since)
      .map((side) => ({ name: record.name, status: record[side].status, side })));
    return { busy: running.size > 0, reviews, tryOns, backs, cursor };
  }

  // One review job per detected piece, starting at its crop. The full photo is only context, so each job keeps it as JPEG.
  async function createJobs(photo, detected) {
    if (!detected.length) return [];
    const original = await photoJpeg(photo);
    return Promise.all(detected.map(async ({ metadata, crop }) => {
      const id = randomUUID();
      const dir = path.join(jobsDir, id);
      await mkdir(dir, { recursive: true });
      const originalFile = "original.jpg";
      const cropFile = "crop.png";
      await Promise.all([
        writeFile(path.join(dir, originalFile), original),
        writeFile(path.join(dir, cropFile), crop),
      ]);
      const now = new Date().toISOString();
      const cropStage = { ...stageState(), status: "review", assetUrl: `${ASSET_ROOT}/${id}/${cropFile}`, updatedAt: now };
      const job = { id, status: "active", metadata, stages: { crop: cropStage, garment: stageState(), modeled: stageState() }, createdAt: now, updatedAt: now, internal: { originalFile, cropFile, originalMime: "image/jpeg" } };
      job.originalAssetUrl = `${ASSET_ROOT}/${id}/${originalFile}`;
      await saveJob(job);
      return job;
    }));
  }

  // Finds clothes in a photo in the background, so a phone that sleeps or loses Wi-Fi mid-way loses nothing.
  // A retried upload with the same id joins the detection already there instead of starting a second one.
  async function startDetection(photo, clientId) {
    const id = clientId || randomUUID();
    if (detections.has(id)) return detections.get(id);
    if (finishedDetections.has(id)) return finishedDetections.get(id);
    // Listed before the photo is saved, so a retry arriving meanwhile joins this detection.
    const detection = { id, status: "working", message: null, found: 0, error: null, updatedAt: Date.now() };
    detections.set(id, detection);
    const file = path.join(detectionsDir, `${id}.png`);
    await writeFile(file, photo).catch((error) => { detections.delete(id); throw error; });
    return runDetection(id, file, photo, detection);
  }

  function runDetection(id, file, photo, detection = { id, status: "working", message: null, found: 0, error: null, updatedAt: Date.now() }) {
    detections.set(id, detection);
    const report = (message) => Object.assign(detection, { message, updatedAt: Date.now() });
    const task = detectQueue(async () => {
      report(null);
      try {
        const jobs = await createJobs(photo, await detectClothes(ai, photo, report, reviewed));
        Object.assign(detection, { status: "done", found: jobs.length, message: null, updatedAt: Date.now() });
      } catch (error) {
        Object.assign(detection, { status: "failed", error: error.message, message: null, updatedAt: Date.now() });
      } finally {
        await rm(file, { force: true });
      }
    }, (ahead) => report(ahead ? `Waiting in line, ${ahead} ahead…` : "Up next…"));
    running.set(`detect:${id}`, task);
    task.finally(() => releaseRunning(`detect:${id}`)).catch(logFailure(`Detection ${id}`));
    return detection;
  }

  // Finished detections that found pieces disappear after a minute; failures and empty photos wait to be dismissed.
  function detectionList() {
    for (const [id, detection] of detections) {
      if (detection.status === "done" && detection.found > 0 && Date.now() - detection.updatedAt > 60 * 1000) {
        detections.delete(id);
        finishedDetections.set(id, detection);
      }
    }
    for (const [id, detection] of finishedDetections) if (Date.now() - detection.updatedAt > 60 * 60 * 1000) finishedDetections.delete(id);
    return [...detections.values()];
  }

  // Runs one stylist at a time, showing the others' place in line on each of their days.
  function queuedPlan(input) {
    const dates = Array.isArray(input.days) ? input.days.map((day) => day?.date) : [];
    const report = (message) => dates.forEach((date) => say(`plan:${date}`, message));
    return planQueue(() => { report(null); return planOutfits(input); }, (ahead) => report(ahead ? `Waiting in line, ${ahead} ahead…` : "Up next…"));
  }

  // Styles days in the background; the app polls the list and the plans. The request is kept on disk until it
  // finishes, so a restart styles those days again instead of silently dropping them.
  async function startStyling(input, saved = null) {
    const dates = Array.isArray(input.days) ? input.days.map((day) => day?.date) : [];
    if (!dates.length || dates.some((date) => typeof date !== "string" || !DATE.test(date))) throw Object.assign(new Error("Each day needs a YYYY-MM-DD date"), { status: 400 });
    if (dates.some((date) => styling.get(date)?.status === "working")) throw Object.assign(new Error("That day is already being styled"), { status: 409 });
    for (const date of dates) styling.set(date, { date, status: "working", error: null });
    const file = saved || path.join(stylingDir, `${randomUUID()}.json`);
    if (!saved) await writeFile(file, JSON.stringify(input)).catch((error) => { dates.forEach((date) => styling.delete(date)); throw error; });
    const key = `plan:${dates.join(",")}`;
    const task = queuedPlan(input).then(
      () => dates.forEach((date) => styling.delete(date)),
      (error) => dates.forEach((date) => styling.set(date, { date, status: "failed", error: error.message })),
    ).finally(() => rm(file, { force: true }));
    running.set(key, task);
    task.finally(() => releaseRunning(key)).catch(logFailure(`Styling ${dates.join(", ")}`));
    return [...styling.values()];
  }

  // Files that change in place are sent with no-cache and an ETag, so the client revalidates and gets a 304 when unchanged.
  async function sendImage(req, res, file, width, cacheControl) {
    const isImmutable = cacheControl.includes("immutable");
    let meta = isImmutable ? imageStatCache.get(file) : null;
    if (!meta) {
      const info = await stat(file);
      meta = { size: info.size, mtimeMs: info.mtimeMs, mtimeUtc: info.mtime.toUTCString() };
      if (isImmutable) {
        imageStatCache.set(file, meta);
        if (imageStatCache.size > 1000) imageStatCache.delete(imageStatCache.keys().next().value);
      }
    }
    const etag = `W/"${meta.size}-${Math.round(meta.mtimeMs)}-${width || 0}"`;
    res.setHeader("Cache-Control", cacheControl);
    res.setHeader("ETag", etag);
    res.setHeader("Last-Modified", meta.mtimeUtc);
    if (req.headers["if-none-match"] === etag) {
      res.statusCode = 304;
      return res.end();
    }
    if (!width) {
      res.setHeader("Content-Type", ({ ".svg": "image/svg+xml", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" })[path.extname(file).toLowerCase()] || "image/png");
      res.setHeader("Content-Length", meta.size);
      return pipeline(createReadStream(file), res).catch(() => {});
    }
    // Kept as promises in memory LRU + persisted to disk cache, so restarts never re-encode previews.
    const cacheKey = `${file}:${width}:${meta.mtimeMs}`;
    let bytes = previews.get(cacheKey);
    if (bytes) {
      previews.delete(cacheKey);
    } else {
      const diskFile = previewCacheDir ? path.join(previewCacheDir, `${createHash("sha1").update(cacheKey).digest("hex")}.webp`) : null;
      bytes = (async () => {
        if (diskFile) {
          const cached = await readFile(diskFile).catch(() => null);
          if (cached) return cached;
        }
        const encoded = await sharp(file)
          .resize({ width, height: width, fit: "inside", withoutEnlargement: true })
          .webp({ quality: 82, effort: 2 })
          .toBuffer();
        if (diskFile) {
          const tmp = `${diskFile}.${randomUUID()}.tmp`;
          await writeFile(tmp, encoded).then(() => rename(tmp, diskFile)).catch(() => rm(tmp, { force: true }).catch(() => {}));
        }
        return encoded;
      })();
    }
    previews.set(cacheKey, bytes);
    if (previews.size > 400) previews.delete(previews.keys().next().value);
    // Promise.resolve: an older copy of this plugin (before a Vite restart) cached plain buffers.
    const data = await Promise.resolve(bytes).catch((error) => { previews.delete(cacheKey); throw error; });
    res.setHeader("Content-Type", "image/webp");
    res.setHeader("Content-Length", data.length);
    return res.end(data);
  }

  function persistImported(job, includeModeled = false) {
    return serial(() => writeImported(job, includeModeled));
  }

  async function writeImported(job, includeModeled) {
    const id = `import-${job.id}`;
    await mkdir(libraryAssetDir, { recursive: true });
    const garmentName = `${id}-garment.png`;
    const garmentSource = job.stages.garment.assetUrl
      ? path.basename(new URL(job.stages.garment.assetUrl, "http://localhost").pathname)
      : `garment-${job.stages.garment.attempts}.png`;
    await copyFile(path.join(jobsDir, job.id, garmentSource), path.join(libraryAssetDir, garmentName));
    let modeledImage = null;
    if (includeModeled) {
      const modeledName = `${id}-modeled.png`;
      const modeledSource = job.stages.modeled.assetUrl
        ? path.basename(new URL(job.stages.modeled.assetUrl, "http://localhost").pathname)
        : `modeled-${job.stages.modeled.attempts}.png`;
      await copyFile(path.join(jobsDir, job.id, modeledSource), path.join(libraryAssetDir, modeledName));
      modeledImage = `${LIBRARY_ASSET_ROOT}/${modeledName}`;
    }
    // The photo is kept so the cutout can be redone later from the real garment; it is only ever re-read, so JPEG.
    const sourceName = `${id}-source.jpg`;
    await writeFile(path.join(libraryAssetDir, sourceName), await photoJpeg(await readFile(path.join(jobsDir, job.id, job.internal.cropFile || job.internal.originalFile))));
    const metadata = job.metadata || {};
    const records = await loadImported();
    const existing = records.find((record) => record.id === id);
    const record = {
      id,
      name: metadata.name || "New piece",
      part: metadata.part || "upperbody",
      color: metadata.color || "#d8d0c2",
      secondaryColor: metadata.secondaryColor || null,
      palette: [metadata.color, metadata.secondaryColor].filter(Boolean),
      description: metadata.description || "",
      text: metadata.text || "",
      tags: Array.isArray(metadata.tags) ? metadata.tags : [],
      image: `${LIBRARY_ASSET_ROOT}/${garmentName}`,
      thumbnail: `${LIBRARY_ASSET_ROOT}/${garmentName}`,
      sourceImage: `${LIBRARY_ASSET_ROOT}/${sourceName}`,
      modeledImage: modeledImage || existing?.modeledImage || null,
      backImage: existing?.backImage || null,
      back: existing?.back || null,
      unavailable: existing?.unavailable || false,
      importJobId: job.id,
    };
    const next = [...records.filter((item) => item.id !== id), record];
    await saveJsonFile(importedFile, next);
    return record;
  }

  async function generate(job, stageName) {
    const lock = `${job.id}:${stageName}`;
    if (running.has(lock)) return running.get(lock);
    const status = `job:${job.id}`;
    const task = queued(status, async () => {
      const current = await jobLock(job.id, async () => {
        const current = await loadJob(job.id);
        // Discarded while it waited in line.
        if (!current) return null;
        const stage = current.stages[stageName];
        stage.status = "processing"; stage.decision = null; stage.error = null; stage.warnings = null; stage.attempts += 1; stage.updatedAt = new Date().toISOString();
        await saveJob(current);
        return current;
      });
      if (!current) return;
      const stage = current.stages[stageName];
      let failedAssetUrl = null;
      let chromaKeyUsed = null;
      let warnings = [];
      try {
        const dir = path.join(jobsDir, current.id);
        const output = path.join(dir, `${stageName}-${stage.attempts}.png`);
        // The photo the user selected: cropped to the garment when detection produced a crop.
        const selected = await readFile(path.join(dir, current.internal.cropFile || current.internal.originalFile));
        const fullPhoto = current.internal.cropFile ? await readFile(path.join(dir, current.internal.originalFile)) : null;
        let bytes;
        if (stageName === "garment") {
          chromaKeyUsed = chooseChromaKey(current.metadata.color, current.metadata.secondaryColor);
          const transparent = (await ai.status()).provider === "codex";
          const basePrompt = options.garmentPrompt || buildGarmentPrompt(current.metadata, chromaKeyUsed, { transparent });
          const images = [{ data: selected, role: "the selected photo cropped to the garment; reproduce this exact garment" }];
          if (fullPhoto) images.push({ data: fullPhoto, role: "the full selected photo, for context only" });
          const inputs = await Promise.all(images.map(async (image) => ({ ...image, data: await normalizeImage(image.data) })));
          const prompt = current.stages.garment.prompt ? `${basePrompt}\nUser regeneration direction: ${current.stages.garment.prompt}` : basePrompt;
          ({ result: bytes, problems: warnings } = await reviewed({
            attempts: CUTOUT_ATTEMPTS,
            make: async (feedback, attempt) => {
              if (!(await loadJob(current.id))) throw Object.assign(new Error("Discarded"), { cancelled: true });
              const raw = await ai.editImage({ model: setting("OPENAI_GARMENT_MODEL"), quality: setting("OPENAI_IMAGE_QUALITY", "high"), size: "1024x1024", transparent, images: inputs, prompt: withFeedback(prompt, feedback) });
              const rawName = `${stageName}-${stage.attempts}-${attempt}-source.png`;
              await writeFile(path.join(dir, rawName), raw);
              failedAssetUrl = `${ASSET_ROOT}/${current.id}/${rawName}`;
              return cleanCutout(raw, chromaKeyUsed);
            },
            check: (cutout) => { say(status, "Checking the cutout…"); return reviewCutout(ai, { photo: selected, cutout, metadata: current.metadata }); },
            onRetry: retrying(status, CUTOUT_ATTEMPTS),
          }));
        } else {
          const garmentName = current.stages.garment.assetUrl
            ? path.basename(new URL(current.stages.garment.assetUrl, "http://localhost").pathname)
            : `garment-${current.stages.garment.attempts}.png`;
          const garmentFile = path.join(dir, garmentName);
          const garment = { data: await readFile(garmentFile), mime: "image/png", name: "garment.png" };
          const modelPath = path.resolve(root, setting("WARDROBE_MODEL_REFERENCE", "data/model-reference.png"));
          let modelData;
          try {
            modelData = await readFile(modelPath);
          } catch (error) {
            if (error.code === "ENOENT") throw new Error(`Model reference not found at ${modelPath}. Set WARDROBE_MODEL_REFERENCE or add data/model-reference.png.`);
            throw error;
          }
          const basePrompt = options.modeledPrompt || "Create a professional horizontal 3:2 editorial fashion photograph of the person in Image 1 wearing the exact garment from Image 2. Image 3 is the user's original photo of that garment: use it to match its real color, texture and fit, but do not copy its background, wearer or other items. Preserve the person's recognizable identity, face, hair, age and proportions. Preserve every garment color, material, fit, construction, graphic, logo and distinctive detail. Keep the complete featured item clearly visible and unobstructed, use understated neutral supporting clothes, realistic anatomy, natural light, authentic fabric, a tasteful real-world setting, and leave environmental space around the model. No text, watermark, product mockup, or synthetic appearance.";
          const inputs = await Promise.all([
            { data: modelData, role: "identity reference: the person to photograph" },
            { data: garment.data, role: "the exact garment to dress them in (transparent cutout)" },
            { data: selected, role: "the selected original photo of the garment, for fidelity context only" },
          ].map(async (image) => ({ ...image, data: await normalizeImage(image.data) })));
          const prompt = current.stages.modeled.prompt ? `${basePrompt}\nUser regeneration direction: ${current.stages.modeled.prompt}` : basePrompt;
          ({ result: bytes, problems: warnings } = await reviewed({
            attempts: TRY_ON_ATTEMPTS,
            make: (feedback) => ai.editImage({ model: setting("OPENAI_MODELED_MODEL"), quality: setting("OPENAI_IMAGE_QUALITY", "high"), size: "1536x1024", images: inputs, prompt: withFeedback(prompt, feedback) }),
            check: (image) => { say(status, "Checking the photo…"); return reviewWorn(ai, { person: modelData, image, garments: [{ name: current.metadata.name, text: current.metadata.text, image: garment.data }] }); },
            onRetry: retrying(status, TRY_ON_ATTEMPTS),
          }));
        }
        await writeFile(output, bytes);
        await jobLock(current.id, async () => {
        const fresh = await loadJob(current.id);
        if (!fresh) return;
        fresh.stages[stageName].status = "review";
        fresh.stages[stageName].assetUrl = `${ASSET_ROOT}/${fresh.id}/${path.basename(output)}`;
        fresh.stages[stageName].failedAssetUrl = null;
        fresh.stages[stageName].cleanupPreviewUrl = null;
        fresh.stages[stageName].cleanupDiagnostics = null;
        fresh.stages[stageName].warnings = warnings;
        if (chromaKeyUsed) fresh.stages[stageName].chromaKey = chromaKeyUsed;
        fresh.stages[stageName].updatedAt = new Date().toISOString();
        await saveJob(fresh);
        });
      } catch (error) {
        await jobLock(current.id, async () => {
          const fresh = await loadJob(current.id);
          if (!fresh) return;
          fresh.stages[stageName].status = "failed"; fresh.stages[stageName].error = error.message; fresh.stages[stageName].updatedAt = new Date().toISOString();
          if (typeof failedAssetUrl === "string") fresh.stages[stageName].failedAssetUrl = failedAssetUrl;
          if (chromaKeyUsed) fresh.stages[stageName].chromaKey = chromaKeyUsed;
          await saveJob(fresh);
        });
      } finally {
        say(status, null);
      }
    }).catch(logFailure(`The ${stageName} for job ${job.id}`)).finally(() => releaseRunning(lock));
    running.set(lock, task);
    return task;
  }

  async function handler(req, res, next) {
    const url = new URL(req.url, "http://localhost");
    if (!url.pathname.startsWith("/api/import/")) return next();
    // A web page on another site can send simple cross-origin requests to this server; most of these endpoints spend
    // AI usage. A foreign Origin is refused, and changes must be JSON, which browsers can't send cross-site without a
    // CORS preflight this server never approves.
    // shortcut: anything on the LAN can still call the API directly (no auth); add a paired token if the Mac leaves a trusted network.
    const origin = req.headers.origin;
    if (origin) {
      let host = null;
      try { host = new URL(origin).host; } catch {}
      if (host !== req.headers.host) return json(res, 403, { error: "Cross-origin requests are not allowed" });
    }
    if (!["GET", "HEAD"].includes(req.method) && (req.headers["content-type"] || "").split(";")[0].trim().toLowerCase() !== "application/json") {
      return json(res, 415, { error: "Send changes as application/json" });
    }
    try {
      if (url.pathname === "/api/import/wardrobe" && req.method === "GET") {
        return jsonBuffer(res, 200, (await loadImportedCached()).jsonBuf);
      }
      if (url.pathname === "/api/import/config" && req.method === "GET") {
        return json(res, 200, await setupStatus());
      }
      if (url.pathname === "/api/import/version" && req.method === "GET") {
        return jsonBuffer(res, 200, (await versionInfoCached()).jsonBuf);
      }
      if (url.pathname === "/api/import/settings" && req.method === "GET") {
        return jsonBuffer(res, 200, (await loadSettingsCached()).jsonBuf);
      }
      if (url.pathname === "/api/import/settings" && req.method === "PATCH") {
        return json(res, 200, await saveSettings(await body(req)));
      }
      if (url.pathname === "/api/import/model-reference" && req.method === "POST") {
        return json(res, 200, await saveModelReference(await body(req)));
      }
      if (url.pathname === "/api/import/model-reference" && req.method === "GET") {
        return sendImage(req, res, path.resolve(root, setting("WARDROBE_MODEL_REFERENCE", "data/model-reference.png")), previewWidth(url), "no-cache");
      }
      const wardrobeDeleteMatch = url.pathname.match(/^\/api\/import\/wardrobe\/(import-[a-f0-9-]{36})$/i);
      if (wardrobeDeleteMatch && req.method === "PATCH") {
        return json(res, 200, await editRecord(wardrobeDeleteMatch[1], await body(req)));
      }
      const backMatch = url.pathname.match(/^\/api\/import\/wardrobe\/(import-[a-f0-9-]{36})\/back$/i);
      if (backMatch && req.method === "POST") {
        return json(res, 202, await startCutout(backMatch[1], "back", await body(req)));
      }
      const frontMatch = url.pathname.match(/^\/api\/import\/wardrobe\/(import-[a-f0-9-]{36})\/front$/i);
      if (frontMatch && req.method === "POST") {
        return json(res, 202, await startCutout(frontMatch[1], "front", await body(req)));
      }
      if (url.pathname === "/api/import/progress" && req.method === "GET") {
        return json(res, 200, Object.fromEntries(progress));
      }
      if (backMatch && req.method === "DELETE") {
        return json(res, 200, await removeBack(backMatch[1]));
      }
      if (wardrobeDeleteMatch && req.method === "DELETE") {
        const id = wardrobeDeleteMatch[1];
        let removed = null;
        await serial(async () => {
          const records = await loadImported();
          removed = records.find((record) => record.id === id) || null;
          if (removed) await saveJsonFile(importedFile, records.filter((record) => record.id !== id));
        });
        if (!removed) return json(res, 404, { error: "Imported wardrobe item not found" });
        const filesToRemove = [
          path.join(libraryAssetDir, `${id}-garment.png`),
          path.join(libraryAssetDir, `${id}-modeled.png`),
          ...[removed.image, removed.backImage, removed.sourceImage, removed.backSourceImage].filter(Boolean).map((image) => libraryFile(image)),
        ];
        await Promise.all(filesToRemove.map((file) => { imageStatCache.delete(file); return rm(file, { force: true }); }));
        return json(res, 200, { deleted: true, id });
      }
      if (url.pathname === "/api/import/wardrobe" && req.method === "PATCH") {
        const input = await body(req);
        if (!Array.isArray(input.ids) || typeof input.unavailable !== "boolean") throw Object.assign(new Error("Expected { ids: string[], unavailable: boolean }"), { status: 400 });
        const ids = new Set(input.ids);
        return json(res, 200, await serial(async () => {
          const records = await loadImported();
          for (const record of records) if (ids.has(record.id)) record.unavailable = input.unavailable;
          await saveJsonFile(importedFile, records);
          return records;
        }));
      }
      if (url.pathname === "/api/import/plans" && req.method === "GET") {
        return jsonBuffer(res, 200, (await planListCached()).jsonBuf);
      }
      if (url.pathname === "/api/import/plans" && req.method === "POST") {
        const input = await body(req);
        if (input.background === true) return json(res, 202, await startStyling(input));
        return json(res, 200, await queuedPlan(input));
      }
      if (url.pathname === "/api/import/plans/styling" && req.method === "GET") {
        return json(res, 200, [...styling.values()]);
      }
      const stylingMatch = url.pathname.match(/^\/api\/import\/plans\/styling\/(\d{4}-\d{2}-\d{2})$/);
      if (stylingMatch && req.method === "DELETE") {
        if (styling.get(stylingMatch[1])?.status === "failed") styling.delete(stylingMatch[1]);
        return json(res, 200, [...styling.values()]);
      }
      const tryOnMatch = url.pathname.match(/^\/api\/import\/plans\/(\d{4}-\d{2}-\d{2})\/try-on$/);
      if (tryOnMatch && req.method === "POST") {
        return json(res, 202, await startTryOn(tryOnMatch[1]));
      }
      if (url.pathname === "/api/import/wait" && req.method === "GET") {
        const since = Number(url.searchParams.get("since"));
        let gone = false;
        let abortWait = null;
        res.on("close", () => { gone = true; abortWait?.(); });
        return json(res, 200, await waitForWork(Number.isFinite(since) ? since : Date.now(), () => gone, (cb) => { abortWait = cb; }));
      }
      const outfitAssetMatch = url.pathname.match(/^\/api\/import\/outfits\/([\w.-]+\.png)$/);
      if (outfitAssetMatch && req.method === "GET") {
        return sendImage(req, res, path.join(outfitDir, path.basename(outfitAssetMatch[1])), previewWidth(url), "public, max-age=31536000, immutable");
      }
      const planMatch = url.pathname.match(/^\/api\/import\/plans\/(\d{4}-\d{2}-\d{2})$/);
      if (planMatch && req.method === "DELETE") {
        return json(res, 200, await serial(async () => {
          const plans = await loadPlans();
          const image = plans[planMatch[1]]?.tryOn?.image;
          delete plans[planMatch[1]];
          await saveJsonFile(plansFile, plans);
          await removeOutfitImage(image);
          return await planList(plans);
        }));
      }
      const libraryAssetMatch = url.pathname.match(/^\/api\/import\/library\/([\w.-]+)$/i);
      if (libraryAssetMatch && req.method === "GET") {
        return sendImage(req, res, path.join(libraryAssetDir, path.basename(libraryAssetMatch[1])), previewWidth(url), "public, max-age=31536000, immutable");
      }
      const assetMatch = url.pathname.match(/^\/api\/import\/assets\/([a-f0-9-]{36})\/([\w.-]+)$/i);
      if (assetMatch && req.method === "GET") {
        return sendImage(req, res, path.join(jobsDir, assetMatch[1], path.basename(assetMatch[2])), previewWidth(url), "no-cache");
      }
      if (url.pathname === API_ROOT && req.method === "POST") {
        const setup = await setupStatus();
        if (!setup.ready) {
          return json(res, 503, { error: "Setup required: run `codex login` (ChatGPT plan) or add OPENAI_API_KEY to .env, then restart the app." });
        }
        const input = await body(req);
        const photo = await normalizeImage(decodeImage(input).data);
        const clientId = typeof input.clientId === "string" && /^[\w-]{1,64}$/.test(input.clientId) ? input.clientId : null;
        if (input.background === true) return json(res, 202, await startDetection(photo, clientId));
        // The web app still waits for the result in the request.
        const jobs = await detectQueue(async () => createJobs(photo, await detectClothes(ai, photo, () => {}, reviewed)));
        return json(res, 202, { jobs: jobs.map(publicJob), noClothingDetected: jobs.length === 0 });
      }
      if (url.pathname === "/api/import/detections" && req.method === "GET") {
        return json(res, 200, detectionList());
      }
      const detectionMatch = url.pathname.match(/^\/api\/import\/detections\/([\w-]{1,64})$/);
      if (detectionMatch && req.method === "DELETE") {
        if (detections.get(detectionMatch[1])?.status !== "working") detections.delete(detectionMatch[1]);
        return json(res, 200, detectionList());
      }
      if (url.pathname === API_ROOT && req.method === "GET") {
        const ids = await readdir(jobsDir).catch(() => []);
        const loadedJobs = (await Promise.all(ids.map((id) => loadJob(id)))).filter(Boolean);
        const hiddenJobs = loadedJobs.filter((job) => job.status === "complete" || job.stages.crop?.status === "rejected" || job.stages.garment.status === "rejected" || job.stages.modeled.status === "rejected");
        await Promise.all(hiddenJobs.map((job) => rm(path.join(jobsDir, job.id), { recursive: true, force: true })));
        const jobs = loadedJobs.filter((job) => !hiddenJobs.includes(job)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        return json(res, 200, jobs.map(publicJob));
      }
      const match = url.pathname.match(/^\/api\/import\/jobs\/([a-f0-9-]{36})(?:\/(.*))?$/i);
      if (!match) return json(res, 404, { error: "Not found" });
      const action = match[2] || "";
      const stageMatch = action.match(/^stages\/(crop|garment|modeled)\/(approve|reject|regenerate)$/);
      const input = ["POST", "PATCH", "PUT"].includes(req.method) ? await body(req) : {};
      // Every change to a job runs under its lock, so a double tap or a generation finishing at the same moment waits its turn.
      const [statusCode, value] = await jobLock(match[1], async () => {
        const job = await loadJob(match[1]);
        if (!job) {
          // Approving or discarding a piece that already finished, e.g. a request retried after the phone lost Wi-Fi, is not an error.
          if (stageMatch && stageMatch[2] !== "regenerate") return [200, { id: match[1], gone: true }];
          if (!action && req.method === "DELETE") return [200, { deleted: true, id: match[1] }];
          throw Object.assign(new Error("Job not found"), { status: 404 });
        }
        if (!action && req.method === "GET") return [200, publicJob(job)];
        if (!action && req.method === "DELETE") {
          await rm(path.join(jobsDir, job.id), { recursive: true, force: true });
          return [200, { deleted: true, id: job.id }];
        }
        if (action === "metadata" && (req.method === "PATCH" || req.method === "PUT")) {
          if (!input.metadata || typeof input.metadata !== "object" || Array.isArray(input.metadata)) throw Object.assign(new Error("metadata must be an object"), { status: 400 });
          job.metadata = normalizeMetadata({ ...job.metadata, ...input.metadata }); await saveJob(job);
          return [200, publicJob(job)];
        }
        const cleanupAction = action.match(/^stages\/garment\/(cleanup-preview|cleanup-accept)$/);
        if (cleanupAction && req.method === "POST") {
          const stage = job.stages.garment;
          if (stage.status !== "failed" || !stage.failedAssetUrl) {
            throw Object.assign(new Error("No failed garment source is available for cleanup"), { status: 409 });
          }
          const tolerance = cleanupTolerance(input.tolerance);
          const sourceName = path.basename(new URL(stage.failedAssetUrl, "http://localhost").pathname);
          const source = await readFile(path.join(jobsDir, job.id, sourceName));
          const key = stage.chromaKey || chooseChromaKey(job.metadata?.color, job.metadata?.secondaryColor);
          const cleaned = await processChromaBackground(source, key, { tolerance });
          const previewName = `garment-${stage.attempts}-cleanup-${tolerance}.png`;
          const previewUrl = `${ASSET_ROOT}/${job.id}/${previewName}`;
          await writeFile(path.join(jobsDir, job.id, previewName), cleaned.bytes);
          stage.chromaKey = key;
          stage.cleanupTolerance = cleaned.tolerance;
          stage.cleanupDiagnostics = cleaned.verification;
          stage.cleanupPreviewUrl = previewUrl;
          stage.updatedAt = new Date().toISOString();
          if (cleanupAction[1] === "cleanup-accept") {
            stage.status = "review";
            stage.decision = null;
            stage.error = null;
            stage.assetUrl = previewUrl;
          }
          await saveJob(job);
          return [200, publicJob(job)];
        }
        if (stageMatch && req.method === "POST") {
          const [, stageName, decision] = stageMatch;
          if (!STAGES.has(stageName)) throw Object.assign(new Error("Invalid stage"), { status: 400 });
          if (decision === "regenerate") {
            if (stageName === "crop") throw Object.assign(new Error("Upload the image again to create new crops"), { status: 400 });
            if (running.has(`${job.id}:${stageName}`)) return [202, publicJob(job)];
            job.stages[stageName].prompt = typeof input.prompt === "string" ? input.prompt.trim().slice(0, 1200) || null : null;
            job.stages[stageName].status = "queued";
            job.stages[stageName].decision = null;
            await saveJob(job);
            void generate(job, stageName);
            return [202, publicJob(job)];
          }
          if (job.stages[stageName].decision === (decision === "approve" ? "approved" : "rejected")) return [200, publicJob(job)];
          if (!DECISIONS.has(decision) || job.stages[stageName].status !== "review") throw Object.assign(new Error("Stage is not ready for review"), { status: 409 });
          const previousStatus = job.stages[stageName].status;
          const previousDecision = job.stages[stageName].decision;
          const previousJobStatus = job.status;
          job.stages[stageName].decision = decision === "approve" ? "approved" : "rejected";
          job.stages[stageName].status = job.stages[stageName].decision;
          job.stages[stageName].error = null;
          job.stages[stageName].updatedAt = new Date().toISOString();
          const startGarment = stageName === "crop" && decision === "approve" && job.stages.garment.status === "pending";
          await saveJob(job);
          if (decision === "approve" && stageName !== "crop") {
            try {
              await persistImported(job, stageName === "modeled");
              // Imports finish at the cutout. Marked complete only after the copy, because listing jobs deletes complete ones.
              job.status = "complete";
              await saveJob(job);
            } catch (error) {
              job.stages[stageName].status = previousStatus;
              job.stages[stageName].decision = previousDecision;
              job.status = previousJobStatus;
              await saveJob(job);
              throw error;
            }
          }
          if (decision === "reject") await rm(path.join(jobsDir, job.id), { recursive: true, force: true });
          if (startGarment) void generate(job, "garment");
          const response = publicJob(job);
          if (job.status === "complete") await rm(path.join(jobsDir, job.id), { recursive: true, force: true });
          return [200, response];
        }
        return [404, { error: "Not found" }];
      });
      return json(res, statusCode, value);
    } catch (error) {
      const statusCode = error.code === "ENOENT" ? 404 : error.status || 500;
      return json(res, statusCode, { error: statusCode === 500 ? "Internal server error" : error.message, ...(process.env.NODE_ENV === "development" && statusCode === 500 ? { detail: error.message } : {}) });
    }
  }

  return {
    name: "wardrobe-import-job-api",
    apply: "serve",
    async configResolved(config) {
      root = config.root;
      const dataDir = path.resolve(root, setting("WARDROBE_DATA_DIR", "data"));
      jobsDir = path.join(dataDir, "jobs");
      importedFile = path.join(dataDir, "library.json");
      plansFile = path.join(dataDir, "plans.json");
      settingsFile = path.join(dataDir, "settings.json");
      detectionsDir = path.join(dataDir, "detections");
      stylingDir = path.join(dataDir, "styling");
      outfitDir = path.join(dataDir, "outfit-images");
      libraryAssetDir = path.join(dataDir, "imported");
      previewCacheDir = path.join(dataDir, ".cache", "previews");
      await Promise.all([
        mkdir(detectionsDir, { recursive: true }),
        mkdir(stylingDir, { recursive: true }),
        mkdir(jobsDir, { recursive: true }),
        mkdir(libraryAssetDir, { recursive: true }),
        mkdir(previewCacheDir, { recursive: true }),
      ]);
      // Temp files of saves cut off by a crash; old ones only, since another copy of this plugin may be mid-save.
      for (const name of await readdir(dataDir).catch(() => [])) {
        const file = path.join(dataDir, name);
        if (!/\.json\.[\w-]+\.tmp$/.test(name)) continue;
        const info = await stat(file).catch(() => null);
        if (info && Date.now() - info.mtimeMs > 60 * 1000) await rm(file, { force: true });
      }
      // Back cutouts cannot survive a restart either.
      const library = await loadImported().catch(() => []);
      // Cutouts and try-ons that were running when the server stopped are resumed once everything below is set up.
      const interruptedCutouts = library.flatMap((record) => ["back", "front"].filter((side) => record[side]?.status === "processing").map((side) => [record, side]));
      // A damaged plans.json must not stop the server from starting; plan requests keep reporting it until it is fixed.
      const interruptedTryOns = Object.values(await loadPlans().catch((error) => { console.warn(`Couldn't read plans: ${error.message}`); return {}; }))
        .filter((plan) => plan.tryOn?.status === "processing");
      for (const [record, side] of interruptedCutouts) {
        if (running.has(`${side}:${record.id}`)) continue;
        const oldPending = record[side].pending;
        const pending = oldPending ? await readFile(libraryFile(oldPending)).catch(() => null) : null;
        startCutout(record.id, side, { photo: pending, direction: record[side].direction || "" })
          // The resumed cutout saved the photo again as JPEG; an older PNG copy is no longer referenced.
          .then(() => oldPending?.endsWith(".png") && rm(libraryFile(oldPending), { force: true }))
          .catch((error) => updateRecord(record.id, (fresh) => {
            fresh[side] = { status: "failed", error: `Interrupted: ${error.message}`, updatedAt: new Date().toISOString() };
          }))
          .catch(logFailure(`Resuming the ${side} cutout of ${record.id}`));
      }
      for (const plan of interruptedTryOns) {
        startTryOn(plan.date).catch((error) => saveTryOn(plan.date, plan.garmentIds.join("+"), { status: "failed", error: error.message }))
          .catch(logFailure(`Resuming the try-on for ${plan.date}`));
      }
      // Days that were being styled when the server stopped.
      for (const name of await readdir(stylingDir).catch(() => [])) {
        const file = path.join(stylingDir, name);
        const input = await readFile(file, "utf8").then(JSON.parse).catch(() => null);
        const dates = Array.isArray(input?.days) ? input.days.map((day) => day?.date) : [];
        if (dates.some((date) => styling.get(date)?.status === "working")) continue;
        await startStyling(input || {}, file).catch((error) => { console.warn(`Couldn't resume styling ${name}: ${error.message}`); return rm(file, { force: true }); });
      }
      // Photos that were still being searched when the server stopped.
      for (const name of await readdir(detectionsDir).catch(() => [])) {
        const match = name.match(/^([\w-]{1,64})\.png$/);
        if (match && !detections.has(match[1])) runDetection(match[1], path.join(detectionsDir, name), await readFile(path.join(detectionsDir, name)));
      }
      const ids = await readdir(jobsDir).catch(() => []);
      for (const id of ids) {
        const job = await loadJob(id);
        if (!job) continue;
        if (job.status === "complete") {
          try {
            await persistImported(job, job.stages.modeled.status === "approved");
            await rm(path.join(jobsDir, job.id), { recursive: true, force: true });
          } catch (error) {
            job.status = "active";
            job.stages.modeled.status = "review";
            job.stages.modeled.decision = null;
            job.stages.modeled.error = null;
            await saveJob(job);
          }
          continue;
        }
        if (job.stages.crop?.status === "rejected" || job.stages.garment.status === "rejected" || job.stages.modeled.status === "rejected") {
          await rm(path.join(jobsDir, job.id), { recursive: true, force: true });
          continue;
        }
        // Modeled photos aren't resumed (imports finish at the cutout); one cut off mid-way would otherwise spin forever.
        if (["processing", "queued"].includes(job.stages.modeled.status) && !running.has(`${job.id}:modeled`)) {
          Object.assign(job.stages.modeled, { status: "failed", error: "Interrupted by a server restart. Try again.", updatedAt: new Date().toISOString() });
          await saveJob(job);
        }
        if (job.stages.crop && job.stages.crop.status !== "approved") continue;
        if (["processing", "queued"].includes(job.stages.garment.status) && !running.has(`${job.id}:garment`)) {
          job.stages.garment.status = "pending";
          await saveJob(job);
          void generate(job, "garment");
        } else if (job.stages.garment.status === "approved") {
          // Older jobs that were waiting for a per-piece modeled photo are already in the library.
          await persistImported(job, false);
          await rm(path.join(jobsDir, job.id), { recursive: true, force: true });
        }
      }
    },
    configureServer(server) {
      // Longer than iOS keeps idle connections, so the server never closes one the phone is about to reuse
      // (that race shows up in the app as "The network connection was lost").
      if (server.httpServer) Object.assign(server.httpServer, { keepAliveTimeout: 120 * 1000, headersTimeout: 125 * 1000 });
      server.middlewares.use(handler);
    },
    configurePreviewServer(server) { server.middlewares.use(handler); },
  };
}
