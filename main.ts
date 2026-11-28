// PNG Squeeze entry — lossless re-encoder for 1280x720 RGBA screenshots.
// Strategy: pick the best colour form (palette / grey / RGB / RGBA, with tRNS
// key where it applies) and the best per-row filter choice by screening with
// zlib, then write the winner with the strongest deflate available.
// Pure Node built-ins only, deterministic, no clock, no network.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const W = 1280;
const H = 720;

// ---------- CRC-32 (PNG) ----------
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
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------- PNG decode to RGBA ----------
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
  }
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
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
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
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------- Filters ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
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
function pairsOf(row, seen, stamp) {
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

// ---------- Image analysis ----------
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}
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
    else if (ct === 4) {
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
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------- Filtered data for a form + filter choice ----------
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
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
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') cost = pairsOf(trial[t], seen, ++stamp);
      else
        cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const FINAL = Object.freeze({ level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0, 'minsum', 'brute']],
      ['luminance', [0, 'minsum', 'brute']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function encodeImage(rgba, width, height) {
  const tEnc0 = performance.now();
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else spare = data;
    }
  }
  // Final encode of the winner with the strongest zlib level, plus the
  // optimal-parse deflate; keep the smallest stream.
  const tScreen = performance.now() - tEnc0;
  const z9 = deflateSync(best.data, FINAL);
  const z6 = deflateSync(best.data, SCREEN);
  let idat = z9.length <= z6.length ? z9 : z6;
  let tOpt = 0;
  // Skip the optimal-parse encoder on "noisy" filtered data: when almost no
  // byte is zero and the byte entropy is high, there are few long matches for
  // the DP to optimise and zlib's greedy matching is already near-optimal
  // (measured: on such data the optimal parse ties or LOSES to zlib9, while
  // costing 2-9 s). The freed time funds the longer hash chain below.
  // One cheap pass over the filtered data for the zero fraction + entropy.
  let zeroFrac = 1;
  let entropy = 0;
  {
    const hist = new Float64Array(256);
    let zeros = 0;
    const d = best.data;
    for (let i = 0; i < d.length; i++) { hist[d[i]]++; if (d[i] === 0) zeros++; }
    zeroFrac = zeros / d.length;
    for (let i = 0; i < 256; i++) {
      const p = hist[i] / d.length;
      if (p > 0) entropy -= p * Math.log2(p);
    }
  }
  const noisy = zeroFrac < 0.30 && entropy > 3.0;
  // Only skip for RGB/RGBA (ct 2/6): on 1-byte-per-pixel data (grey ct 0,
  // palette ct 3) the optimal parse still wins even when noisy — i008
  // (grey, noisy) gains 286 bytes = 7.1 points from it, and a byte there is
  // worth ~7x a byte on the big RGB images (small floor-target gap). The
  // RGB/RGBA noisy images (i002, i007) tie or LOSE to zlib9, so skipping
  // them costs nothing.
  const skipOptimal = noisy && (best.form.colourType === 2 || best.form.colourType === 6);
  // Spend the freed time where a point is cheapest: small (<=1 MB) filtered
  // data with a simple filter (fixed 0, or palette) gets the long chain +
  // 3rd iteration — those images have the highest points-per-byte (i001
  // 0.049, i005 0.036, i008 0.025 pts/byte) and the best gain-per-ms.
  // Complex-filtered small images (e.g. brute) and all large images keep
  // chain512/iter2.
  const smallSimple = best.data.length <= 1000000 && (best.choice === 0 || best.form.colourType === 3);
  const optOpts = smallSimple
    ? { maxChain: 1024, iterations: 3, blockSize: 250000 }
    : { maxChain: 512, iterations: 2, blockSize: 250000 };
  try {
    if (!skipOptimal) {
      const tOpt0 = performance.now();
      const opt = deflateOptimal(best.data, optOpts);
      tOpt = performance.now() - tOpt0;
      if (opt.length < idat.length) idat = opt;
    }
  } catch {
    // Fall back to the zlib stream.
  }
  if (process.env.SQUEEZE_DEBUG) {
    console.error(`${process.env.SQUEEZE_ID ?? ''} ct=${best.form.colourType} choice=${String(best.choice)} zlib6=${z6.length} zlib9=${z9.length} idat=${idat.length} plte=${best.form.plte ? best.form.plte.length : 0} trns=${best.form.trns ? best.form.trns.length : 0} screenMs=${tScreen.toFixed(0)} optMs=${tOpt.toFixed(0)} zeroFrac=${zeroFrac.toFixed(3)} entropy=${entropy.toFixed(2)} skipOpt=${skipOptimal}`);
  }
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Optimal-parse DEFLATE (zopfli-style), pure JS, deterministic, no deps.
// Part A: tables, hash-chain match finder, optimal-parse DP.
// (Developed standalone; inlined into the entry's main.ts after verification.)

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// Length-code boundary values (LEN_BASE entries) used as DP candidate lengths.
const LEN_BOUNDS = LEN_BASE;

function lenSymbol(len) {
  // largest index with LEN_BASE[idx] <= len
  let lo = 0, hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1;
  }
  return lo;
}
function distSymbol(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1;
  }
  return lo;
}

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const WINDOW = 32768;
const MIN_MATCH = 3;
const MAX_MATCH = 258;

function hash3(data, p) {
  return ((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & HASH_MASK;
}

function insertPosition(data, pos, head, prev) {
  const h = hash3(data, pos);
  prev[pos] = head[h];
  head[h] = pos;
}

// Longest match at pos. head/prev hold positions < pos only.
// Also fills recs (Int32Array scratch) with [length, dist] records: each time a
// new longest match is found, the record (length, distance) is appended. Records
// have increasing lengths and increasing distances (candidates are visited in
// increasing-distance order), so the first record with length >= L gives the
// smallest distance of any match of length >= L.
// Returns [bestLen, bestDist, nrecs].
function longestMatch(data, pos, maxLen, head, prev, maxChain, recs) {
  const n = data.length;
  if (pos + MIN_MATCH > n) return [0, 0, 0];
  const limit = pos > WINDOW ? pos - WINDOW : 0;
  const maxPossible = maxLen < n - pos ? maxLen : n - pos;
  // Fast path: a run of identical bytes gives a distance-1 match (the cheapest
  // distance: no extra bits). If it is long, walking the chain only finds
  // longer matches at larger distances that rarely pay off, so return it
  // directly with a single record (distance 1 achieves every length <= L1).
  if (pos > 0 && data[pos] === data[pos - 1]) {
    let l1 = 0;
    const end = pos + maxPossible;
    while (pos + l1 < end && data[pos + l1] === data[pos]) l1++;
    if (l1 >= 32) {
      recs[0] = l1;
      recs[1] = 1;
      return [l1, 1, 1];
    }
  }
  let cand = head[hash3(data, pos)];
  let bestLen = 0;
  let bestDist = 0;
  let chain = 0;
  let nrecs = 0;
  while (cand >= limit && chain < maxChain) {
    chain++;
    // Quick check: only compare fully if the byte after the current best matches.
    if (bestLen > 0 && data[cand + bestLen] !== data[pos + bestLen]) {
      cand = prev[cand];
      continue;
    }
    let l = 0;
    const end = pos + maxPossible;
    let a = cand, b = pos;
    // Byte loop for the first 4 bytes, then packed 32-bit compares (built from
    // individual bytes, so unaligned-safe) for long matches.
    while (b < end && l < 4 && data[a] === data[b]) { a++; b++; l++; }
    if (l === 4) {
      while (b + 4 <= end) {
        const wa = (data[a] << 24) | (data[a + 1] << 16) | (data[a + 2] << 8) | data[a + 3];
        const wb = (data[b] << 24) | (data[b + 1] << 16) | (data[b + 2] << 8) | data[b + 3];
        if (wa !== wb) break;
        a += 4; b += 4; l += 4;
      }
      while (b < end && data[a] === data[b]) { a++; b++; l++; }
    }
    if (l > bestLen) {
      bestLen = l;
      bestDist = pos - cand;
      if (nrecs < 32) {
        recs[nrecs * 2] = l;
        recs[nrecs * 2 + 1] = bestDist;
        nrecs++;
      }
      if (l >= maxPossible) break;
      // Good-match early exit: a long match is rarely beaten; halve the search.
      if (l >= 32) maxChain = (maxChain >> 2) + 1;
    }
    cand = prev[cand];
  }
  return [bestLen, bestDist, nrecs];
}

// Optimal-parse DP. litLen: Uint8Array(288) bit lengths for literal/length symbols.
// distLen: Uint8Array(30) bit lengths for distance symbols.
// Returns { ops (flat Int32Array triples [kind, a, b]), litFreq, distFreq, costBits }.
function optimalParse(data, litLen, distLen, maxChain) {
  const n = data.length;
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  if (n === 0) {
    litFreq[256] = 1;
    return { ops: new Int32Array(0), litFreq, distFreq, costBits: 0 };
  }
  const cost = new Float64Array(n + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const choice = new Int32Array(n + 1); // 0 = literal, else match length
  const choiceDist = new Int32Array(n + 1);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const recs = new Int32Array(64); // [length, dist] records from longestMatch
  // Precompute match bit cost per (lenSymbol, distSymbol) pair lazily via tables.
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    // Insert position i into the chains after using it (matches only see < i).
    // We insert lazily: insert i now so that positions > i can use it, but the
    // match search for i itself must only see positions < i, which holds because
    // we insert i AFTER computing its match.
    if (i + MIN_MATCH <= n) {
      // Match search for position i (sees only positions < i).
      const maxLen = n - i < MAX_MATCH ? n - i : MAX_MATCH;
      const [mlen, mdist, nrecs] = longestMatch(data, i, maxLen, head, prev, maxChain, recs);
      if (mlen >= MIN_MATCH) {
        // Candidate lengths: the largest length in each length-code range
        // (same code bits, so the longest in a range is always best), up to mlen.
        // The distance for a candidate length L is the smallest distance of any
        // match of length >= L (first record with length >= L).
        let ri = 0;
        for (let ls = 0; ls < 29 && LEN_BASE[ls] <= mlen; ls++) {
          const rangeMax = ls < 28 ? LEN_BASE[ls + 1] - 1 : 258;
          const L = rangeMax < mlen ? rangeMax : mlen;
          while (ri < nrecs && recs[ri * 2] < L) ri++;
          const d = ri < nrecs ? recs[ri * 2 + 1] : mdist;
          const ds = distSymbol(d);
          const mc = litLen[257 + ls] + LEN_EXTRA[ls] + distLen[ds] + DIST_EXTRA[ds];
          const nc = ci + mc;
          if (nc < cost[i + L]) {
            cost[i + L] = nc;
            choice[i + L] = L;
            choiceDist[i + L] = d;
          }
        }
      }
      // Literal step.
      const nc = ci + litLen[data[i]];
      if (nc < cost[i + 1]) {
        cost[i + 1] = nc;
        choice[i + 1] = 0;
      }
      // Now insert position i for future positions.
      insertPosition(data, i, head, prev);
    } else {
      // Near the end: only literals possible.
      const nc = ci + litLen[data[i]];
      if (nc < cost[i + 1]) {
        cost[i + 1] = nc;
        choice[i + 1] = 0;
      }
    }
  }
  // Backtrack.
  const opsRev = [];
  let p = n;
  while (p > 0) {
    const c = choice[p];
    if (c === 0) {
      const b = data[p - 1];
      opsRev.push(0, b, 0);
      litFreq[b]++;
      p -= 1;
    } else {
      const d = choiceDist[p];
      opsRev.push(1, c, d);
      litFreq[257 + lenSymbol(c)]++;
      distFreq[distSymbol(d)]++;
      p -= c;
    }
  }
  litFreq[256] = 1;
  const nops = opsRev.length / 3;
  const ops = new Int32Array(opsRev.length);
  for (let k = 0; k < nops; k++) {
    ops[k * 3] = opsRev[(nops - 1 - k) * 3];
    ops[k * 3 + 1] = opsRev[(nops - 1 - k) * 3 + 1];
    ops[k * 3 + 2] = opsRev[(nops - 1 - k) * 3 + 2];
  }
  return { ops, litFreq, distFreq, costBits: cost[n] };
}

// Part B: length-limited Huffman, bit writer, block emission, driver.
// Appended to /tmp/deflate.mjs (Part A).

// ---- Huffman with a length limit (heap-free two-queue build + Kraft repair) ----
function buildHuffman(freq, maxBits) {
  const n = freq.length;
  // Symbols with nonzero frequency.
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return { lengths: new Uint8Array(n), codes: new Uint32Array(n) };
  if (syms.length === 1) {
    // Add a dummy zero-frequency symbol so the tree has two leaves.
    for (let i = 0; i < n; i++) {
      if (freq[i] === 0) { syms.push(i); break; }
    }
  }
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  // Two-queue Huffman: leaves (sorted) + internal nodes (nondecreasing freq).
  // q2 holds node INDICES into nodes (creation order); takeSmallest returns an
  // index, so no linear indexOf search is needed when linking children.
  const lengths = new Int32Array(n);
  // Represent a node as {f, s (symbol or -1), l, r (child indices into nodes), depth}.
  const nodes = [];
  for (const s of syms) nodes.push({ f: freq[s], s, l: -1, r: -1 });
  let q1 = 0; // index into nodes for leaves (they occupy nodes[0..syms.length-1] in order)
  const q2 = []; // internal-node indices in creation order (frequencies nondecreasing)
  let q2i = 0;
  const takeSmallest = () => {
    const ai = q1 < syms.length ? q1 : -1;
    const bi = q2i < q2.length ? q2[q2i] : -1;
    if (bi < 0 || (ai >= 0 && nodes[ai].f <= nodes[bi].f)) { q1++; return ai; }
    q2i++;
    return bi;
  };
  let total = syms.length;
  while (total > 1) {
    const xi = takeSmallest();
    const yi = takeSmallest();
    const node = { f: nodes[xi].f + nodes[yi].f, s: -1, l: xi, r: yi };
    nodes.push(node);
    q2.push(nodes.length - 1);
    total--;
  }
  // Depths via stack traversal from the root (last node).
  const root = nodes[nodes.length - 1];
  const stack = [[root, 0]];
  while (stack.length > 0) {
    const [nd, d] = stack.pop();
    if (nd.s >= 0) lengths[nd.s] = d;
    else {
      stack.push([nodes[nd.l], d + 1]);
      stack.push([nodes[nd.r], d + 1]);
    }
  }
  // Length-limit to maxBits (zlib's overflow method): cap the over-long codes,
  // then rebalance bl_count so Kraft == 1 again, and reassign lengths to
  // symbols by frequency rank (least frequent gets the longest lengths).
  let overflow = 0;
  for (const s of syms) if (lengths[s] > maxBits) overflow++;
  if (overflow > 0) {
    const blCount = new Int32Array(maxBits + 1);
    for (const s of syms) blCount[Math.min(lengths[s], maxBits)]++;
    do {
      let bits = maxBits - 1;
      while (bits > 0 && blCount[bits] === 0) bits--;
      if (bits === 0) break; // should not happen for a real Huffman tree
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    } while (overflow > 0);
    // Reassign: symbols sorted by frequency ascending get the longest
    // lengths first (blCount[maxBits] of them), then shorter, etc.
    const sorted = [...syms].sort((a, b) => freq[a] - freq[b] || a - b);
    const newLengths = new Int32Array(n);
    let idx = 0;
    for (let l = maxBits; l >= 1; l--) {
      for (let k = 0; k < blCount[l] && idx < sorted.length; k++) {
        newLengths[sorted[idx++]] = l;
      }
    }
    while (idx < sorted.length) newLengths[sorted[idx++]] = maxBits;
    lengths.set(newLengths);
  }
  // Safety net: the code must be complete (Kraft == 1). The overflow fix
  // under-corrects when the over-long symbols are much deeper than maxBits+1
  // (rare). If Kraft != 1, fall back to a complete fixed-length code, giving
  // the shorter lengths to the most frequent symbols.
  {
    const TARGET = 1 << maxBits;
    let totalU = 0;
    for (const s of syms) totalU += 1 << (maxBits - lengths[s]);
    if (totalU !== TARGET) {
      const m = syms.length;
      const L = Math.max(1, Math.ceil(Math.log2(m)));
      const nShort = (1 << L) - m; // symbols getting length L-1
      const byFreq = [...syms].sort((a, b) => freq[b] - freq[a] || a - b);
      const fb = new Int32Array(n);
      for (let i = 0; i < m; i++) fb[byFreq[i]] = i < nShort ? Math.max(1, L - 1) : L;
      lengths.set(fb);
    }
  }
  // Canonical codes.
  const maxLen = Math.max(1, ...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint32Array(n);
  const outLen = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    outLen[i] = l;
    if (l > 0) {
      codes[i] = reverseBits(nextCode[l]++, l);
    }
  }
  return { lengths: outLen, codes };
}
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

// ---- Bit writer (DEFLATE: bits packed LSB-first) ----
class BitWriter {
  constructor() {
    this.out = [];
    this.acc = 0;
    this.nbits = 0;
  }
  write(code, len) {
    if (len === 0) return;
    this.acc |= (code & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.out.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeBit(b) {
    this.write(b, 1);
  }
  // Pad with zero bits to a byte boundary.
  align() {
    if (this.nbits > 0) {
      this.out.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  bytes() {
    const out = new Uint8Array(this.out.length + (this.nbits > 0 ? 1 : 0));
    out.set(this.out);
    if (this.nbits > 0) out[this.out.length] = this.acc & 0xff;
    return out;
  }
  bitLength() {
    return this.out.length * 8 + this.nbits;
  }
}

// Fixed Huffman lengths (DEFLATE standard).
const FIXED_LIT = new Uint8Array(288);
const FIXED_DIST = new Uint8Array(30);
for (let i = 0; i < 144; i++) FIXED_LIT[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT[i] = 8;
FIXED_DIST.fill(5);

// ---- Dynamic-block table construction ----
// RLE-encode the literal/length + distance code lengths. Returns { seq, freq }
// where seq is an array of [symbol, extraBits, extraValue] triples using
// symbols 0..15 (literal length), 16 (repeat prev 3-6), 17 (repeat 0, 3-10),
// 18 (repeat 0, 11-138).
function rleLengths(lengths) {
  const seq = [];
  const freq = new Uint32Array(19);
  let i = 0;
  const n = lengths.length;
  while (i < n) {
    const v = lengths[i];
    if (v === 0) {
      let run = 0;
      while (i + run < n && lengths[i + run] === 0) run++;
      i += run;
      while (run >= 11) {
        const take = run > 138 ? 138 : run;
        seq.push([18, 7, take - 11]);
        freq[18]++;
        run -= take;
      }
      if (run >= 3) {
        seq.push([17, 3, run - 3]);
        freq[17]++;
        run = 0;
      }
      while (run > 0) {
        seq.push([0, 0, 0]);
        freq[0]++;
        run--;
      }
    } else {
      seq.push([v, 0, 0]);
      freq[v]++;
      i++;
      let run = 0;
      while (i + run < n && lengths[i + run] === v) run++;
      i += run;
      while (run >= 3) {
        const take = run > 6 ? 6 : run;
        seq.push([16, 2, take - 3]);
        freq[16]++;
        run -= take;
      }
      while (run > 0) {
        seq.push([v, 0, 0]);
        freq[v]++;
        run--;
      }
    }
  }
  return { seq, freq };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Build the dynamic-block table data. Returns { hlit, hdist, hclen, clLengths,
// clCodes, seq, tableBits } where tableBits is the number of bits the table takes
// (excluding the 3-bit block header).
function dynamicTable(litLengths, distLengths) {
  let hlit = 29; // codes 257..286 -> HLIT = hlit
  while (hlit > 0 && litLengths[257 + hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(257 + hlit + hdist);
  all.set(litLengths.subarray(0, 257 + hlit));
  all.set(distLengths.subarray(0, hdist), 257 + hlit);
  const { seq, freq } = rleLengths(all);
  const cl = buildHuffman(freq, 7);
  let hclen = 19;
  while (hclen > 4 && cl.lengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  let tableBits = 5 + 5 + 4 + 3 * hclen;
  for (const [sym, eb, ev] of seq) tableBits += cl.lengths[sym] + eb;
  return { hlit, hdist, hclen, clLengths: cl.lengths, clCodes: cl.codes, seq, tableBits };
}

function writeDynamicTable(bw, tab) {
  bw.write(tab.hlit, 5); // HLIT = number of literal/length codes - 257
  bw.write(tab.hdist - 1, 5); // HDIST = number of distance codes - 1
  bw.write(tab.hclen - 4, 4); // HCLEN = number of code-length codes - 4
  for (let k = 0; k < tab.hclen; k++) bw.write(tab.clLengths[CL_ORDER[k]], 3);
  for (const [sym, eb, ev] of tab.seq) {
    bw.write(tab.clCodes[sym], tab.clLengths[sym]);
    if (eb > 0) bw.write(ev, eb);
  }
}

// Emit the ops with the given literal/length and distance Huffman codes.
function writeOps(bw, ops, litCodes, litLengths, distCodes, distLengths) {
  const nops = ops.length / 3;
  for (let k = 0; k < nops; k++) {
    const kind = ops[k * 3];
    if (kind === 0) {
      const b = ops[k * 3 + 1];
      bw.write(litCodes[b], litLengths[b]);
    } else {
      const len = ops[k * 3 + 1];
      const dist = ops[k * 3 + 2];
      const ls = lenSymbol(len);
      bw.write(litCodes[257 + ls], litLengths[257 + ls]);
      if (LEN_EXTRA[ls] > 0) bw.write(len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSymbol(dist);
      bw.write(distCodes[ds], distLengths[ds]);
      if (DIST_EXTRA[ds] > 0) bw.write(dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.write(litCodes[256], litLengths[256]); // end of block
}

// Bit cost of the ops under given code lengths (excludes block header/table).
function opsCostBits(ops, litLengths, distLengths) {
  let bits = 0;
  const nops = ops.length / 3;
  for (let k = 0; k < nops; k++) {
    if (ops[k * 3] === 0) bits += litLengths[ops[k * 3 + 1]];
    else {
      const len = ops[k * 3 + 1];
      const dist = ops[k * 3 + 2];
      const ls = lenSymbol(len);
      const ds = distSymbol(dist);
      bits += litLengths[257 + ls] + LEN_EXTRA[ls] + distLengths[ds] + DIST_EXTRA[ds];
    }
  }
  bits += litLengths[256];
  return bits;
}

// ---- Driver ----
// Encode one block (Uint8Array) to its best deflate bitstream (no zlib wrapper).
// Returns a BitWriter positioned at the end of the block (BFINAL as given).
function encodeBlock(block, bfinal, maxChain, iterations) {
  const litH0 = { lengths: FIXED_LIT };
  const distH0 = { lengths: FIXED_DIST };
  let r = optimalParse(block, FIXED_LIT, FIXED_DIST, maxChain);
  let ops = r.ops;
  let litFreq = r.litFreq;
  let distFreq = r.distFreq;
  for (let it = 1; it < iterations; it++) {
    const lh = buildHuffman(litFreq, 15);
    const dh = buildHuffman(distFreq, 15);
    // Cost model for the re-parse: a symbol the previous parse never used has
    // Huffman length 0, which would make the DP think it is free. Fall back to
    // the fixed-Huffman length for unused symbols so no symbol is free.
    const litCost = new Uint8Array(288);
    const distCost = new Uint8Array(30);
    for (let i = 0; i < 288; i++) litCost[i] = lh.lengths[i] > 0 ? lh.lengths[i] : FIXED_LIT[i];
    for (let i = 0; i < 30; i++) distCost[i] = dh.lengths[i] > 0 ? dh.lengths[i] : FIXED_DIST[i];
    r = optimalParse(block, litCost, distCost, maxChain);
    ops = r.ops;
    litFreq = r.litFreq;
    distFreq = r.distFreq;
  }
  // Final Huffman tables from the last parse.
  const litH = buildHuffman(litFreq, 15);
  let distH = buildHuffman(distFreq, 15);
  // No matches at all: force one distance code so the dynamic table is valid.
  let hasDist = false;
  for (let i = 0; i < 30; i++) if (distFreq[i] > 0) { hasDist = true; break; }
  if (!hasDist) {
    distH = { lengths: new Uint8Array(30), codes: new Uint32Array(30) };
    distH.lengths[0] = 1;
    distH.codes[0] = 0;
  }
  // Measure candidates.
  const fixedBits = 3 + opsCostBits(ops, FIXED_LIT, FIXED_DIST);
  const tab = dynamicTable(litH.lengths, distH.lengths);
  const dynBits = 3 + tab.tableBits + opsCostBits(ops, litH.lengths, distH.lengths);
  // Stored: 3 header bits + pad to byte + 32 (LEN/NLEN) + 8*len.
  const storedBits = 3 + 7 + 32 + block.length * 8; // worst-case pad 7; measured exactly below
  let best = 'fixed';
  let bestBits = fixedBits;
  if (dynBits < bestBits) { best = 'dynamic'; bestBits = dynBits; }
  // Stored size depends on the bit position where the block starts; the caller
  // handles alignment, so use the conservative estimate here and let the caller
  // re-check. For our data stored is never competitive; keep the estimate.
  if (storedBits < bestBits) { best = 'stored'; bestBits = storedBits; }
  const bw = new BitWriter();
  bw.write(bfinal, 1);
  if (best === 'fixed') {
    bw.write(1, 2); // BTYPE 01
    writeOps(bw, ops, fixedCodes(), FIXED_LIT, fixedDistCodes(), FIXED_DIST);
  } else if (best === 'dynamic') {
    bw.write(2, 2); // BTYPE 10
    writeDynamicTable(bw, tab);
    writeOps(bw, ops, litH.codes, litH.lengths, distH.codes, distH.lengths);
  } else {
    bw.write(0, 2); // BTYPE 00
    bw.align();
    const len = block.length;
    bw.out.push(len & 0xff, (len >>> 8) & 0xff, (~len) & 0xff, ((~len) >>> 8) & 0xff);
    for (let i = 0; i < len; i++) bw.out.push(block[i]);
  }
  return bw;
}

let _fixedCodes = null;
let _fixedDistCodes = null;
function fixedCodes() {
  if (_fixedCodes) return _fixedCodes;
  const codes = new Uint32Array(288);
  for (let i = 0; i < 144; i++) codes[i] = reverseBits(0x30 + i, 8);
  for (let i = 144; i < 256; i++) codes[i] = reverseBits(0x190 + (i - 144), 9);
  for (let i = 256; i < 280; i++) codes[i] = reverseBits(i - 256, 7);
  for (let i = 280; i < 288; i++) codes[i] = reverseBits(0xc0 + (i - 280), 8);
  _fixedCodes = codes;
  return codes;
}
function fixedDistCodes() {
  if (_fixedDistCodes) return _fixedDistCodes;
  const codes = new Uint32Array(30);
  for (let i = 0; i < 30; i++) codes[i] = reverseBits(i, 5);
  _fixedDistCodes = codes;
  return codes;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Full zlib stream of data using optimal-parse deflate.
function deflateOptimal(data, opts = {}) {
  const blockSize = opts.blockSize ?? 250000;
  const maxChain = opts.maxChain ?? 128;
  const iterations = opts.iterations ?? 2;
  const bw = new BitWriter();
  if (data.length === 0) {
    bw.write(1, 1); bw.write(0, 2); bw.align();
    bw.out.push(0, 0, 0xff, 0xff);
    const body = bw.bytes();
    return wrapZlib(body, data);
  }
  const nblocks = Math.max(1, Math.ceil(data.length / blockSize));
  for (let b = 0; b < nblocks; b++) {
    const start = b * blockSize;
    const end = Math.min(data.length, start + blockSize);
    encodeBlockInto(bw, data.subarray(start, end), b === nblocks - 1 ? 1 : 0, maxChain, iterations);
  }
  return wrapZlib(bw.bytes(), data);
}

function wrapZlib(deflateBytes, data) {
  const ad = adler32(data);
  const out = new Uint8Array(2 + deflateBytes.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(deflateBytes, 2);
  out[2 + deflateBytes.length] = (ad >>> 24) & 0xff;
  out[3 + deflateBytes.length] = (ad >>> 16) & 0xff;
  out[4 + deflateBytes.length] = (ad >>> 8) & 0xff;
  out[5 + deflateBytes.length] = ad & 0xff;
  return out;
}

// Same as encodeBlock but writes into the shared BitWriter bw.
function encodeBlockInto(bw, block, bfinal, maxChain, iterations) {
  let r = optimalParse(block, FIXED_LIT, FIXED_DIST, maxChain);
  let ops = r.ops;
  let litFreq = r.litFreq;
  let distFreq = r.distFreq;
  for (let it = 1; it < iterations; it++) {
    const lh = buildHuffman(litFreq, 15);
    const dh = buildHuffman(distFreq, 15);
    // Cost model for the re-parse: a symbol the previous parse never used has
    // Huffman length 0, which would make the DP think it is free. Fall back to
    // the fixed-Huffman length for unused symbols so no symbol is free.
    const litCost = new Uint8Array(288);
    const distCost = new Uint8Array(30);
    for (let i = 0; i < 288; i++) litCost[i] = lh.lengths[i] > 0 ? lh.lengths[i] : FIXED_LIT[i];
    for (let i = 0; i < 30; i++) distCost[i] = dh.lengths[i] > 0 ? dh.lengths[i] : FIXED_DIST[i];
    r = optimalParse(block, litCost, distCost, maxChain);
    ops = r.ops;
    litFreq = r.litFreq;
    distFreq = r.distFreq;
  }
  const litH = buildHuffman(litFreq, 15);
  let distH = buildHuffman(distFreq, 15);
  let hasDist = false;
  for (let i = 0; i < 30; i++) if (distFreq[i] > 0) { hasDist = true; break; }
  if (!hasDist) {
    distH = { lengths: new Uint8Array(30), codes: new Uint32Array(30) };
    distH.lengths[0] = 1;
    distH.codes[0] = 0;
  }
  const fixedBits = 3 + opsCostBits(ops, FIXED_LIT, FIXED_DIST);
  const tab = dynamicTable(litH.lengths, distH.lengths);
  const dynBits = 3 + tab.tableBits + opsCostBits(ops, litH.lengths, distH.lengths);
  // Stored cost at the current bit position: 3 header bits, pad to byte, 32, data.
  const bitsUsed = bw.bitLength();
  const storedBits = 3 + ((8 - ((bitsUsed + 3) % 8)) % 8) + 32 + block.length * 8;
  let best = 'fixed';
  let bestBits = fixedBits;
  if (dynBits < bestBits) { best = 'dynamic'; bestBits = dynBits; }
  if (storedBits < bestBits) { best = 'stored'; bestBits = storedBits; }
  bw.write(bfinal, 1);
  if (best === 'fixed') {
    bw.write(1, 2);
    writeOps(bw, ops, fixedCodes(), FIXED_LIT, fixedDistCodes(), FIXED_DIST);
  } else if (best === 'dynamic') {
    bw.write(2, 2);
    writeDynamicTable(bw, tab);
    writeOps(bw, ops, litH.codes, litH.lengths, distH.codes, distH.lengths);
  } else {
    bw.write(0, 2);
    bw.align();
    const len = block.length;
    bw.out.push(len & 0xff, (len >>> 8) & 0xff, (~len) & 0xff, ((~len) >>> 8) & 0xff);
    for (let i = 0; i < len; i++) bw.out.push(block[i]);
  }
}

for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (process.env.SQUEEZE_DEBUG) process.env.SQUEEZE_ID = id;
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(rgba, width, height));
}
