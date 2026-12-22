// Reads matrix-type RGB color profiles (sRGB, Display P3, Adobe RGB and the
// like) so that a phone photo in Display P3 is measured with its real colors.
import { toDisplay, clamp } from './color.mjs';

// Linear sRGB from the D50 connection space used inside color profiles.
const FROM_D50 = [
  [3.1338561, -1.6168667, -0.4906146],
  [-0.9787684, 1.9161415, 0.033454],
  [0.0719453, -0.2289914, 1.4052427],
];

const s15 = (b, o) => b.readInt32BE(o) / 65536;

function readCurve(b, o) {
  const type = b.toString('latin1', o, o + 4);
  if (type === 'curv') {
    const n = b.readUInt32BE(o + 8);
    if (n === 0) return (v) => v;
    if (n === 1) {
      const g = b.readUInt16BE(o + 12) / 256;
      return (v) => Math.pow(v, g);
    }
    const table = Array.from({ length: n }, (_, i) => b.readUInt16BE(o + 12 + i * 2) / 65535);
    return (v) => {
      const x = clamp(v, 0, 1) * (n - 1);
      const i = Math.min(n - 2, Math.floor(x));
      return table[i] + (table[i + 1] - table[i]) * (x - i);
    };
  }
  if (type === 'para') {
    const kind = b.readUInt16BE(o + 8);
    const count = [1, 3, 4, 5, 7][kind];
    if (!count) return null;
    const [g, a = 1, bb = 0, c = 0, d = 0, e = 0, f = 0] = Array.from({ length: count }, (_, i) => s15(b, o + 12 + i * 4));
    if (kind === 0) return (v) => Math.pow(v, g);
    if (kind === 1) return (v) => (v >= -bb / a ? Math.pow(a * v + bb, g) : 0);
    if (kind === 2) return (v) => (v >= -bb / a ? Math.pow(a * v + bb, g) + c : c);
    return (v) => (v >= d ? Math.pow(a * v + bb, g) + e : c * v + f);
  }
  return null;
}

// Returns a function display RGB -> sRGB display RGB, or null when the stored
// numbers can be used as they are, or the profile is a kind this reader does not
// handle.
export function profileToSrgb(icc) {
  try {
    if (!icc || icc.length < 132 || icc.toString('latin1', 16, 20) !== 'RGB ' || icc.toString('latin1', 20, 24) !== 'XYZ ') return null;
    const tags = {};
    const n = icc.readUInt32BE(128);
    for (let i = 0; i < n; i++) {
      const o = 132 + i * 12;
      tags[icc.toString('latin1', o, o + 4)] = icc.readUInt32BE(o + 4);
    }
    const xyz = (name) => [0, 1, 2].map((i) => s15(icc, tags[name] + 8 + i * 4));
    const cols = [xyz('rXYZ'), xyz('gXYZ'), xyz('bXYZ')];
    const curves = ['rTRC', 'gTRC', 'bTRC'].map((t) => readCurve(icc, tags[t]));
    if (curves.some((c) => !c)) return null;
    const m = FROM_D50.map((row) => cols.map((c) => row[0] * c[0] + row[1] * c[1] + row[2] * c[2]));
    // A still exported from an editor is often tagged Rec.709: the same primaries
    // as sRGB, another tone curve. Editors give a LUT the numbers as stored, in
    // the video as in the still, so that curve must not change them.
    const samePrimaries = m.every((row, i) => row.every((v, j) => Math.abs(v - (i === j ? 1 : 0)) < 0.02));
    const gamma = curves.map((curve) => Math.log(curve(0.5)) / Math.log(0.5));
    if (samePrimaries && gamma.every((g) => g > 1.9 && g < 2.7)) return null;
    const convert = (r, g, b) => {
      const R = curves[0](r);
      const G = curves[1](g);
      const B = curves[2](b);
      return m.map((row) => toDisplay(clamp(row[0] * R + row[1] * G + row[2] * B, 0, 1)));
    };
    const probes = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [0.5, 0.5, 0.5], [0.8, 0.4, 0.2]];
    const drift = Math.max(...probes.map((p) => Math.max(...convert(...p).map((v, i) => Math.abs(v - p[i])))));
    return drift < 0.012 ? null : convert;
  } catch {
    return null;
  }
}
