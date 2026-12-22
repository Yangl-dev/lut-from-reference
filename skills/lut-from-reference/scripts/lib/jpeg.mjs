// JPEG reader written from ITU-T T.81: baseline, extended and progressive
// Huffman files with 8 bits per sample. Anything rarer throws, and the caller
// falls back to a converter that is already on the computer.
import { readOrientation } from './exif.mjs';
import { checkSize } from './errors.mjs';

export const isJpeg = (buf) => buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;

const ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55,
  62, 63,
]);

// Table lookup for codes up to 9 bits, canonical search for longer ones.
function buildHuffman(counts, symbols) {
  const FAST = 9;
  const fast = new Int32Array(1 << FAST).fill(-1);
  const minCode = new Int32Array(18);
  const maxCode = new Int32Array(18).fill(-1);
  const first = new Int32Array(18);
  let code = 0;
  let k = 0;
  for (let len = 1; len <= 16; len++) {
    first[len] = k;
    minCode[len] = code;
    for (let i = 0; i < counts[len - 1]; i++, k++, code++) {
      if (len <= FAST) {
        const base = code << (FAST - len);
        for (let f = 0; f < 1 << (FAST - len); f++) fast[base + f] = (len << 8) | symbols[k];
      }
    }
    maxCode[len] = counts[len - 1] ? code - 1 : -1;
    code <<= 1;
  }
  return { FAST, fast, minCode, maxCode, first, symbols };
}

class BitReader {
  constructor(buf, pos) {
    this.buf = buf;
    this.pos = pos;
    this.bits = 0;
    this.count = 0;
    this.ended = false;
  }

  fill(n) {
    while (this.count < n) {
      let byte = 0;
      if (!this.ended) {
        if (this.pos >= this.buf.length) this.ended = true;
        else {
          byte = this.buf[this.pos];
          if (byte === 0xff) {
            const next = this.buf[this.pos + 1];
            if (next === 0) this.pos += 2;
            else {
              // A marker: stop here and feed zeros, as the standard allows.
              this.ended = true;
              byte = 0;
            }
          } else this.pos++;
        }
      }
      this.bits = ((this.bits << 8) | byte) & 0xffffffff;
      this.count += 8;
    }
  }

  read(n) {
    if (n === 0) return 0;
    if (this.count < n) this.fill(n);
    this.count -= n;
    return (this.bits >>> this.count) & ((1 << n) - 1);
  }

  receiveExtend(n) {
    if (n === 0) return 0;
    const v = this.read(n);
    return v < 1 << (n - 1) ? v - (1 << n) + 1 : v;
  }

  decode(table) {
    if (this.count < 16) this.fill(16);
    const peek = (this.bits >>> (this.count - table.FAST)) & ((1 << table.FAST) - 1);
    const hit = table.fast[peek];
    if (hit >= 0) {
      this.count -= hit >> 8;
      return hit & 255;
    }
    for (let len = table.FAST + 1; len <= 16; len++) {
      const code = (this.bits >>> (this.count - len)) & ((1 << len) - 1);
      if (table.maxCode[len] >= 0 && code <= table.maxCode[len] && code >= table.minCode[len]) {
        this.count -= len;
        return table.symbols[table.first[len] + code - table.minCode[len]];
      }
    }
    if (this.ended) return 0;
    throw new Error('This JPEG file is damaged (bad Huffman code).');
  }

  // Move past the restart marker, if there is one.
  restart() {
    this.bits = 0;
    this.count = 0;
    this.ended = false;
    while (this.pos + 1 < this.buf.length) {
      if (this.buf[this.pos] === 0xff) {
        const m = this.buf[this.pos + 1];
        if (m >= 0xd0 && m <= 0xd7) {
          this.pos += 2;
          return true;
        }
        if (m !== 0 && m !== 0xff) {
          this.ended = true;
          return false;
        }
      }
      this.pos++;
    }
    this.ended = true;
    return false;
  }
}

function decodeScan(buf, pos, frame, comps, spec, restartInterval) {
  const { ss, se, ah, al } = spec;
  const reader = new BitReader(buf, pos);
  let eobRun = 0;

  const baseline = (c, o) => {
    const { coefs } = c;
    const t = reader.decode(c.dc);
    c.pred += reader.receiveExtend(t);
    coefs[o] = c.pred;
    for (let k = 1; k < 64; k++) {
      const rs = reader.decode(c.ac);
      const s = rs & 15;
      const r = rs >> 4;
      if (s === 0) {
        if (r < 15) break;
        k += 15;
        continue;
      }
      k += r;
      if (k > 63) break;
      coefs[o + ZIGZAG[k]] = reader.receiveExtend(s);
    }
  };
  const dcFirst = (c, o) => {
    const t = reader.decode(c.dc);
    c.pred += reader.receiveExtend(t);
    c.coefs[o] = c.pred * (1 << al);
  };
  const dcRefine = (c, o) => {
    if (reader.read(1)) c.coefs[o] |= 1 << al;
  };
  const acFirst = (c, o) => {
    if (eobRun > 0) {
      eobRun--;
      return;
    }
    for (let k = ss; k <= se; k++) {
      const rs = reader.decode(c.ac);
      const s = rs & 15;
      const r = rs >> 4;
      if (s === 0) {
        if (r < 15) {
          eobRun = (1 << r) - 1 + (r ? reader.read(r) : 0);
          break;
        }
        k += 15;
        continue;
      }
      k += r;
      if (k > 63) break;
      c.coefs[o + ZIGZAG[k]] = reader.receiveExtend(s) * (1 << al);
    }
  };
  const acRefine = (c, o) => {
    const { coefs } = c;
    const plus = 1 << al;
    const minus = -1 << al;
    const correct = (i) => {
      if (reader.read(1) && (coefs[i] & plus) === 0) coefs[i] += coefs[i] >= 0 ? plus : minus;
    };
    let k = ss;
    if (eobRun === 0) {
      for (; k <= se; k++) {
        const rs = reader.decode(c.ac);
        let r = rs >> 4;
        let value = 0;
        if ((rs & 15) === 0) {
          if (r < 15) {
            eobRun = (1 << r) + (r ? reader.read(r) : 0);
            break;
          }
        } else value = reader.read(1) ? plus : minus;
        for (; k <= se; k++) {
          const i = o + ZIGZAG[k];
          if (coefs[i] !== 0) correct(i);
          else {
            if (r === 0) {
              if (value) coefs[i] = value;
              break;
            }
            r--;
          }
        }
      }
    }
    if (eobRun > 0) {
      for (; k <= se; k++) {
        const i = o + ZIGZAG[k];
        if (coefs[i] !== 0) correct(i);
      }
      eobRun--;
    }
  };

  let decodeBlock = baseline;
  if (frame.progressive) decodeBlock = ss === 0 ? (ah === 0 ? dcFirst : dcRefine) : ah === 0 ? acFirst : acRefine;

  const single = comps.length === 1;
  const total = single ? comps[0].blocksW * comps[0].blocksH : frame.mcusX * frame.mcusY;
  let left = restartInterval;
  for (let n = 0; n < total; n++) {
    if (reader.pos >= buf.length && n < total * 0.98) {
      frame.cut = true;
      break;
    }
    if (restartInterval && left === 0) {
      for (const c of comps) c.pred = 0;
      eobRun = 0;
      if (!reader.restart()) break;
      left = restartInterval;
    }
    if (single) {
      const c = comps[0];
      const row = Math.floor(n / c.blocksW);
      decodeBlock(c, (row * c.stride + (n % c.blocksW)) * 64);
    } else {
      const mx = n % frame.mcusX;
      const my = Math.floor(n / frame.mcusX);
      for (const c of comps) {
        for (let v = 0; v < c.v; v++) {
          for (let h = 0; h < c.h; h++) decodeBlock(c, ((my * c.v + v) * c.stride + mx * c.h + h) * 64);
        }
      }
    }
    left--;
  }
  // Skip to the next marker that is not a restart marker.
  let p = reader.pos;
  while (p + 1 < buf.length) {
    if (buf[p] === 0xff && buf[p + 1] !== 0 && buf[p + 1] !== 0xff && !(buf[p + 1] >= 0xd0 && buf[p + 1] <= 0xd7)) break;
    p++;
  }
  return p;
}

const COS = (() => {
  const t = new Float32Array(64);
  for (let x = 0; x < 8; x++) {
    for (let u = 0; u < 8; u++) t[x * 8 + u] = (u === 0 ? Math.SQRT1_2 : 1) * 0.5 * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
  }
  return t;
})();

function renderComponent(c) {
  const width = c.stride * 8;
  const height = c.rows * 8;
  const out = new Uint8ClampedArray(width * height);
  const { coefs, quant } = c;
  const tmp = new Float32Array(64);
  const q = new Float32Array(64);
  for (let i = 0; i < 64; i++) q[ZIGZAG[i]] = quant[i];
  for (let by = 0; by < c.rows; by++) {
    for (let bx = 0; bx < c.stride; bx++) {
      const o = (by * c.stride + bx) * 64;
      const base = by * 8 * width + bx * 8;
      let flat = true;
      for (let i = 1; i < 64; i++) {
        if (coefs[o + i]) {
          flat = false;
          break;
        }
      }
      if (flat) {
        const v = (coefs[o] * q[0]) / 8 + 128;
        for (let y = 0; y < 8; y++) out.fill(v, base + y * width, base + y * width + 8);
        continue;
      }
      // Rows of coefficients, then columns.
      for (let v = 0; v < 8; v++) {
        const r = o + v * 8;
        const s0 = coefs[r] * q[v * 8];
        const s1 = coefs[r + 1] * q[v * 8 + 1];
        const s2 = coefs[r + 2] * q[v * 8 + 2];
        const s3 = coefs[r + 3] * q[v * 8 + 3];
        const s4 = coefs[r + 4] * q[v * 8 + 4];
        const s5 = coefs[r + 5] * q[v * 8 + 5];
        const s6 = coefs[r + 6] * q[v * 8 + 6];
        const s7 = coefs[r + 7] * q[v * 8 + 7];
        for (let x = 0; x < 4; x++) {
          const t = x * 8;
          const even = COS[t] * s0 + COS[t + 2] * s2 + COS[t + 4] * s4 + COS[t + 6] * s6;
          const odd = COS[t + 1] * s1 + COS[t + 3] * s3 + COS[t + 5] * s5 + COS[t + 7] * s7;
          tmp[v * 8 + x] = even + odd;
          tmp[v * 8 + 7 - x] = even - odd;
        }
      }
      for (let x = 0; x < 8; x++) {
        for (let y = 0; y < 4; y++) {
          const t = y * 8;
          const even = COS[t] * tmp[x] + COS[t + 2] * tmp[16 + x] + COS[t + 4] * tmp[32 + x] + COS[t + 6] * tmp[48 + x];
          const odd = COS[t + 1] * tmp[8 + x] + COS[t + 3] * tmp[24 + x] + COS[t + 5] * tmp[40 + x] + COS[t + 7] * tmp[56 + x];
          out[base + y * width + x] = even + odd + 128;
          out[base + (7 - y) * width + x] = even - odd + 128;
        }
      }
    }
  }
  return { out, width, height };
}

// Returns a function that gives one full-width row of a plane, with linear
// interpolation where the file stores color at a lower resolution.
function upsampler(plane, sx, sy, width, height) {
  const { out, width: stride } = plane;
  if (sx === 1 && sy === 1) return (y) => out.subarray(y * stride, y * stride + width);
  const w = Math.ceil(width * sx);
  const h = Math.ceil(height * sy);
  const x0 = new Int32Array(width);
  const x1 = new Int32Array(width);
  const fx = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const u = Math.max(0, (x + 0.5) * sx - 0.5);
    x0[x] = Math.min(w - 1, Math.floor(u));
    x1[x] = Math.min(w - 1, x0[x] + 1);
    fx[x] = u - x0[x];
  }
  const line = new Float32Array(w);
  const row = new Float32Array(width);
  return (y) => {
    const u = Math.max(0, (y + 0.5) * sy - 0.5);
    const y0 = Math.min(h - 1, Math.floor(u));
    const y1 = Math.min(h - 1, y0 + 1);
    const f = u - y0;
    for (let i = 0; i < w; i++) line[i] = out[y0 * stride + i] * (1 - f) + out[y1 * stride + i] * f;
    for (let x = 0; x < width; x++) row[x] = line[x0[x]] * (1 - fx[x]) + line[x1[x]] * fx[x];
    return row;
  };
}

// Returns { width, height, data (RGB, 8 bit), icc, orientation }.
export function readJpeg(buf) {
  const quants = [];
  const dcTables = [];
  const acTables = [];
  const iccParts = [];
  let frame = null;
  let restartInterval = 0;
  let adobe = -1;
  let orientation = 1;
  let pos = 2;

  while (pos + 3 < buf.length) {
    if (buf[pos] !== 0xff) {
      pos++;
      continue;
    }
    const marker = buf[pos + 1];
    if (marker === 0xff) {
      pos++;
      continue;
    }
    if (marker === 0xd9) break;
    if (marker === 0x01 || marker === 0 || (marker >= 0xd0 && marker <= 0xd8)) {
      pos += 2;
      continue;
    }
    const len = buf.readUInt16BE(pos + 2);
    const body = buf.subarray(pos + 4, pos + 2 + len);
    pos += 2 + len;

    if (marker === 0xdb) {
      let p = 0;
      while (p < body.length) {
        const pq = body[p] >> 4;
        const table = new Uint16Array(64);
        const id = body[p++] & 15;
        for (let i = 0; i < 64; i++) {
          table[i] = pq ? body.readUInt16BE(p) : body[p];
          p += pq ? 2 : 1;
        }
        quants[id] = table;
      }
    } else if (marker === 0xc4) {
      let p = 0;
      while (p + 17 <= body.length) {
        const tc = body[p] >> 4;
        const id = body[p] & 15;
        const counts = body.subarray(p + 1, p + 17);
        let n = 0;
        for (const c of counts) n += c;
        const table = buildHuffman(counts, body.subarray(p + 17, p + 17 + n));
        (tc ? acTables : dcTables)[id] = table;
        p += 17 + n;
      }
    } else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (body[0] !== 8) throw new Error('unsupported: JPEG with more than 8 bits per sample');
      const count = body[5];
      if (count < 1 || count > 4) throw new Error('unsupported: JPEG with an unusual number of colors');
      frame = {
        progressive: marker === 0xc2,
        height: body.readUInt16BE(1),
        width: body.readUInt16BE(3),
        comps: [],
      };
      for (let i = 0; i < count; i++) {
        const o = 6 + i * 3;
        frame.comps.push({ id: body[o], h: body[o + 1] >> 4, v: body[o + 1] & 15, tq: body[o + 2], pred: 0 });
      }
      checkSize(frame.width, frame.height);
      if (frame.comps.some((c) => c.h < 1 || c.h > 4 || c.v < 1 || c.v > 4)) throw new Error('This JPEG file is damaged.');
      frame.hMax = Math.max(...frame.comps.map((c) => c.h));
      frame.vMax = Math.max(...frame.comps.map((c) => c.v));
      frame.mcusX = Math.ceil(frame.width / (8 * frame.hMax));
      frame.mcusY = Math.ceil(frame.height / (8 * frame.vMax));
      for (const c of frame.comps) {
        c.blocksW = Math.ceil(Math.ceil((frame.width * c.h) / frame.hMax) / 8);
        c.blocksH = Math.ceil(Math.ceil((frame.height * c.v) / frame.vMax) / 8);
        c.stride = frame.mcusX * c.h;
        c.rows = frame.mcusY * c.v;
        c.coefs = new Int16Array(c.stride * c.rows * 64);
      }
    } else if (marker === 0xc3 || (marker >= 0xc5 && marker <= 0xcf && marker !== 0xc8 && marker !== 0xcc)) {
      throw new Error('unsupported: this kind of JPEG (lossless or arithmetic coded)');
    } else if (marker === 0xdd) {
      restartInterval = body.readUInt16BE(0);
    } else if (marker === 0xe1) {
      if (body.toString('latin1', 0, 4) === 'Exif') orientation = readOrientation(body.subarray(6));
    } else if (marker === 0xe2 && body.toString('latin1', 0, 11) === 'ICC_PROFILE') {
      iccParts[body[12]] = body.subarray(14);
    } else if (marker === 0xee && body.toString('latin1', 0, 5) === 'Adobe') {
      adobe = body[11];
    } else if (marker === 0xda) {
      if (!frame) throw new Error('This JPEG file is damaged.');
      const n = body[0];
      const comps = [];
      for (let i = 0; i < n; i++) {
        const c = frame.comps.find((x) => x.id === body[1 + i * 2]);
        if (!c) throw new Error('This JPEG file is damaged.');
        c.dc = dcTables[body[2 + i * 2] >> 4];
        c.ac = acTables[body[2 + i * 2] & 15];
        c.pred = 0;
        comps.push(c);
      }
      const o = 1 + n * 2;
      const spec = { ss: body[o], se: body[o + 1], ah: body[o + 2] >> 4, al: body[o + 2] & 15 };
      pos = decodeScan(buf, pos, frame, comps, spec, restartInterval);
    }
  }
  if (!frame) throw new Error('This JPEG file is damaged.');

  const { width, height, comps } = frame;
  const planes = comps.map((c) => {
    c.quant = quants[c.tq];
    if (!c.quant) throw new Error('This JPEG file is damaged.');
    const plane = renderComponent(c);
    c.coefs = null;
    return upsampler(plane, c.h / frame.hMax, c.v / frame.vMax, width, height);
  });

  const data = new Uint8ClampedArray(width * height * 3);
  const n = planes.length;
  const ycc = n === 3 ? adobe !== 0 && !(comps[0].id === 82 && comps[1].id === 71 && comps[2].id === 66) : adobe === 2;
  for (let y = 0; y < height; y++) {
    const rows = planes.map((rowAt) => rowAt(y));
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      const v0 = rows[0][x];
      if (n < 3) {
        data[o] = data[o + 1] = data[o + 2] = v0;
        continue;
      }
      const v1 = rows[1][x];
      const v2 = rows[2][x];
      let r = v0;
      let g = v1;
      let b = v2;
      if (ycc) {
        const cb = v1 - 128;
        const cr = v2 - 128;
        r = v0 + 1.402 * cr;
        g = v0 - 0.344136 * cb - 0.714136 * cr;
        b = v0 + 1.772 * cb;
      }
      if (n === 4) {
        // Print colors (CMYK), stored inverted by nearly all software.
        const k = rows[3][x] / 255;
        if (ycc) {
          r = 255 - r;
          g = 255 - g;
          b = 255 - b;
        }
        r *= k;
        g *= k;
        b *= k;
      }
      data[o] = r;
      data[o + 1] = g;
      data[o + 2] = b;
    }
  }
  const parts = iccParts.filter(Boolean);
  return { width, height, data, icc: parts.length ? Buffer.concat(parts) : null, orientation, hdr: false, cmyk: n === 4, cut: Boolean(frame.cut) };
}
