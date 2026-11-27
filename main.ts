// png-squeeze: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
//
// One run answers a whole set of 8 instances: it reads /input/<id>/image.png
// (a stored, unfiltered RGBA PNG) and writes /output/<id>/image.png, keeping
// every pixel's four channels exactly, a fully transparent pixel's colour too.
//
// How it shrinks the file:
//   * Colour form: the image is re-expressed in the cheapest exact form - a
//     palette when it holds at most 256 colours, plain grey or grey+alpha
//     when every pixel is grey, RGB when every pixel is opaque, RGBA
//     otherwise, and a tRNS key when exactly one colour is ever transparent.
//   * Filters: each row is tried under all five PNG filters plus three
//     per-row heuristics (minimum signed sum, fewest distinct byte pairs,
//     and a brute-force pick weighed by a small deflate run), and the
//     smallest whole-image result wins.
//   * Deflate: the winner is written with zlib at level 9.
//
// Node 22, standard library only, fully deterministic: no clock, no
// randomness, no network, no reads outside the input directory.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// PNG chunk writing (CRC-32, the one PNG uses).
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** One PNG chunk: length, type, data, CRC over type+data. */
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc);
  return out;
}

function ihdr(width: number, height: number, colourType: number): Uint8Array {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8; // bit depth
  data[9] = colourType;
  data[10] = 0; // compression
  data[11] = 0; // filter
  data[12] = 0; // not interlaced
  return data;
}

/** Assemble a PNG from its chunks (signature + IHDR/PLTE/tRNS/IDAT/IEND). */
function assemble(width: number, height: number, colourType: number, plte: Uint8Array | null, trns: Uint8Array | null, idat: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])];
  parts.push(chunk('IHDR', ihdr(width, height, colourType)));
  if (plte !== null) parts.push(chunk('PLTE', plte));
  if (trns !== null) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// PNG decoding to RGBA (bit depth 8, not interlaced; colour types 0, 2, 3, 4, 6).
// ---------------------------------------------------------------------------

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function paeth(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

/** Undo one row's filter in place, given the row above (or null for row 0). */
function unfilterRow(row: Uint8Array, prev: Uint8Array | null, bpp: number): void {
  const type = row[0];
  const px = row.subarray(1);
  for (let i = 0; i < px.length; i++) {
    const left = i >= bpp ? px[i - bpp] : 0;
    const up = prev !== null ? prev[i] : 0;
    const upLeft = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    let v = px[i];
    if (type === 1) v += left;
    else if (type === 2) v += up;
    else if (type === 3) v += (left + up) >> 1;
    else if (type === 4) v += paeth(left, up, upLeft);
    px[i] = v;
  }
}

function decodePng(bytes: Uint8Array): Decoded {
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) {
    throw new Error('not a PNG');
  }
  let width = 0;
  let height = 0;
  let colourType = 0;
  let bitDepth = 0;
  let interlace = 0;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  let pos = 8;
  while (pos + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + pos, 8);
    const len = view.getUint32(0);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, data.length);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data.slice();
    } else if (type === 'tRNS') {
      trns = data.slice();
    } else if (type === 'IDAT') {
      idat.push(data);
      idatLen += data.length;
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('bit depth is not 8');
  if (interlace !== 0) throw new Error('interlaced PNG');
  const channels = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  if (channels === 0) throw new Error('unknown colour type ' + colourType);
  const raw = new Uint8Array(idatLen);
  let at = 0;
  for (const d of idat) {
    raw.set(d, at);
    at += d.length;
  }
  const inflated = inflateSync(raw);
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  const bpp = channels;
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const row = inflated.subarray(y * (stride + 1), (y + 1) * (stride + 1));
    unfilterRow(row, prev, bpp);
    prev = row.subarray(1);
    const src = prev;
    const dst = y * width * 4;
    if (colourType === 6) {
      rgba.set(src, dst);
    } else if (colourType === 2) {
      for (let x = 0, s = 0; x < width; x++, s += 3) {
        rgba[dst + x * 4] = src[s];
        rgba[dst + x * 4 + 1] = src[s + 1];
        rgba[dst + x * 4 + 2] = src[s + 2];
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        const g = src[x];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0, s = 0; x < width; x++, s += 2) {
        const g = src[s];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = src[s + 1];
      }
    } else {
      // palette
      if (plte === null) throw new Error('palette image without PLTE');
      for (let x = 0; x < width; x++) {
        const idx = src[x] * 3;
        rgba[dst + x * 4] = plte[idx];
        rgba[dst + x * 4 + 1] = plte[idx + 1];
        rgba[dst + x * 4 + 2] = plte[idx + 2];
        rgba[dst + x * 4 + 3] = trns !== null && src[x] < trns.length ? trns[src[x]] : 255;
      }
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// What the image holds: opaque? grey? at most 256 colours?
// ---------------------------------------------------------------------------

interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
  key: number; // (r,g,b,a) packed into one number, for Map keys
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when more than 256 distinct colours
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = (((r * 256 + g) * 256 + b) * 256 + a) >>> 0;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else {
        counts.set(key, k + 1);
      }
    }
  }
  let colours: Colour[] | null = null;
  if (!many) {
    colours = [];
    for (const [key, count] of counts) {
      const a = key & 0xff;
      const b = (key >>> 8) & 0xff;
      const g = (key >>> 16) & 0xff;
      const r = (key >>> 24) & 0xff;
      colours.push({ r, g, b, a, key, count });
    }
  }
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value the image may key by tRNS instead of an
 * alpha channel: every non-opaque pixel is exactly that value at alpha 0,
 * and no opaque pixel shares the value. Null when there is none.
 */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Palette forms.
// ---------------------------------------------------------------------------

/** Palette entries in trial order: transparent ones first (by alpha), then by order. */
function paletteOrder(colours: Colour[], order: 'count' | 'luminance'): Colour[] {
  const lum = (c: Colour) => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
}

interface PaletteForm {
  plte: Uint8Array;
  trns: Uint8Array | null;
  indices: Uint8Array;
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance'): PaletteForm {
  const entries = paletteOrder(colours, order);
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.key, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = (((rgba[d] * 256 + rgba[d + 1]) * 256 + rgba[d + 2]) * 256 + rgba[d + 3]) >>> 0;
    indices[i] = index.get(key) as number;
  }
  return { plte, trns, indices };
}

// ---------------------------------------------------------------------------
// Row filters.
// ---------------------------------------------------------------------------

/** Filter one row of samples into out (same length as cur). */
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev !== null ? prev[i] : 0;
    let pred = 0;
    if (type === 1) {
      pred = left;
    } else if (type === 2) {
      pred = up;
    } else if (type === 3) {
      pred = (left + up) >> 1;
    } else {
      const upLeft = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      pred = paeth(left, up, upLeft);
    }
    out[i] = cur[i] - pred;
  }
}

/** The minimum-sum heuristic's cost: the sum of |signed byte| over a row. */
function signedSum(row: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    sum += v < 128 ? v : 256 - v;
  }
  return sum;
}

/** The fewest-distinct-pairs heuristic's cost: distinct neighbouring byte pairs. */
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

/** Bytes of filtered data already written before a brute-force row's trials. */
const BRUTE_CONTEXT = 32768;
/** The zlib level brute force weighs a row's trials at. */
const BRUTE_LEVEL = 4;

/**
 * The raw data of an image of samples (height rows of width*bpp samples),
 * each row behind its filter byte, by choice: one fixed filter for every
 * row, or 'minsum', 'pairs' or 'brute' per row (the lower filter on a tie).
 */
function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') {
        cost = signedSum(trial[t].subarray(1));
      } else if (choice === 'pairs') {
        cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      } else {
        cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Forms, the screen, and the entry point.
// ---------------------------------------------------------------------------

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
}

/** The forms an image can be written in, each with its filter choices. */
function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance'] as const) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        filters: order === 'count' ? [0] : [0, 'minsum', 'brute'],
      });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = ct === 0 ? 1 : ct === 4 ? 2 : ct === 2 ? 3 : 4;
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

/** The bytes a form's PLTE and tRNS chunks take in its file. */
function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

/** The zlib setting every choice is screened by. */
const SCREEN = { level: 6, memLevel: 8 };

/**
 * The screen's winner for an image: its form, its filter choice and its
 * filtered data, the smallest by zlib at SCREEN plus its chunks' bytes,
 * the first on a tie.
 */
function screen(rgba: Uint8Array, width: number, height: number): { form: Form; data: Uint8Array } {
  let best: { form: Form; data: Uint8Array; bytes: number } | null = null;
  for (const form of formsOf(rgba)) {
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunkBytes(form);
      if (best === null || bytes < best.bytes) {
        best = { form, data, bytes };
      }
    }
  }
  if (best === null) throw new Error('no form screened');
  return { form: best.form, data: best.data };
}

/** The entry's PNG of one image: the screen's winner, written with the
 *  smaller of the optimal-parsing deflate and zlib at level 9. */
function squeeze(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const { form, data } = screen(rgba, width, height);
  const zlib9 = deflateSync(data, { level: 9, memLevel: 9 });
  const optimal = encodeOptimal(data);
  const idat = optimal.length < zlib9.length ? optimal : zlib9;
  return assemble(width, height, form.colourType, form.plte, form.trns, new Uint8Array(idat));
}

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------------------
// A better DEFLATE: optimal-parsing encoder in the manner of zopfli.
//
// zlib's level 9 leaves a few percent on the table: its lazy matcher and
// one-pass Huffman tables are good but not optimal. This encoder finds
// matches with hash chains, then parses each block by shortest path over
// the true bit costs of its symbols, rebuilds the Huffman lengths from
// the parse, and repeats, so the lengths and the parse agree. It returns
// a plain zlib stream, and the caller keeps whichever of it and zlib's
// level 9 is smaller for the image. Deterministic: every parameter is
// fixed, no clock, no randomness.
// ---------------------------------------------------------------------------

/** DEFLATE length-code bases and extra bits, by code 257..285. */
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
/** DEFLATE distance-code bases and extra bits, by code 0..29. */
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenCodeOf(len: number): number {
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function distCodeOf(d: number): number {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= d) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Length code of every length 3..258, and distance code of every distance. */
const LEN_CODE_TABLE = new Uint8Array(259);
for (let l = 3; l <= 258; l++) LEN_CODE_TABLE[l] = lenCodeOf(l);
const DIST_CODE_TABLE = new Uint16Array(32769);
for (let d = 1; d <= 32768; d++) DIST_CODE_TABLE[d] = distCodeOf(d);

/**
 * Candidate match lengths for a longest match of length m: for each length
 * code, its base and the largest length of its range not above m (a length
 * inside a code's range costs the same as the range's largest, so the
 * capped largest is the one that reaches furthest at that cost; the base
 * is a stopping point too).
 */
const CANDIDATE_LENGTHS: number[][] = (() => {
  const arr: number[][] = [];
  for (let m = 0; m <= 258; m++) {
    const set = new Set<number>();
    for (let c = 0; c < 29; c++) {
      if (LEN_BASE[c] > m) break;
      set.add(LEN_BASE[c]);
      const rangeMax = c < 28 ? LEN_BASE[c + 1] - 1 : 258;
      set.add(Math.min(m, rangeMax));
    }
    arr.push([...set].sort((a, b) => a - b));
  }
  return arr;
})();

/** A bit writer: bits go in least-significant first, as DEFLATE packs them. */
class BitOut {
  buf: Uint8Array;
  pos = 0;
  acc = 0;
  nbits = 0;

  constructor(capacity: number) {
    this.buf = new Uint8Array(capacity);
  }

  writeBits(value: number, count: number): void {
    if (this.pos + 8 >= this.buf.length) {
      const grown = new Uint8Array(this.buf.length * 2);
      grown.set(this.buf);
      this.buf = grown;
    }
    this.acc |= ((value & ((1 << count) - 1)) << this.nbits) >>> 0;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }

  writeBit(b: number): void {
    this.writeBits(b, 1);
  }

  alignByte(): void {
    if (this.nbits > 0) {
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc = 0;
      this.nbits = 0;
    }
  }

  bytes(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** The fixed Huffman lengths DEFLATE defines. */
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

/**
 * Length-limited Huffman code lengths (package-merge): every symbol's
 * length is at most maxLen, and the total cost is optimal for that limit.
 * Symbols with frequency 0 get length 0. A package is a node joining two
 * lighter ones; a symbol's length is how many packages of the final list
 * hold it.
 */
function limitedHuffmanLengths(freqs: Uint32Array, maxLen: number): Uint8Array {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  interface Node {
    sym?: number;
    w: number;
    left?: Node;
    right?: Node;
  }
  const items: Node[] = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) items.push({ sym: i, w: freqs[i] });
  if (items.length === 0) return lengths;
  if (items.length === 1) {
    lengths[items[0].sym as number] = 1;
    return lengths;
  }
  items.sort((a, b) => a.w - b.w || (a.sym as number) - (b.sym as number));
  let lists: Node[][] = [items];
  const cap = 2 * items.length - 2;
  for (let level = 1; level < maxLen; level++) {
    const prev = lists[level - 1];
    const packaged: Node[] = [];
    for (let i = 0; i + 1 < prev.length; i += 2) {
      packaged.push({ w: prev[i].w + prev[i + 1].w, left: prev[i], right: prev[i + 1] });
    }
    if (prev.length % 2 === 1) packaged.push(prev[prev.length - 1]);
    const merged: Node[] = [];
    let a = 0;
    let b = 0;
    while (merged.length < cap && (a < packaged.length || b < items.length)) {
      if (b >= items.length || (a < packaged.length && packaged[a].w <= items[b].w)) merged.push(packaged[a++]);
      else merged.push(items[b++]);
    }
    lists.push(merged);
  }
  const counts = new Uint8Array(n);
  const stack: Node[] = [...lists[maxLen - 1]];
  while (stack.length > 0) {
    const node = stack.pop() as Node;
    if (node.sym !== undefined) counts[node.sym]++;
    else {
      stack.push(node.left as Node);
      stack.push(node.right as Node);
    }
  }
  for (let i = 0; i < n; i++) lengths[i] = counts[i];
  return lengths;
}

/** Canonical Huffman codes from lengths (bit-reversed for LSB-first writing). */
function huffmanCodes(lengths: Uint8Array): { codes: Uint32Array; maxLen: number } {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Uint16Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint32Array(maxLen + 2);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l > 0) {
      let c = nextCode[l]++;
      let r = 0;
      for (let k = 0; k < l; k++) {
        r = (r << 1) | (c & 1);
        c >>>= 1;
      }
      codes[i] = r;
    }
  }
  return { codes, maxLen };
}

const FIXED_LIT_CODES = huffmanCodes(FIXED_LIT_LEN);
const FIXED_DIST_CODES = huffmanCodes(FIXED_DIST_LEN);

// ---------------------------------------------------------------------------
// LZ77 match finding (hash chains over the whole input, one pass).
// ---------------------------------------------------------------------------

const HASH_BITS = 16;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
/** Chain walk cap, and the length past which a match is good enough to stop early. */
const MAX_CHAIN = 768;
const GOOD_LEN = 64;

interface Matches {
  len: Uint16Array;
  dist: Uint16Array;
}

function findMatches(data: Uint8Array): Matches {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const mlen = new Uint16Array(n);
  const mdist = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    if (i + 2 >= n) break;
    const h = ((data[i] * 31 + data[i + 1]) * 31 + data[i + 2]) & HASH_MASK;
    let cand = head[h];
    const limit = i > 32768 ? i - 32768 : 0;
    const maxL = Math.min(258, n - i);
    let bestLen = 0;
    let bestDist = 0;
    let chain = 0;
    while (cand >= limit && chain < MAX_CHAIN) {
      // Only a candidate that can beat the current best is worth comparing.
      if (bestLen === 0 || data[cand + bestLen] === data[i + bestLen]) {
        let l = 0;
        while (
          l + 4 <= maxL &&
          data[cand + l] === data[i + l] &&
          data[cand + l + 1] === data[i + l + 1] &&
          data[cand + l + 2] === data[i + l + 2] &&
          data[cand + l + 3] === data[i + l + 3]
        ) {
          l += 4;
        }
        while (l < maxL && data[cand + l] === data[i + l]) l++;
        if (l > bestLen) {
          bestLen = l;
          bestDist = i - cand;
          if (l >= maxL) break;
        }
      }
      cand = prev[cand];
      chain++;
      if (bestLen >= GOOD_LEN && chain >= 8) break;
    }
    if (bestLen >= 3) {
      mlen[i] = bestLen;
      mdist[i] = bestDist;
    }
    prev[i] = head[h];
    head[h] = i;
  }
  return { len: mlen, dist: mdist };
}

// ---------------------------------------------------------------------------
// Optimal parsing (shortest path over the symbols' bit costs) for one block.
// ---------------------------------------------------------------------------

type Symbol = number | { len: number; dist: number };

interface ParsedBlock {
  syms: Symbol[];
  litFreq: Uint32Array;
  distFreq: Uint32Array;
}

function parseBlock(data: Uint8Array, start: number, end: number, matches: Matches, litLen: Uint8Array, distLen: Uint8Array): ParsedBlock {
  const m = end - start;
  const cost = new Float64Array(m + 1).fill(Infinity);
  const choice = new Int32Array(m + 1); // 0 = literal, else the match length
  const choiceDist = new Int32Array(m + 1);
  const lenSymCost = new Float64Array(29);
  for (let c = 0; c < 29; c++) lenSymCost[c] = litLen[257 + c] + LEN_EXTRA[c];
  const candCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) candCost[l] = lenSymCost[LEN_CODE_TABLE[l]];
  cost[0] = 0;
  for (let i = 0; i < m; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const pos = start + i;
    const literalCost = ci + litLen[data[pos]];
    if (literalCost < cost[i + 1]) {
      cost[i + 1] = literalCost;
      choice[i + 1] = 0;
    }
    let ml = matches.len[pos];
    if (ml >= 3) {
      const room = end - pos;
      if (ml > room) ml = room;
      const md = matches.dist[pos];
      const dcost = distLen[DIST_CODE_TABLE[md]] + DIST_EXTRA[DIST_CODE_TABLE[md]];
      const cands = CANDIDATE_LENGTHS[ml];
      for (let k = 0; k < cands.length; k++) {
        const L = cands[k];
        const cc = ci + candCost[L] + dcost;
        const j = i + L;
        if (cc < cost[j]) {
          cost[j] = cc;
          choice[j] = L;
          choiceDist[j] = md;
        }
      }
    }
  }
  // Backtrack: the symbol list and the frequencies it implies.
  const syms: Symbol[] = [];
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let j = m;
  while (j > 0) {
    const L = choice[j];
    if (L === 0) {
      const b = data[start + j - 1];
      syms.push(b);
      litFreq[b]++;
      j--;
    } else {
      const md = choiceDist[j];
      syms.push({ len: L, dist: md });
      litFreq[257 + LEN_CODE_TABLE[L]]++;
      distFreq[DIST_CODE_TABLE[md]]++;
      j -= L;
    }
  }
  syms.reverse();
  litFreq[256]++; // end of block
  return { syms, litFreq, distFreq };
}

// ---------------------------------------------------------------------------
// Writing a block: dynamic Huffman header, or fixed when that is smaller.
// ---------------------------------------------------------------------------

/** The order a dynamic header sends the code-length code's lengths in. */
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface RleToken {
  s: number;
  e: number;
  b: number;
}

/** Run-length encode a code-length sequence into 0..18 tokens. */
function rleLengths(lengths: Uint8Array): RleToken[] {
  const tokens: RleToken[] = [];
  let i = 0;
  const n = lengths.length;
  while (i < n) {
    const v = lengths[i];
    if (v === 0) {
      let run = 0;
      while (i + run < n && lengths[i + run] === 0) run++;
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        tokens.push({ s: 18, e: take - 11, b: 7 });
        left -= take;
      }
      while (left >= 3) {
        const take = Math.min(left, 10);
        tokens.push({ s: 17, e: take - 3, b: 3 });
        left -= take;
      }
      for (; left > 0; left--) tokens.push({ s: 0, e: 0, b: 0 });
      i += run;
    } else {
      tokens.push({ s: v, e: 0, b: 0 });
      let run = 0;
      while (i + 1 + run < n && lengths[i + 1 + run] === v) run++;
      let left = run;
      while (left >= 3) {
        const take = Math.min(left, 6);
        tokens.push({ s: 16, e: take - 3, b: 2 });
        left -= take;
      }
      for (; left > 0; left--) tokens.push({ s: v, e: 0, b: 0 });
      i += 1 + run;
    }
  }
  return tokens;
}

interface DynamicHeader {
  hlit: number;
  hdist: number;
  hclen: number;
  tokens: RleToken[];
  clLen: Uint8Array;
  headerBits: number;
}

function buildDynamicHeader(litLen: Uint8Array, distLen: Uint8Array): DynamicHeader {
  let hlit = 257;
  for (let i = 287; i >= 257; i--) {
    if (litLen[i] > 0) {
      hlit = i + 1;
      break;
    }
  }
  let hdist = 1;
  for (let i = 29; i >= 1; i--) {
    if (distLen[i] > 0) {
      hdist = i + 1;
      break;
    }
  }
  const seq = new Uint8Array(hlit + hdist);
  seq.set(litLen.subarray(0, hlit), 0);
  seq.set(distLen.subarray(0, hdist), hlit);
  const tokens = rleLengths(seq);
  const clFreq = new Uint32Array(19);
  for (const t of tokens) clFreq[t.s]++;
  const clLen = limitedHuffmanLengths(clFreq, 7);
  let hclen = 4;
  for (let i = 18; i >= 4; i--) {
    if (clLen[CL_ORDER[i]] > 0) {
      hclen = i + 1;
      break;
    }
  }
  let headerBits = 5 + 5 + 4 + 3 * hclen;
  for (const t of tokens) headerBits += clLen[t.s] + t.b;
  return { hlit, hdist, hclen, tokens, clLen, headerBits };
}

function symbolBits(syms: Symbol[], litLen: Uint8Array, distLen: Uint8Array): number {
  let bits = 0;
  for (const s of syms) {
    if (typeof s === 'number') {
      bits += litLen[s];
    } else {
      const lc = LEN_CODE_TABLE[s.len];
      bits += litLen[257 + lc] + LEN_EXTRA[lc];
      const dc = DIST_CODE_TABLE[s.dist];
      bits += distLen[dc] + DIST_EXTRA[dc];
    }
  }
  bits += litLen[256];
  return bits;
}

function emitSymbols(out: BitOut, syms: Symbol[], litCodes: { codes: Uint32Array }, litLen: Uint8Array, distCodes: { codes: Uint32Array }, distLen: Uint8Array): void {
  for (const s of syms) {
    if (typeof s === 'number') {
      out.writeBits(litCodes.codes[s], litLen[s]);
    } else {
      const lc = LEN_CODE_TABLE[s.len];
      out.writeBits(litCodes.codes[257 + lc], litLen[257 + lc]);
      if (LEN_EXTRA[lc] > 0) out.writeBits(s.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = DIST_CODE_TABLE[s.dist];
      out.writeBits(distCodes.codes[dc], distLen[dc]);
      if (DIST_EXTRA[dc] > 0) out.writeBits(s.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  out.writeBits(litCodes.codes[256], litLen[256]);
}

function emitBlock(out: BitOut, isLast: boolean, parsed: ParsedBlock, litLen: Uint8Array, distLen: Uint8Array): void {
  const dynBits = symbolBits(parsed.syms, litLen, distLen);
  const header = buildDynamicHeader(litLen, distLen);
  const fixBits = symbolBits(parsed.syms, FIXED_LIT_LEN, FIXED_DIST_LEN);
  out.writeBit(isLast ? 1 : 0);
  if (fixBits <= dynBits + header.headerBits) {
    out.writeBits(1, 2); // fixed Huffman
    emitSymbols(out, parsed.syms, FIXED_LIT_CODES, FIXED_LIT_LEN, FIXED_DIST_CODES, FIXED_DIST_LEN);
  } else {
    out.writeBits(2, 2); // dynamic Huffman
    const litCodes = huffmanCodes(litLen);
    const distCodes = huffmanCodes(distLen);
    const clCodes = huffmanCodes(header.clLen);
    out.writeBits(header.hlit - 257, 5);
    out.writeBits(header.hdist - 1, 5);
    out.writeBits(header.hclen - 4, 4);
    for (let i = 0; i < header.hclen; i++) out.writeBits(header.clLen[CL_ORDER[i]], 3);
    for (const t of header.tokens) {
      out.writeBits(clCodes.codes[t.s], header.clLen[t.s]);
      if (t.b > 0) out.writeBits(t.e, t.b);
    }
    emitSymbols(out, parsed.syms, litCodes, litLen, distCodes, distLen);
  }
}

// ---------------------------------------------------------------------------
// The optimal-parsing encoder: one zlib stream for the filtered data.
// ---------------------------------------------------------------------------

const OPT_BLOCK_SIZE = 200000;
const OPT_ITERS = 3;

/** A frequency table with one added to every count, so the parse's cost
 *  model prices a symbol the previous parse never used like the rare
 *  symbol it would become, never as free (a zero length in the emitted
 *  table would let the parser invent spurious short matches). */
function smoothedFreq(freq: Uint32Array): Uint32Array {
  const f = new Uint32Array(freq.length);
  for (let i = 0; i < freq.length; i++) f[i] = freq[i] + 1;
  return f;
}

function encodeOptimal(data: Uint8Array): Uint8Array {
  const matches = findMatches(data);
  const out = new BitOut(data.length + 65536);
  const n = data.length;
  let pos = 0;
  while (pos < n) {
    const end = Math.min(n, pos + OPT_BLOCK_SIZE);
    const isLast = end === n;
    let dpLitLen = FIXED_LIT_LEN;
    let dpDistLen = FIXED_DIST_LEN;
    let parsed: ParsedBlock | null = null;
    let emitLitLen = FIXED_LIT_LEN;
    let emitDistLen = FIXED_DIST_LEN;
    for (let it = 0; it < OPT_ITERS; it++) {
      parsed = parseBlock(data, pos, end, matches, dpLitLen, dpDistLen);
      emitLitLen = limitedHuffmanLengths(parsed.litFreq, 15);
      emitDistLen = limitedHuffmanLengths(parsed.distFreq, 15);
      if (emitDistLen.every((x) => x === 0)) emitDistLen[0] = 1;
      dpLitLen = limitedHuffmanLengths(smoothedFreq(parsed.litFreq), 15);
      dpDistLen = limitedHuffmanLengths(smoothedFreq(parsed.distFreq), 15);
    }
    emitBlock(out, isLast, parsed as ParsedBlock, emitLitLen, emitDistLen);
    pos = end;
  }
  out.alignByte();
  const raw = out.bytes();
  const zlib = new Uint8Array(raw.length + 6);
  zlib[0] = 0x78;
  zlib[1] = 0xda;
  zlib.set(raw, 2);
  const ad = adler32(data);
  zlib[zlib.length - 4] = (ad >>> 24) & 0xff;
  zlib[zlib.length - 3] = (ad >>> 16) & 0xff;
  zlib[zlib.length - 2] = (ad >>> 8) & 0xff;
  zlib[zlib.length - 1] = ad & 0xff;
  return zlib;
}

// ---------------------------------------------------------------------------
// Run: one answer per instance directory, in sorted order.
// ---------------------------------------------------------------------------

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}
