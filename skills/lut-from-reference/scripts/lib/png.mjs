// PNG reader and writer built on Node's own zlib.
import { inflateSync, deflateSync } from 'node:zlib';
import { readOrientation } from './exif.mjs';
import { MAX_PIXELS, TooLarge, checkSize } from './errors.mjs';

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
export const isPng = (buf) => buf.length > 8 && SIGNATURE.every((b, i) => buf[i] === b);

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Undoes the row filters in place. Each row is one filter byte, then its pixels.
function unfilter(raw, offset, rowBytes, rows, bpp) {
  let prev = new Uint8Array(rowBytes);
  for (let y = 0; y < rows; y++) {
    const start = offset + y * (rowBytes + 1) + 1;
    const type = raw[start - 1];
    const row = raw.subarray(start, start + rowBytes);
    if (type > 4) throw new Error('This PNG file is damaged (unknown row filter).');
    for (let x = 0; type && x < rowBytes; x++) {
      const a = x >= bpp ? row[x - bpp] : 0;
      const b = prev[x];
      if (type === 1) row[x] += a;
      else if (type === 2) row[x] += b;
      else if (type === 3) row[x] += (a + b) >> 1;
      else row[x] += paeth(a, b, x >= bpp ? prev[x - bpp] : 0);
    }
    prev = row;
  }
}

// How the pixels are laid out in the file: first column, first row, column step,
// row step. An interlaced picture is stored in seven passes, coarse to fine.
const WHOLE = [[0, 0, 1, 1]];
const INTERLACED = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

// Returns { width, height, data (RGB, 8 bit), alpha (8 bit, null when nothing is
// transparent), icc, orientation, hdr }.
export function readPng(buf) {
  let pos = 8;
  let head;
  let palette;
  let clear = null;
  let icc = null;
  let hdr = false;
  let orientation = 1;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      head = {
        width: body.readUInt32BE(0),
        height: body.readUInt32BE(4),
        depth: body[8],
        color: body[9],
        interlace: body[12],
      };
      checkSize(head.width, head.height);
    } else if (type === 'PLTE') palette = body;
    else if (type === 'tRNS') clear = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'iCCP') {
      const zero = body.indexOf(0);
      try {
        icc = inflateSync(body.subarray(zero + 2), { maxOutputLength: 16e6 });
      } catch {
        icc = null;
      }
    } else if (type === 'eXIf') orientation = readOrientation(body);
    else if (type === 'cICP') hdr = body[1] === 16 || body[1] === 18;
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (!head || !idat.length) throw new Error('This PNG file is damaged.');
  const { width, height, depth, color, interlace } = head;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
  if (!channels) throw new Error('This PNG file uses an unknown color type.');
  const bitsPerPixel = channels * depth;
  const passes = (interlace ? INTERLACED : WHOLE)
    .map(([x0, y0, dx, dy]) => ({ x0, y0, dx, dy, w: Math.ceil((width - x0) / dx), h: Math.ceil((height - y0) / dy) }))
    .filter(({ w, h }) => w > 0 && h > 0)
    .map((pass) => ({ ...pass, rowBytes: Math.ceil((pass.w * bitsPerPixel) / 8) }));
  const size = passes.reduce((sum, { rowBytes, h }) => sum + (rowBytes + 1) * h, 0);
  // A 16-bit file takes twice the memory, so it reaches the limit earlier.
  if (size > 4 * MAX_PIXELS) throw new TooLarge(width, height);
  // Room for this picture and no more: a small file can unpack to gigabytes.
  const room = size + 65536;
  const raw = inflateSync(Buffer.concat(idat), { chunkSize: room, maxOutputLength: room });
  if (raw.length < size) throw new Error('This PNG file is damaged.');
  const data = new Uint8Array(width * height * 3);
  const alpha = color === 4 || color === 6 || clear ? new Uint8Array(width * height).fill(255) : null;
  // Without an alpha channel, a file can still name one color that is transparent.
  const key = clear && color !== 3 ? Array.from({ length: color === 0 ? 1 : 3 }, (_, i) => (depth === 16 ? clear[i * 2] : clear[i * 2 + 1])) : null;
  const scale = depth < 8 ? 255 / ((1 << depth) - 1) : 1;

  let offset = 0;
  for (const { x0, y0, dx, dy, w, h, rowBytes } of passes) {
    unfilter(raw, offset, rowBytes, h, Math.max(1, bitsPerPixel >> 3));
    for (let y = 0; y < h; y++) {
      const row = offset + y * (rowBytes + 1) + 1;
      for (let x = 0; x < w; x++) {
        const o = ((y0 + y * dy) * width + (x0 + x * dx)) * 3;
        const sample = (c) => {
          if (depth === 8) return raw[row + x * channels + c];
          if (depth === 16) return raw[row + (x * channels + c) * 2];
          const bit = x * depth;
          return (raw[row + (bit >> 3)] >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
        };
        if (color === 3) {
          const i = sample(0) * 3;
          data[o] = palette[i];
          data[o + 1] = palette[i + 1];
          data[o + 2] = palette[i + 2];
          if (clear) alpha[o / 3] = clear[i / 3] ?? 255;
        } else if (color === 0 || color === 4) {
          data[o] = data[o + 1] = data[o + 2] = sample(0) * scale;
        } else {
          data[o] = sample(0);
          data[o + 1] = sample(1);
          data[o + 2] = sample(2);
        }
        if (color === 4 || color === 6) alpha[o / 3] = sample(channels - 1);
        else if (key && key.every((v, c) => v === sample(c))) alpha[o / 3] = 0;
      }
    }
    offset += (rowBytes + 1) * h;
  }
  return { width, height, data, alpha: alpha?.some((a) => a < 255) ? alpha : null, icc, orientation, hdr };
}

// data: RGB, 8 bit.
export function writePng(width, height, data) {
  const rowBytes = width * 3;
  const raw = Buffer.alloc((rowBytes + 1) * height);
  const trial = [0, 1, 2, 3, 4].map(() => new Uint8Array(rowBytes));
  const zero = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    const row = data.subarray(y * rowBytes, (y + 1) * rowBytes);
    const prev = y ? data.subarray((y - 1) * rowBytes, y * rowBytes) : zero;
    let best = 0;
    let bestSum = Infinity;
    for (let f = 0; f < 5; f++) {
      const t = trial[f];
      let sum = 0;
      for (let x = 0; x < rowBytes; x++) {
        const a = x >= 3 ? row[x - 3] : 0;
        const b = prev[x];
        const c = x >= 3 ? prev[x - 3] : 0;
        const guess = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : paeth(a, b, c);
        const v = (row[x] - guess) & 255;
        t[x] = v;
        sum += v < 128 ? v : 256 - v;
      }
      if (sum < bestSum) {
        bestSum = sum;
        best = f;
      }
    }
    const o = y * (rowBytes + 1);
    raw[o] = best;
    raw.set(trial[best], o + 1);
  }
  const chunk = (type, body) => {
    const out = Buffer.alloc(12 + body.length);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, 'latin1');
    body.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8;
  head[9] = 2;
  return Buffer.concat([
    Buffer.from(SIGNATURE),
    chunk('IHDR', head),
    chunk('sRGB', Buffer.from([0])),
    chunk('IDAT', deflateSync(raw, { level: 5 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
