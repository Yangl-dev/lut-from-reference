// The grade itself: a smooth function from display RGB to display RGB.
//
// 1. Three curves, one per channel. Together they set the tones and lean the
//    shadows, midtones and highlights toward a color, the way a colorist would
//    with RGB curves. Curves cannot leave the 0..1 range, so nothing breaks.
// 2. A change of colorfulness around that new neutral line, done in Oklab.
// 3. A soft limit for colors that would leave the range in step 2.
import { clamp, smoothstep, displayToOklab, oklabToLinear, toDisplay, toLinear, maxChroma } from './color.mjs';

export const TONE_STEPS = 256;

// Oklab hue angles.
export const COLORS = { red: 25, orange: 60, yellow: 95, green: 145, teal: 195, blue: 250, purple: 300, pink: 350 };

export const ADJUSTMENTS = {
  brightness: { min: -1, max: 1, about: 'midtones darker (-) or brighter (+); black and white stay put' },
  contrast: { min: -1, max: 1, about: 'flatter (-) or punchier (+)' },
  fade: { min: 0, max: 1, about: 'lifts black to a soft gray, like faded film' },
  shadows: { min: -1, max: 1, about: 'dark areas deeper (-) or more open (+)' },
  highlights: { min: -1, max: 1, about: 'bright areas softer (-) or brighter (+)' },
  temperature: { min: -1, max: 1, about: 'cooler (-) or warmer (+)' },
  tint: { min: -1, max: 1, about: 'greener (-) or more magenta (+)' },
  saturation: { min: -1, max: 1, about: '-1 is black and white, + is more colorful' },
  shadow_amount: { min: 0, max: 1, about: 'how strongly shadow_color tints the dark areas' },
  highlight_amount: { min: 0, max: 1, about: 'how strongly highlight_color tints the bright areas' },
};

const polar = (deg, r) => [r * Math.cos((deg * Math.PI) / 180), r * Math.sin((deg * Math.PI) / 180)];

export const identityLook = () => ({
  tone: Float64Array.from({ length: TONE_STEPS + 1 }, (_, i) => i / TONE_STEPS),
  shift: { a: [0, 0, 0], b: [0, 0, 0] },
  palette: [1, 0, 1],
  adjust: {},
});

const tableAt = (table, v) => {
  const x = clamp(v, 0, 1) * TONE_STEPS;
  const i = Math.min(TONE_STEPS - 1, Math.floor(x));
  return table[i] + (table[i + 1] - table[i]) * (x - i);
};

function adjustTone(L, adj) {
  const { brightness = 0, contrast = 0, fade = 0, shadows = 0, highlights = 0 } = adj;
  let x = clamp(L, 0, 1);
  if (brightness) {
    const b = 0.5 + 0.17 * brightness;
    x /= (1 / b - 2) * (1 - x) + 1;
  }
  if (contrast > 0) {
    // S-curve through black, middle gray and white.
    const p = 0.55;
    const s = x < p ? p * Math.pow(x / p, 1.9) : 1 - (1 - p) * Math.pow((1 - x) / (1 - p), 1.9);
    x += contrast * (s - x);
  } else if (contrast < 0) x = 0.55 + (x - 0.55) * (1 + 0.5 * contrast);
  if (shadows) x += shadows * (shadows > 0 ? 1.4 : 0.85) * x * Math.pow(1 - x, 3);
  if (highlights > 0) x += highlights * 0.85 * x * x * x * (1 - x);
  else if (highlights < 0) x += highlights * 0.2 * Math.pow(x, 4);
  // Black becomes a gray of up to 17 percent on screen.
  if (fade) x += Math.cbrt(toLinear(0.17 * fade)) * Math.pow(1 - x, 3);
  return clamp(x, 0, 1);
}

// How much a color looks like skin, 0..1, changing slowly in every direction.
// Skin of every shade sits around this hue; what differs is how light it is.
function skinWeight(L, a, b) {
  const C = Math.hypot(a, b);
  if (C < 1e-5) return 0;
  let d = Math.abs((Math.atan2(b, a) * 180) / Math.PI - 47);
  if (d > 180) d = 360 - d;
  d = Math.max(0, d - 14);
  return Math.exp(-(d * d) / 648) * smoothstep(0.012, 0.06, C) * smoothstep(0.12, 0.36, L) * (1 - 0.6 * smoothstep(0.15, 0.27, C));
}

const poly = (c, x) => c[0] + c[1] * x + c[2] * x * x;

// The color a neutral gray takes on at output lightness L, as Oklab a and b.
function castAt(look, L) {
  const adj = look.adjust;
  const x = L - 0.5;
  let a = poly(look.shift.a, x);
  let b = poly(look.shift.b, x);
  // Rounded limit, so a wild reference cannot flood the picture with one color.
  const soft = 1 / Math.sqrt(1 + (a * a + b * b) / (0.078 * 0.078));
  const own = soft * (adj.saturation < 0 ? 1 + adj.saturation : 1);
  a *= own;
  b *= own;
  const add = ([u, v]) => {
    a += u;
    b += v;
  };
  if (adj.temperature) add(polar(68, 0.05 * adj.temperature));
  if (adj.tint) add(polar(330, 0.04 * adj.tint));
  if (adj.shadow_amount) add(polar(COLORS[adj.shadow_color], 0.07 * adj.shadow_amount * (1 - smoothstep(0.3, 0.72, L))));
  if (adj.highlight_amount) add(polar(COLORS[adj.highlight_color], 0.07 * adj.highlight_amount * smoothstep(0.45, 0.85, L)));
  // Pure black and pure white stay clean. White that the look turned into a soft
  // off-white keeps a little of the color, or it would read as dirty gray.
  const top = look.tone[TONE_STEPS];
  const w = smoothstep(0, 0.22, L) * (1 - 0.85 * smoothstep(0.86, 1, L)) * (1 - 0.4 * smoothstep(0.86 * top, top, L));
  a *= w;
  b *= w;
  const C = Math.hypot(a, b);
  if (C < 1e-7) return [0, 0];
  const room = 0.8 * maxChroma(clamp(L, 0, 1), a / C, b / C);
  const k = 1 / Math.pow(1 + Math.pow(C / Math.max(room, 1e-6), 4), 0.25);
  return [a * k, b * k];
}

const grayAt = (L, a, b) => oklabToLinear(L, a, b).map((v) => clamp(toDisplay(clamp(v, 0, 1)), 0, 1));

const rising = (table) => {
  for (let i = 1; i < table.length; i++) table[i] = Math.max(table[i], table[i - 1]);
  return table;
};

// How much of the color lean and of the color change is held back on skin. More
// would keep skin even closer, but it exaggerates faint color differences on
// walls, sand and wood.
const SKIN_GUARD = 0.8;

// How strong a color is compared with the neutral color n of the same
// lightness: 0 on the neutral line, 1 when a channel has dropped to zero.
function strengthOf(p, n) {
  let sum = 0;
  for (let c = 0; c < 3; c++) {
    const q = Math.max(0, n[c] - p[c]) / (n[c] + 0.02);
    sum += q * q * q * q;
  }
  return Math.pow(sum, 0.25);
}

// Eases a channel into 0 and 1 instead of cutting it off. Values between where
// the channel was and the gray of the same lightness keep their place, so
// taking color away stays exact.
function ease(x, was, gray) {
  const top = Math.max(0.88, was, gray);
  const low = Math.min(0.12, was, gray);
  if (x > top) return top >= 1 ? 1 : top + (1 - top) * (1 - Math.exp(-(x - top) / (1 - top)));
  if (x < low) return low <= 0 ? 0 : low * Math.exp((x - low) / low);
  return x;
}

// Turns a look into a function (r, g, b) -> [r, g, b].
export function compileLook(look) {
  const adj = look.adjust;
  const curves = [0, 1, 2].map(() => new Float64Array(TONE_STEPS + 1));
  const plain = new Float64Array(TONE_STEPS + 1);
  for (let i = 0; i <= TONE_STEPS; i++) {
    const L = Math.cbrt(toLinear(i / TONE_STEPS));
    const L1 = adjustTone(tableAt(look.tone, L), adj);
    plain[i] = clamp(toDisplay(L1 * L1 * L1), 0, 1);
    grayAt(L1, ...castAt(look, L1)).forEach((v, c) => {
      curves[c][i] = v;
    });
  }
  curves.forEach(rising);
  rising(plain);

  const sat = adj.saturation || 0;
  const [pa, pab, pb] = look.palette;
  const mean = (pa + pb) / 2;

  return (r, g, b) => {
    const [L0, a0, b0] = displayToOklab(r, g, b);
    const keep = SKIN_GUARD * skinWeight(L0, a0, b0);
    const mix = (c, v) => {
      const cast = tableAt(curves[c], v);
      return cast + (tableAt(plain, v) - cast) * keep;
    };
    const base = [mix(0, r), mix(1, g), mix(2, b)];
    const [L, a, bb] = displayToOklab(base[0], base[1], base[2]);
    // The neutral color to work around: skin keeps only part of the lean.
    const [ca, cb] = castAt(look, L).map((x) => x * (1 - keep));
    const gray = grayAt(L, ca, cb);
    const now = strengthOf(base, gray);
    const u = a - ca;
    const v = bb - cb;
    // Colors that are already strong gain little, so nothing slams into the
    // edge.
    const open = 1 - smoothstep(0.1, 0.95, now);
    const grow = (m) => (m > 1 ? 1 + (m - 1) * open : m);
    const k = sat < 0 ? 1 + sat : 1 + 0.9 * sat;
    // For skin the palette change becomes a plain one, and only half as strong.
    const even = 1 + (mean - 1) * 0.5;
    const P = grow(k * (pa + (even - pa) * keep));
    const R = grow(k * (pb + (even - pb) * keep));
    const Q = k * pab * (1 - keep) * open;
    if (P === 1 && R === 1 && Q === 0) return base;
    const goal = oklabToLinear(L, ca + P * u + Q * v, cb + Q * u + R * v);
    return goal.map((x, c) => clamp(ease(x < 0 ? 12.92 * x : toDisplay(x), base[c], gray[c]), 0, 1));
  };
}

// Largest change between neighboring LUT points, in 8-bit steps, and how rough
// the surroundings of every point are. An untouched 33-point LUT has 8 all over;
// big numbers are what shows up as banding.
function roughness(values, size) {
  const around = new Float64Array(size ** 3);
  const jump = [1, size, size * size];
  let max = 0;
  let p = 0;
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++, p++) {
        const at = [r, g, b];
        for (let axis = 0; axis < 3; axis++) {
          if (at[axis] === size - 1) continue;
          const q = p + jump[axis];
          let d = 0;
          for (let c = 0; c < 3; c++) d = Math.max(d, Math.abs(values[q * 3 + c] - values[p * 3 + c]) * 255);
          if (d > around[p]) around[p] = d;
          if (d > around[q]) around[q] = d;
          if (d > max) max = d;
        }
      }
    }
  }
  return { max, around };
}
export const largestStep = (values, size) => roughness(values, size).max;

// Evens out the places where neighboring points differ by more than the limit,
// by averaging what the look changes there with what it changes next door. Calm
// areas keep their values. Corners never move, so black and white stay put.
export function relax(values, size, limit) {
  const jump = [1, size, size * size];
  for (let pass = 0; pass < 120; pass++) {
    const { max, around } = roughness(values, size);
    if (max <= limit) break;
    const next = values.slice();
    let p = 0;
    for (let b = 0; b < size; b++) {
      for (let g = 0; g < size; g++) {
        for (let r = 0; r < size; r++, p++) {
          const w = smoothstep(0.6 * limit, limit, around[p]);
          if (w === 0) continue;
          const at = [r, g, b];
          for (let c = 0; c < 3; c++) {
            const o = p * 3 + c;
            let sum = 0;
            let n = 0;
            for (let axis = 0; axis < 3; axis++) {
              if (at[axis] === 0 || at[axis] === size - 1) continue;
              // A straight ramp averages to itself, so this only removes bends.
              sum += values[o - jump[axis] * 3] + values[o + jump[axis] * 3];
              n += 2;
            }
            if (n) next[o] += 0.8 * w * (sum / n - values[o]);
          }
        }
      }
    }
    values.set(next);
  }
  // Averaging can dent the gray line by a hair. Keep it rising.
  const gray = (1 + size + size * size) * 3;
  for (let o = gray; o < values.length; o += gray) {
    for (let c = 0; c < 3; c++) values[o + c] = Math.max(values[o + c], values[o + c - gray]);
  }
  return values;
}

// The looks run one after the other, each as strong as asked.
export function buildValues(looks, size) {
  const steps = looks.filter(({ strength }) => strength > 0).map(({ look, strength }) => [compileLook(look), strength]);
  const values = new Float64Array(size ** 3 * 3);
  let o = 0;
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++, o += 3) {
        let color = [r / (size - 1), g / (size - 1), b / (size - 1)];
        for (const [grade, strength] of steps) {
          const to = grade(...color);
          color = color.map((v, c) => v + (to[c] - v) * strength);
        }
        values.set(color, o);
      }
    }
  }
  return values;
}
