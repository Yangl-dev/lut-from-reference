// Writes, reads and applies .cube files (3D LUTs).
import fs from 'node:fs';
import path from 'node:path';
import { clamp } from './color.mjs';
import { UserError } from './errors.mjs';

// values: size^3 * 3 numbers, red changing fastest, as the format requires.
export function writeCube(file, size, values, title) {
  const safeTitle = title.replace(/[^\x20-\x7e]/g, '').replace(/"/g, "'").trim().slice(0, 60) || 'lut-from-reference';
  // Only the header lines that every .cube reader knows. The input range is 0 to 1 by default.
  const lines = [`TITLE "${safeTitle}"`, `LUT_3D_SIZE ${size}`, ''];
  for (let i = 0; i < values.length; i += 3) {
    lines.push(`${values[i].toFixed(6)} ${values[i + 1].toFixed(6)} ${values[i + 2].toFixed(6)}`);
  }
  fs.writeFileSync(file, `${lines.join('\n')}\n`, { flag: 'wx' });
}

export function readCube(file) {
  if (fs.statSync(file).size > 64 * 1024 * 1024) throw new UserError('This .cube file is too large.');
  const text = fs.readFileSync(file, 'latin1');
  if (!/^[ \t]*LUT_[13]D_SIZE\s/m.test(text)) throw new UserError(`This is not a .cube LUT file: ${path.basename(file)}`);
  let size = 0;
  let min = [0, 0, 0];
  let max = [1, 1, 1];
  const values = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^[-+.\d]/.test(line)) {
      const n = line.split(/\s+/).map(Number);
      if (n.length < 3 || n.some((v) => !Number.isFinite(v))) throw new UserError('This .cube file has a line that is not three numbers.');
      values.push(n[0], n[1], n[2]);
      continue;
    }
    const [key, ...rest] = line.split(/\s+/);
    if (key === 'LUT_3D_SIZE') size = Number(rest[0]);
    else if (key === 'LUT_1D_SIZE') throw new UserError('This is a 1D LUT. Only 3D .cube files can be previewed.');
    else if (key === 'DOMAIN_MIN') min = rest.map(Number);
    else if (key === 'DOMAIN_MAX') max = rest.map(Number);
    else if (key === 'LUT_3D_INPUT_RANGE') {
      min = [Number(rest[0]), Number(rest[0]), Number(rest[0])];
      max = [Number(rest[1]), Number(rest[1]), Number(rest[1])];
    }
  }
  if (!(size >= 2 && size <= 129) || values.length !== size ** 3 * 3) throw new UserError('This is not a complete 3D .cube file.');
  return { size, values: Float32Array.from(values), min, max };
}

// Tetrahedral interpolation, the method most editors use for 3D LUTs.
export function applyCube(cube, data) {
  const { size: n, values: t, min, max } = cube;
  const out = new Float32Array(data.length);
  const top = n - 1;
  const k = [0, 1, 2].map((c) => top / (max[c] - min[c]));
  for (let i = 0; i < data.length; i += 3) {
    const r = clamp((data[i] - min[0]) * k[0], 0, top);
    const g = clamp((data[i + 1] - min[1]) * k[1], 0, top);
    const b = clamp((data[i + 2] - min[2]) * k[2], 0, top);
    const r0 = Math.min(top - 1, Math.floor(r));
    const g0 = Math.min(top - 1, Math.floor(g));
    const b0 = Math.min(top - 1, Math.floor(b));
    const fr = r - r0;
    const fg = g - g0;
    const fb = b - b0;
    const base = (r0 + n * (g0 + n * b0)) * 3;
    const R = 3;
    const G = 3 * n;
    const B = 3 * n * n;
    let p1;
    let p2;
    let w0;
    let w1;
    let w2;
    let w3;
    if (fr >= fg) {
      if (fg >= fb) [p1, p2, w0, w1, w2, w3] = [R, R + G, 1 - fr, fr - fg, fg - fb, fb];
      else if (fr >= fb) [p1, p2, w0, w1, w2, w3] = [R, R + B, 1 - fr, fr - fb, fb - fg, fg];
      else [p1, p2, w0, w1, w2, w3] = [B, R + B, 1 - fb, fb - fr, fr - fg, fg];
    } else if (fb >= fg) [p1, p2, w0, w1, w2, w3] = [B, G + B, 1 - fb, fb - fg, fg - fr, fr];
    else if (fb >= fr) [p1, p2, w0, w1, w2, w3] = [G, G + B, 1 - fg, fg - fb, fb - fr, fr];
    else [p1, p2, w0, w1, w2, w3] = [G, R + G, 1 - fg, fg - fr, fr - fb, fb];
    const p3 = R + G + B;
    for (let c = 0; c < 3; c++) {
      out[i + c] = w0 * t[base + c] + w1 * t[base + p1 + c] + w2 * t[base + p2 + c] + w3 * t[base + p3 + c];
    }
  }
  return out;
}
