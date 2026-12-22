// Works out a look from a reference picture: how its tones are spread, which way
// its shadows, midtones and highlights lean, and how colorful it is. The look is
// a handful of smooth curves, never a pixel-by-pixel copy, so it holds up on
// other shots and does not band.
import { clamp, displayToOklab, displayToLab, deltaE2000 } from './color.mjs';
import { TONE_STEPS, identityLook, compileLook } from './grade.mjs';

const GRID = 256;

// Transparent parts do not count, nor does the see-through shadow around a
// screenshot of a window.
export const isSolid = (img, i) => !img.alpha || img.alpha[i] >= 0.9;

// A small, evenly spread, slightly averaged set of pixels.
export function samplePixels(img) {
  const k = Math.min(1, GRID / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * k));
  const h = Math.max(1, Math.round(img.height * k));
  const out = new Float32Array(w * h * 3);
  let o = 0;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor((y * img.height) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * img.height) / h));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor((x * img.width) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * img.width) / w));
      const sum = [0, 0, 0];
      let n = 0;
      for (let v = y0; v < y1; v++) {
        for (let u = x0; u < x1; u++) {
          const i = v * img.width + u;
          if (!isSolid(img, i)) continue;
          for (let c = 0; c < 3; c++) sum[c] += img.data[i * 3 + c];
          n++;
        }
      }
      if (!n) continue;
      for (let c = 0; c < 3; c++) out[o++] = sum[c] / n;
    }
  }
  return out.subarray(0, o);
}

export function toOklabList(rgb) {
  const out = new Float32Array(rgb.length);
  for (let i = 0; i < rgb.length; i += 3) out.set(displayToOklab(rgb[i], rgb[i + 1], rgb[i + 2]), i);
  return out;
}

const QS = [0.01, 0.05, 0.15, 0.3, 0.5, 0.7, 0.85, 0.95, 0.99];

export function lightnessQuantiles(lab, qs = QS) {
  const L = new Float32Array(lab.length / 3);
  for (let i = 0; i < L.length; i++) L[i] = lab[i * 3];
  L.sort();
  return qs.map((q) => L[Math.min(L.length - 1, Math.floor(q * L.length))]);
}

// A gentle curve that carries the frame's tones most of the way to the reference.
function matchTone(src, ref) {
  const s = lightnessQuantiles(src);
  const r = lightnessQuantiles(ref);
  const mid = QS.indexOf(0.5);
  const lift = clamp(0.62 * (r[mid] - s[mid]), -0.17, 0.15);
  const target = s.map((v, i) => {
    const edge = Math.abs(QS[i] - 0.5) * 2;
    const own = v + lift * (1 - 0.35 * edge);
    const copy = r[i] + (s[mid] + lift - r[mid]) * (1 - edge * edge);
    return own + 0.72 * (copy - own);
  });
  // Walk outward from the middle and keep every slope within a safe range.
  const LO = 0.5;
  const HI = 1.75;
  const t = target.slice();
  for (let i = mid + 1; i < s.length; i++) {
    const d = Math.max(1e-4, s[i] - s[i - 1]);
    t[i] = t[i - 1] + d * clamp((target[i] - t[i - 1]) / d, LO, HI);
  }
  for (let i = mid - 1; i >= 0; i--) {
    const d = Math.max(1e-4, s[i + 1] - s[i]);
    t[i] = t[i + 1] - d * clamp((t[i + 1] - target[i]) / d, LO, HI);
  }
  const xs = [];
  const ys = [];
  const add = (x, y) => {
    if (!xs.length || x > xs[xs.length - 1] + 0.004) {
      xs.push(x);
      ys.push(y);
    }
  };
  const last = s.length - 1;
  const black = clamp(t[0] - s[0] * clamp(t[0] / Math.max(s[0], 0.02), 0.6, 1), 0, 0.24);
  const white = clamp(t[last] + (1 - s[last]) * clamp((1 - t[last]) / Math.max(1 - s[last], 0.02), 0.6, 1), 0.72, 1);
  add(0, black);
  s.forEach((x, i) => {
    if (x > 0.004 && x < 0.996) add(x, clamp(t[i], black, white));
  });
  if (xs[xs.length - 1] > 0.99) {
    xs.pop();
    ys.pop();
  }
  xs.push(1);
  ys.push(white);

  const raw = new Float64Array(TONE_STEPS + 1);
  let j = 0;
  for (let i = 0; i <= TONE_STEPS; i++) {
    const x = i / TONE_STEPS;
    while (j < xs.length - 2 && x > xs[j + 1]) j++;
    raw[i] = ys[j] + ((ys[j + 1] - ys[j]) * (x - xs[j])) / (xs[j + 1] - xs[j]);
  }
  // Blurring a rising curve keeps it rising and takes the corners out.
  const sigma = 0.055 * TONE_STEPS;
  const reach = Math.ceil(sigma * 3);
  const tone = new Float64Array(TONE_STEPS + 1);
  const at = (i) => {
    if (i < 0) return 2 * raw[0] - raw[-i];
    if (i > TONE_STEPS) return 2 * raw[TONE_STEPS] - raw[2 * TONE_STEPS - i];
    return raw[i];
  };
  for (let i = 0; i <= TONE_STEPS; i++) {
    let sum = 0;
    let weight = 0;
    for (let d = -reach; d <= reach; d++) {
      const w = Math.exp(-(d * d) / (2 * sigma * sigma));
      sum += w * at(i + d);
      weight += w;
    }
    tone[i] = clamp(sum / weight, 0, 1);
  }
  return tone;
}

const BINS = 12;

// Average cast per lightness band. Near-gray pixels count most: a green forest
// should not read as "everything is tinted green".
function castByBand(lab) {
  const n = new Float64Array(BINS);
  const w = new Float64Array(BINS);
  const a = new Float64Array(BINS);
  const b = new Float64Array(BINS);
  for (let i = 0; i < lab.length; i += 3) {
    const k = clamp(Math.floor(lab[i] * BINS), 0, BINS - 1);
    const C2 = lab[i + 1] ** 2 + lab[i + 2] ** 2;
    const t = 1 / (1 + C2 / (0.055 * 0.055));
    n[k]++;
    w[k] += t;
    a[k] += t * lab[i + 1];
    b[k] += t * lab[i + 2];
  }
  const total = lab.length / 3;
  return Array.from({ length: BINS }, (_, k) => ({ share: n[k] / total, a: w[k] ? a[k] / w[k] : 0, b: w[k] ? b[k] / w[k] : 0 }));
}

// Weighted least squares for c0 + c1 x + c2 x^2 with a pull toward "flat".
function fitCurve(points) {
  const A = [
    [1e-4, 0, 0],
    [0, 0.012, 0],
    [0, 0, 0.012],
  ];
  const y = [0, 0, 0];
  for (const { x, v, w } of points) {
    const f = [1, x, x * x];
    for (let i = 0; i < 3; i++) {
      y[i] += w * f[i] * v;
      for (let j = 0; j < 3; j++) A[i][j] += w * f[i] * f[j];
    }
  }
  for (let i = 0; i < 3; i++) {
    for (let r = i + 1; r < 3; r++) {
      const k = A[r][i] / A[i][i];
      for (let c = i; c < 3; c++) A[r][c] -= k * A[i][c];
      y[r] -= k * y[i];
    }
  }
  const out = [0, 0, 0];
  for (let i = 2; i >= 0; i--) {
    let v = y[i];
    for (let c = i + 1; c < 3; c++) v -= A[i][c] * out[c];
    out[i] = v / A[i][i];
  }
  return out;
}

// Spread of color around the cast, as a 2x2 matrix [aa, ab, bb].
function colorSpread(lab, bands) {
  let aa = 0;
  let ab = 0;
  let bb = 0;
  let n = 0;
  for (let i = 0; i < lab.length; i += 3) {
    if (lab[i] < 0.06 || lab[i] > 0.985) continue;
    const band = bands[clamp(Math.floor(lab[i] * BINS), 0, BINS - 1)];
    let u = lab[i + 1] - band.a;
    let v = lab[i + 2] - band.b;
    const C = Math.hypot(u, v);
    if (C > 0.2) {
      u *= 0.2 / C;
      v *= 0.2 / C;
    }
    aa += u * u;
    ab += u * v;
    bb += v * v;
    n++;
  }
  n = Math.max(1, n);
  const floor = 0.008 ** 2;
  return [aa / n + floor, ab / n, bb / n + floor];
}

const root = ([a, b, d]) => {
  const s = Math.sqrt(Math.max(1e-12, a * d - b * b));
  const t = Math.sqrt(a + d + 2 * s);
  return [(a + s) / t, b / t, (d + s) / t];
};
const invert = ([a, b, d]) => {
  const k = 1 / (a * d - b * b);
  return [d * k, -b * k, a * k];
};
// S * M * S for symmetric matrices.
const sandwich = ([a, b, d], [p, q, r]) => {
  const m11 = a * p + b * q;
  const m12 = a * q + b * r;
  const m21 = b * p + d * q;
  const m22 = b * q + d * r;
  return [m11 * a + m12 * b, m11 * b + m12 * d, m21 * b + m22 * d];
};

// Keeps both stretch factors of a palette change within limits.
function limitPalette([a, b, d]) {
  const LO = 0.5;
  const HI = 1.45;
  const mid = (a + d) / 2;
  const half = Math.hypot((a - d) / 2, b);
  if (half < 1e-9) return [clamp(mid, LO, HI), 0, clamp(mid, LO, HI)];
  const hi = clamp(mid + half, LO, HI);
  const lo = clamp(mid - half, LO, HI);
  const k = (hi - lo) / 2 / half;
  const c = (hi + lo) / 2;
  return [c + ((a - d) / 2) * k, b * k, c - ((a - d) / 2) * k];
}

// Closed-form optimal map between two Gaussian color clouds (Monge-Kantorovich),
// mixed with plain saturation scaling.
function matchPalette(src, ref) {
  const s = root(src);
  const map = limitPalette(sandwich(invert(s), root(sandwich(s, ref))));
  const plain = Math.sqrt((ref[0] + ref[2]) / (src[0] + src[2]));
  const scale = Math.pow(clamp(plain, 0.3, 2.4), 0.8);
  return limitPalette([0.6 * scale + 0.4 * map[0], 0.4 * map[1], 0.6 * scale + 0.4 * map[2]]);
}

const applyLook = (look, rgb) => {
  const grade = compileLook(look);
  const out = new Float32Array(rgb.length);
  for (let i = 0; i < rgb.length; i += 3) out.set(displayToOklab(...grade(rgb[i], rgb[i + 1], rgb[i + 2])), i);
  return out;
};

export function deriveLook(srcRgb, refRgb) {
  const src = toOklabList(srcRgb);
  const ref = toOklabList(refRgb);
  const look = identityLook();
  look.tone = matchTone(src, ref);
  const refBands = castByBand(ref);
  const refSpread = colorSpread(ref, refBands);
  // Each round measures what is still missing and adds most of it.
  for (let round = 0; round < 4; round++) {
    const now = applyLook(look, srcRgb);
    const bands = castByBand(now);
    if (round < 2) {
      const step = matchPalette(colorSpread(now, bands), refSpread);
      if (round === 0) look.palette = step;
      else {
        const more = Math.sqrt((step[0] + step[2]) / 2);
        look.palette = limitPalette(look.palette.map((v) => v * more));
      }
    }
    const points = bands.map((band, k) => ({
      x: (k + 0.5) / BINS - 0.5,
      w: Math.sqrt(band.share * refBands[k].share),
      a: refBands[k].a - band.a,
      b: refBands[k].b - band.b,
    }));
    const gain = round === 0 ? 0.9 : 0.6;
    for (const c of ['a', 'b']) {
      const fix = fitCurve(points.map((p) => ({ x: p.x, w: p.w, v: p[c] })));
      look.shift[c] = look.shift[c].map((v, i) => v + gain * fix[i]);
    }
  }
  return look;
}

// Average CIEDE2000 between two pictures after sorting both by lightness and
// comparing them in ten equal slices, darkest with darkest and so on.
export function lookDistance(rgb1, rgb2) {
  const slices = (rgb) => {
    const n = rgb.length / 3;
    const lab = Array.from({ length: n }, (_, i) => displayToLab(rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]));
    lab.sort((p, q) => p[0] - q[0]);
    return Array.from({ length: 10 }, (_, k) => {
      const from = Math.floor((k * n) / 10);
      const to = Math.max(from + 1, Math.floor(((k + 1) * n) / 10));
      const sum = [0, 0, 0];
      for (let i = from; i < to; i++) for (let c = 0; c < 3; c++) sum[c] += lab[i][c];
      return sum.map((v) => v / (to - from));
    });
  };
  const a = slices(rgb1);
  const b = slices(rgb2);
  return a.reduce((s, v, i) => s + deltaE2000(v, b[i]), 0) / a.length;
}
