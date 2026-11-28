// png-squeeze-01: losslessly re-encode 1280x720 RGBA screenshots as small PNGs.
// Reads /input/i00X/image.png, writes /output/i00X/image.png for i001..i008.
// Deterministic: no clock, no environment, no randomness; stdlib only.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------- CRC32 ----------
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------- PNG chunk writing ----------
function chunk(buf, pos, type, data, dataLen) {
  buf.writeUInt32BE(dataLen, pos);
  buf.write(type, pos + 4, 'ascii');
  if (dataLen > 0) data.copy(buf, pos + 8, 0, dataLen);
  const crc = crc32(buf, pos + 4, pos + 8 + dataLen);
  buf.writeUInt32BE(crc, pos + 8 + dataLen);
  return pos + 12 + dataLen;
}

// ---------- Paeth predictor ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// ---------- Decode input PNG (bit depth 8, non-interlaced) ----------
function decodePng(file) {
  if (file.length < 8 || file.readUInt32BE(0) !== 0x89504e47) {
    throw new Error('not a PNG');
  }
  let pos = 8;
  let width = 0, height = 0, colorType = 0, interlace = 0;
  const idatParts = [];
  while (pos + 12 <= file.length) {
    const len = file.readUInt32BE(pos);
    const type = file.toString('ascii', pos + 4, pos + 8);
    if (type === 'IHDR') {
      width = file.readUInt32BE(pos + 8);
      height = file.readUInt32BE(pos + 12);
      const bitDepth = file.readUInt8(pos + 16);
      colorType = file.readUInt8(pos + 17);
      interlace = file.readUInt8(pos + 20);
      if (bitDepth !== 8) throw new Error('unsupported bit depth');
      if (interlace !== 0) throw new Error('interlaced input');
    } else if (type === 'IDAT') {
      idatParts.push(file.subarray(pos + 8, pos + 8 + len));
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
  const rowLen = width * channels;
  const inflated = inflateSync(Buffer.concat(idatParts));
  // Undo per-row filters.
  const unfiltered = Buffer.alloc(height * rowLen);
  const prevRow = Buffer.alloc(rowLen);
  const curRow = Buffer.alloc(rowLen);
  for (let y = 0; y < height; y++) {
    const ftype = inflated[y * (rowLen + 1)];
    curRow.set(inflated.subarray(y * (rowLen + 1) + 1, y * (rowLen + 1) + 1 + rowLen));
    for (let i = 0; i < rowLen; i++) {
      const a = i >= channels ? curRow[i - channels] : 0;
      const b = y > 0 ? prevRow[i] : 0;
      const c = y > 0 && i >= channels ? prevRow[i - channels] : 0;
      const x = curRow[i];
      let v;
      if (ftype === 0) v = x;
      else if (ftype === 1) v = (x + a) & 0xff;
      else if (ftype === 2) v = (x + b) & 0xff;
      else if (ftype === 3) v = (x + ((a + b) >> 1)) & 0xff;
      else v = (x + paeth(a, b, c)) & 0xff;
      curRow[i] = v;
    }
    unfiltered.set(curRow, y * rowLen);
    prevRow.set(curRow);
  }
  // Convert to RGBA.
  const rgba = Buffer.alloc(width * height * 4);
  const n = width * height;
  if (colorType === 6) {
    unfiltered.copy(rgba, 0, 0, n * 4);
  } else if (colorType === 2) {
    for (let i = 0; i < n; i++) {
      rgba[i * 4] = unfiltered[i * 3];
      rgba[i * 4 + 1] = unfiltered[i * 3 + 1];
      rgba[i * 4 + 2] = unfiltered[i * 3 + 2];
      rgba[i * 4 + 3] = 255;
    }
  } else if (colorType === 0) {
    for (let i = 0; i < n; i++) {
      const g = unfiltered[i];
      rgba[i * 4] = g; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let i = 0; i < n; i++) {
      const g = unfiltered[i * 2];
      rgba[i * 4] = g; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] = unfiltered[i * 2 + 1];
    }
  } else {
    throw new Error('unsupported input colour type');
  }
  return { width, height, rgba };
}

// ---------- Encode helpers ----------
function paethRow(cur, prev, out, bpp, rowLen) {
  for (let i = 0; i < rowLen; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev !== null ? prev[i] : 0;
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = (cur[i] - paeth(a, b, c)) & 0xff;
  }
}

// Adaptive filter: per row pick the filter minimising the sum of signed
// magnitudes; deterministic tie-break toward the lower filter number.
function adaptiveFilter(raw, width, height, bpp) {
  const rowLen = width * bpp;
  const out = Buffer.alloc(height * (rowLen + 1));
  const prev = Buffer.alloc(rowLen);
  const best = Buffer.alloc(rowLen);
  const trial = Buffer.alloc(rowLen);
  for (let y = 0; y < height; y++) {
    const src = y * (rowLen + 1) + 1;
    const cur = raw.subarray(src, src + rowLen);
    let bestCost = Infinity;
    let bestType = 0;
    for (let ftype = 0; ftype <= 4; ftype++) {
      let cost = 0;
      if (ftype === 4) {
        paethRow(cur, y > 0 ? prev : null, trial, bpp, rowLen);
      } else {
        for (let i = 0; i < rowLen; i++) {
          const a = i >= bpp ? cur[i - bpp] : 0;
          const b = y > 0 ? prev[i] : 0;
          const c = y > 0 && i >= bpp ? prev[i - bpp] : 0;
          const x = cur[i];
          let v;
          if (ftype === 0) v = x;
          else if (ftype === 1) v = (x - a) & 0xff;
          else if (ftype === 2) v = (x - b) & 0xff;
          else v = (x - ((a + b) >> 1)) & 0xff;
          trial[i] = v;
        }
      }
      for (let i = 0; i < rowLen; i++) {
        const t = trial[i];
        cost += t < 128 ? t : 256 - t;
      }
      if (cost < bestCost) {
        bestCost = cost;
        bestType = ftype;
        best.set(trial);
      }
    }
    out[y * (rowLen + 1)] = bestType;
    out.set(best, y * (rowLen + 1) + 1);
    prev.set(cur);
  }
  return out;
}

function fixedPaeth(raw, width, height, bpp) {
  const rowLen = width * bpp;
  const out = Buffer.alloc(height * (rowLen + 1));
  const prev = Buffer.alloc(rowLen);
  for (let y = 0; y < height; y++) {
    const src = y * (rowLen + 1) + 1;
    const cur = raw.subarray(src, src + rowLen);
    out[y * (rowLen + 1)] = 4;
    paethRow(cur, y > 0 ? prev : null,
      out.subarray(y * (rowLen + 1) + 1, y * (rowLen + 1) + 1 + rowLen), bpp, rowLen);
    prev.set(cur);
  }
  return out;
}

// Build the raw scanline stream (zero filter bytes + already-reduced pixel data).
function buildRaw(pixelData, width, height, bpp) {
  const rowLen = width * bpp;
  const raw = Buffer.alloc(height * (rowLen + 1));
  for (let y = 0; y < height; y++) {
    pixelData.copy(raw, y * (rowLen + 1) + 1, y * rowLen, (y + 1) * rowLen);
  }
  return raw;
}

// Assemble the final PNG file: IHDR, [PLTE, [tRNS]], IDAT, IEND only.
function assemblePng(width, height, colorType, palette, trns, idat) {
  const plteLen = palette ? palette.length : 0;
  const trnsLen = trns ? trns.length : 0;
  const total = 8 + 25 + (palette ? 12 + plteLen : 0) + (trns ? 12 + trnsLen : 0) +
    12 + idat.length + 12;
  const buf = Buffer.alloc(total);
  buf.writeUInt32BE(0x89504e47, 0);
  buf.writeUInt32BE(0x0d0a1a0a, 4);
  let pos = 8;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;          // bit depth 8
  ihdr[9] = colorType;
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  pos = chunk(buf, pos, 'IHDR', ihdr, 13);
  if (palette) pos = chunk(buf, pos, 'PLTE', palette, plteLen);
  if (trns) pos = chunk(buf, pos, 'tRNS', trns, trnsLen);
  pos = chunk(buf, pos, 'IDAT', idat, idat.length);
  pos = chunk(buf, pos, 'IEND', buf, 0);
  return buf.subarray(0, pos);
}

function deflate(buf) {
  return deflateSync(buf, { level: 9, memLevel: 9 });
}

// Encode one RGBA image; returns the smallest deterministic PNG we can make
// within the work budget.
function encodePng(width, height, rgba) {
  const n = width * height;
  // Single analysis pass: grey, opaque, unique colours in first-occurrence order.
  let allGrey = true;
  let allOpaque = true;
  let uniqueCount = 0;
  const firstIndex = new Map();
  const indexOf = new Map();
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    const key = (((r << 24) | (g << 16) | (b << 8) | a) >>> 0);
    if (!firstIndex.has(key)) {
      firstIndex.set(key, uniqueCount);
      indexOf.set(uniqueCount, key);
      uniqueCount++;
    }
  }
  const palettePossible = uniqueCount <= 256;

  // Choose the colour type (provably lossless reductions only).
  let colorType;
  let usePalette = false;
  if (allGrey && allOpaque) {
    colorType = 0;
  } else if (allGrey && palettePossible) {
    colorType = 3; usePalette = true;
  } else if (allGrey) {
    colorType = 4;
  } else if (palettePossible) {
    colorType = 3; usePalette = true;
  } else if (allOpaque) {
    colorType = 2;
  } else {
    colorType = 6;
  }

  // Build reduced pixel data.
  let bpp;
  let pixelData;
  let palette = null;
  let trns = null;
  if (usePalette) {
    bpp = 1;
    pixelData = Buffer.alloc(n);
    for (let i = 0; i < n; i++) {
      const key = (((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0);
      pixelData[i] = firstIndex.get(key);
    }
    palette = Buffer.alloc(uniqueCount * 3);
    let maxAlphaIndex = -1;
    for (let idx = 0; idx < uniqueCount; idx++) {
      const key = indexOf.get(idx);
      palette[idx * 3] = (key >>> 24) & 0xff;
      palette[idx * 3 + 1] = (key >>> 16) & 0xff;
      palette[idx * 3 + 2] = (key >>> 8) & 0xff;
      if ((key & 0xff) !== 255) maxAlphaIndex = idx;
    }
    if (maxAlphaIndex >= 0) {
      trns = Buffer.alloc(maxAlphaIndex + 1);
      for (let idx = 0; idx <= maxAlphaIndex; idx++) {
        trns[idx] = indexOf.get(idx) & 0xff;
      }
    }
  } else if (colorType === 0) {
    bpp = 1;
    pixelData = Buffer.alloc(n);
    for (let i = 0; i < n; i++) pixelData[i] = rgba[i * 4];
  } else if (colorType === 4) {
    bpp = 2;
    pixelData = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) {
      pixelData[i * 2] = rgba[i * 4];
      pixelData[i * 2 + 1] = rgba[i * 4 + 3];
    }
  } else if (colorType === 2) {
    bpp = 3;
    pixelData = Buffer.alloc(n * 3);
    for (let i = 0; i < n; i++) {
      pixelData[i * 3] = rgba[i * 4];
      pixelData[i * 3 + 1] = rgba[i * 4 + 1];
      pixelData[i * 3 + 2] = rgba[i * 4 + 2];
    }
  } else {
    bpp = 4;
    pixelData = Buffer.alloc(n * 4);
    rgba.copy(pixelData, 0, 0, n * 4);
  }

  const raw = buildRaw(pixelData, width, height, bpp);
  const adaptive = adaptiveFilter(raw, width, height, bpp);
  let idat = deflate(adaptive);
  // For larger pixel depths a fixed-Paeth stream sometimes deflates smaller;
  // keep the smaller of the two (tie -> adaptive).
  if (bpp >= 3) {
    const paethRaw = fixedPaeth(raw, width, height, bpp);
    const idat2 = deflate(paethRaw);
    if (idat2.length < idat.length) idat = idat2;
  }
  return assemblePng(width, height, colorType, palette, trns, idat);
}

// ---------- Main ----------
const IDS = ['i001', 'i002', 'i003', 'i004', 'i005', 'i006', 'i007', 'i008'];
for (const id of IDS) {
  try {
    const file = readFileSync('/input/' + id + '/image.png');
    const img = decodePng(file);
    const out = encodePng(img.width, img.height, img.rgba);
    mkdirSync('/output/' + id, { recursive: true });
    writeFileSync('/output/' + id + '/image.png', out);
  } catch (err) {
    // Leave this instance unanswered rather than failing the whole set.
  }
}
