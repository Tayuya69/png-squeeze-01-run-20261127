// SqueezeBox — a lossless PNG optimizer for make.fun png-squeeze-01.
//
// Strategy (all original work, Node built-ins only, fully deterministic):
//   1. Decode the stored RGBA screenshot.
//   2. Reduce the colour type: palette (<=256 colours, tRNS for alpha) when it
//      fits, grey / grey+alpha when every pixel is grey, RGB when opaque,
//      RGBA otherwise; a single fully-transparent colour value is keyed with
//      tRNS instead of carrying an alpha channel.
//   3. Choose filters per row with three heuristics at once — minimum signed
//      sum, fewest distinct byte pairs, and brute force (each row trial
//      actually deflated against the 32 KiB written before it) — plus the four
//      fixed filters, and keep whichever whole-image encoding deflates
//      smallest.
//   4. Screen candidates with zlib level 6, then re-compress the best two at
//      level 9 (default and filtered strategies) and keep the smallest.
// No wall clock, no randomness, no environment reads: the same input always
// produces the same bytes.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants, createDeflate } from 'node:zlib';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- PNG write
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function pngOf(chunks) {
  let size = SIG.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- PNG read
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  let pa = p - a; if (pa < 0) pa = -pa;
  let pb = p - b; if (pb < 0) pb = -pb;
  let pc = p - c; if (pc < 0) pc = -pc;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIG.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`${type} chunk CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
  }
  if (!header || !ended || idat.length === 0) throw new Error('not a complete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- Filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 255;
    return;
  }
  if (type === 2) {
    if (prev === null) { out.set(cur); return; }
    for (let i = 0; i < n; i++) out[i] = (cur[i] - prev[i]) & 255;
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      out[i] = (cur[i] - ((a + b) >> 1)) & 255;
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = (cur[i] - paeth(a, b, c)) & 255;
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Distinct adjacent byte pairs in a row (stamp array avoids clearing).
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// One fixed filter for every row.
function buildFixed(samples, width, height, bpp, type) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    raw[at] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// Per-row adaptive filters: minsum, pairs and brute force (each trial row
// deflated at level 4 against the 32 KiB already written for that strategy).
// All five trials are computed once per row and shared by the three choices.
function buildAdaptive(samples, width, height, bpp) {
  const stride = width * bpp;
  const size = height * (stride + 1);
  const outMin = new Uint8Array(size);
  const outPairs = new Uint8Array(size);
  const outBrute = new Uint8Array(size);
  const trial = [];
  const trialRow = [];
  for (let t = 0; t < 5; t++) {
    trial.push(new Uint8Array(stride));
    const r = new Uint8Array(stride + 1);
    r[0] = t;
    trialRow.push(r);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      trialRow[t].set(trial[t], 1);
    }
    let bestMin = Infinity; let typeMin = 0;
    let bestPairs = Infinity; let typePairs = 0;
    let bestBrute = Infinity; let typeBrute = 0;
    const dictFrom = Math.max(0, at - 32768);
    const dict = outBrute.subarray(dictFrom, at);
    for (let t = 0; t < 5; t++) {
      const s = signedSum(trial[t]);
      if (s < bestMin) { bestMin = s; typeMin = t; }
      const p = pairsOf(trial[t], seen, ++stamp);
      if (p < bestPairs) { bestPairs = p; typePairs = t; }
      const opts = dict.length === 0
        ? { level: 4, memLevel: 8 }
        : { level: 4, memLevel: 8, dictionary: dict };
      const len = deflateSync(trialRow[t], opts).length;
      if (len < bestBrute) { bestBrute = len; typeBrute = t; }
    }
    outMin.set(trialRow[typeMin], at);
    outPairs.set(trialRow[typePairs], at);
    outBrute.set(trialRow[typeBrute], at);
  }
  return { minsum: outMin, pairs: outPairs, brute: outBrute };
}

// ---------------------------------------------------------------- Analysis
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  return { opaque, grey, colours: many ? null : counts };
}

// The one fully-transparent colour value the image may key by tRNS instead
// of an alpha channel: every non-opaque pixel is that exact value at alpha 0,
// and no opaque pixel shares the value.
function transparentKey(rgba, grey) {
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

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, counts, order) {
  // Map iteration order is first-appearance order (scan order).
  const cols = [...counts.entries()].map(([word, count], first) => ({
    r: (word >>> 24) & 255, g: (word >>> 16) & 255, b: (word >>> 8) & 255, a: word & 255, word, count, first,
  }));
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  cols.sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(cols.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(cols.length * 3);
  let transparent = 0;
  cols.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(cols.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const w = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
    indices[i] = index.get(w);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function channelForm(rgba, grey, opaque) {
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  return { colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns };
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

const SCREEN = { level: 6, memLevel: 8 };

// Screen every candidate form/filter at zlib level 6; return the two best
// distinct candidates (form + filtered raw) by total file bytes.
function screen(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const ranked = [];
  const consider = (form, raw) => {
    const zlib = deflateSync(raw, SCREEN);
    ranked.push({ form, raw, bytes: zlib.length + chunkBytes(form) });
  };
  if (colours !== null) {
    const byCount = paletteForm(rgba, colours, 'count');
    consider(byCount, buildFixed(byCount.samples, width, height, 1, 0));
    const byFirst = paletteForm(rgba, colours, 'first');
    consider(byFirst, buildFixed(byFirst.samples, width, height, 1, 0));
    const adFirst = buildAdaptive(byFirst.samples, width, height, 1);
    consider(byFirst, adFirst.minsum);
    consider(byFirst, adFirst.brute);
    const byLum = paletteForm(rgba, colours, 'luminance');
    consider(byLum, buildFixed(byLum.samples, width, height, 1, 0));
    const ad = buildAdaptive(byLum.samples, width, height, 1);
    consider(byLum, ad.minsum);
    consider(byLum, ad.pairs);
    consider(byLum, ad.brute);
  }
  if (colours === null || grey) {
    const form = channelForm(rgba, grey, opaque);
    for (const t of [0, 1, 2, 4]) consider(form, buildFixed(form.samples, width, height, form.bpp, t));
    const ad = buildAdaptive(form.samples, width, height, form.bpp);
    consider(form, ad.minsum);
    consider(form, ad.pairs);
    consider(form, ad.brute);
  }
  ranked.sort((a, b) => a.bytes - b.bytes);
  return ranked.slice(0, 3);
}

// Deflate `raw` as one zlib stream, forcing a fresh dynamic-Huffman block
// every `chunkBytes` bytes (Z_SYNC_FLUSH keeps the 32 KiB window, so matches
// still reach across the boundary, but each block gets Huffman tables tuned
// to its own data). Deterministic: the flush points are fixed by work, never
// by timing. Returns a Buffer.
function deflateSplit(raw, chunkBytes, opts) {
  return new Promise((resolve, reject) => {
    const d = createDeflate(opts);
    const out = [];
    d.on('data', (c) => out.push(c));
    d.on('error', reject);
    d.on('end', () => resolve(Buffer.concat(out)));
    const step = (at) => {
      if (at >= raw.length) { d.end(); return; }
      const end = Math.min(raw.length, at + chunkBytes);
      d.write(raw.subarray(at, end), () => {
        if (end >= raw.length) { d.end(); return; }
        d.flush(constants.Z_SYNC_FLUSH, () => step(end));
      });
    };
    step(0);
  });
}

// ---------------------------------------------------------------- Main
for (const id of readdirSync(INPUT).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  const best = screen(image.rgba, image.width, image.height);
  let winner = null;
  let winnerCand = null;
  let winnerOpts = null;
  const finish = (cand, level, memLevel, strategy) => {
    const zlib = deflateSync(cand.raw, { level, memLevel, strategy });
    const bytes = zlib.length + chunkBytes(cand.form);
    if (winner === null || bytes < winner.bytes) {
      winner = { form: cand.form, zlib, bytes };
      winnerCand = cand;
      winnerOpts = { level, memLevel, strategy };
    }
  };
  for (const cand of best) {
    finish(cand, 9, 8, constants.Z_DEFAULT_STRATEGY);
    finish(cand, 9, 8, constants.Z_FILTERED);
  }
  // memLevel 9 picks different matches; it sometimes wins, sometimes loses,
  // so try it too on the winning candidate's raw.
  finish(winnerCand, 9, 9, constants.Z_DEFAULT_STRATEGY);
  finish(winnerCand, 9, 9, constants.Z_FILTERED);
  // Block splitting: fresh Huffman tables every 16/32/64/128/256 rows, same
  // settings as the single-shot winner. Keep the smallest stream overall.
  const rowLen = winnerCand.raw.length / image.height;
  for (const rows of [16, 32, 64, 128, 256]) {
    const zlib = await deflateSplit(winnerCand.raw, rows * rowLen, winnerOpts);
    const bytes = zlib.length + chunkBytes(winnerCand.form);
    if (bytes < winner.bytes) winner = { form: winnerCand.form, zlib, bytes };
  }
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), pngOfForm(image.width, image.height, winner.form, winner.zlib));
}
