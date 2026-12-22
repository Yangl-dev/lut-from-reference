// The two things this tool does: make a LUT, and preview a LUT on a frame.
// Results hold file paths and numbers only. Picture content never goes back to
// the assistant, because the assistant would send it to its provider.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UserError } from './errors.mjs';
import { openPicture, resolvePath } from './media.mjs';
import { clamp, displayToOklab, oklabToLinear, toDisplay } from './color.mjs';
import { ADJUSTMENTS, COLORS, buildValues, identityLook, largestStep, relax } from './grade.mjs';
import { deriveLook, isSolid, lightnessQuantiles, lookDistance, samplePixels, toOklabList } from './match.mjs';
import { applyCube, readCube, writeCube } from './cube.mjs';
import { writePng } from './png.mjs';

export { UserError };

// Turns any error into one sentence a person can act on.
export function explain(e) {
  if (e instanceof UserError) return e.message;
  if (e.code === 'EACCES' || e.code === 'EPERM') {
    const mac = ' On a Mac, allow the app in System Settings > Privacy & Security > Files and Folders, or move the file to another folder.';
    return `No permission to use ${e.path || 'that file'}.${process.platform === 'darwin' ? mac : ''}`;
  }
  if (e.code === 'ENOSPC') return 'The disk is full.';
  if (e.code === 'EEXIST') return `There is already a file at ${e.path}. Choose another name or folder.`;
  return `Something went wrong: ${e.message}`;
}

export const VERSION = '0.1.0';
export const LUT_SIZE = 33;

const PANEL_WIDTH = 960;
const GAP = 12;
const GRAY = 119;
const round = (v, d = 2) => Number(v.toFixed(d));

function readStrength(value) {
  if (value === undefined || value === null || value === '') return 1;
  const s = Number(value);
  if (!Number.isFinite(s) || s < 0 || s > 1) {
    throw new UserError('strength goes from 0 to 1: 0.5 is half of the look, 1 is all of it. For a stronger look, keep 1 and add contrast or saturation.');
  }
  return s;
}

function readTime(value) {
  if (value === undefined || value === null || value === '') return -1;
  const t = Number(value);
  if (!Number.isFinite(t) || t < 0) throw new UserError('time has to be a number of seconds, 0 or more.');
  return t;
}

function readName(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' && typeof value !== 'number') throw new UserError('name has to be a word or a short text.');
  return cleanName(value);
}

const MAKE_OPTIONS = ['reference', 'footage', 'time', 'strength', 'name', 'output_dir'];
const PREVIEW_OPTIONS = ['lut', 'footage', 'time', 'output_dir'];

// Everything that is not a general option is an adjustment.
function readAdjust(input, notes) {
  const adjust = {};
  for (const [key, value] of Object.entries(input)) {
    if (MAKE_OPTIONS.includes(key) || value === undefined || value === null || value === '') continue;
    if (key === 'shadow_color' || key === 'highlight_color') {
      const color = String(value).toLowerCase();
      if (!Object.hasOwn(COLORS, color)) throw new UserError(`${key} has to be one of: ${Object.keys(COLORS).join(', ')}.`);
      adjust[key] = color;
      continue;
    }
    const range = Object.hasOwn(ADJUSTMENTS, key) ? ADJUSTMENTS[key] : null;
    if (!range) {
      throw new UserError(`Unknown option "${key}". Use: ${[...MAKE_OPTIONS, ...Object.keys(ADJUSTMENTS), 'shadow_color', 'highlight_color'].join(', ')}.`);
    }
    const v = Number(value);
    if (!Number.isFinite(v)) throw new UserError(`${key} has to be a number from ${range.min} to ${range.max}.`);
    adjust[key] = clamp(v, range.min, range.max);
    if (adjust[key] !== v) notes.push(`${key} was limited to ${adjust[key]}.`);
  }
  for (const zone of ['shadow', 'highlight']) {
    if (adjust[`${zone}_color`] && adjust[`${zone}_amount`] === undefined) adjust[`${zone}_amount`] = 0.5;
    if (adjust[`${zone}_amount`] && !adjust[`${zone}_color`]) throw new UserError(`${zone}_amount needs ${zone}_color as well.`);
  }
  return adjust;
}

// Stand-in for "an ordinary, evenly lit, neutral shot" when no frame is given.
function ordinaryFrame() {
  const n = 4096;
  const out = new Float32Array(n * 3);
  let seed = 7;
  const next = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const bell = () => (next() + next() + next() + next() - 2) * Math.sqrt(3);
  for (let i = 0; i < n; i++) {
    const L = clamp(0.58 + 0.2 * bell(), 0.06, 0.985);
    const warm = 0.036 * bell();
    const lin = oklabToLinear(L, 0.35 * warm + 0.014 * bell(), warm + 0.006);
    for (let c = 0; c < 3; c++) out[i * 3 + c] = toDisplay(clamp(lin[c], 0, 1));
  }
  return out;
}

const cleanName = (s) =>
  String(s)
    .normalize('NFKC')
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+|[. ]+$/g, '')
    .slice(0, 60);

// Saves next to the user's file. Camera cards and some system folders are
// read-only; then the results go to a folder in the user's home.
function save(wanted, beside, base, notes, write) {
  const home = path.join(os.homedir(), 'lut-from-reference');
  const dirs = wanted ? [resolvePath(wanted, 'output folder', { mustExist: false, base })] : [path.dirname(beside), home];
  for (const dir of dirs) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      return write(dir);
    } catch (e) {
      if (!['EACCES', 'EPERM', 'EROFS'].includes(e.code) || dir === dirs[dirs.length - 1]) throw e;
      notes.push(`The folder of your file is read-only, so the results are in ${home}.`);
    }
  }
  return null;
}

// Never overwrites: adds -2, -3 and so on until every name is free. When several
// runs save at the same time, a name belongs to the one that creates its first file.
function saveNew(dir, stem, suffixes, write) {
  for (let i = 1; i < 1000; i++) {
    const names = suffixes.map((s) => path.join(dir, `${stem}${i > 1 ? `-${i}` : ''}${s}`));
    if (names.some((f) => fs.existsSync(f))) continue;
    try {
      write(names[0]);
      return names;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
  throw new UserError(`Too many files named ${stem} in ${dir}.`);
}

function fitPanel(img, height) {
  const h = Math.min(height, img.height);
  const w = Math.max(1, Math.round((img.width * height) / img.height));
  const out = new Uint8Array(w * height * 3);
  // Averages when shrinking, straight lines between pixels when enlarging.
  for (let y = 0; y < height; y++) {
    const v0 = (y * img.height) / height;
    const v1 = ((y + 1) * img.height) / height;
    for (let x = 0; x < w; x++) {
      const u0 = (x * img.width) / w;
      const u1 = ((x + 1) * img.width) / w;
      const o = (y * w + x) * 3;
      if (h < height) {
        const u = clamp((u0 + u1) / 2 - 0.5, 0, img.width - 1);
        const v = clamp((v0 + v1) / 2 - 0.5, 0, img.height - 1);
        const x0 = Math.floor(u);
        const y0 = Math.floor(v);
        const x1 = Math.min(img.width - 1, x0 + 1);
        const y1 = Math.min(img.height - 1, y0 + 1);
        const fx = u - x0;
        const fy = v - y0;
        for (let c = 0; c < 3; c++) {
          const p = (px, py) => img.data[(py * img.width + px) * 3 + c];
          out[o + c] = Math.round(255 * ((p(x0, y0) * (1 - fx) + p(x1, y0) * fx) * (1 - fy) + (p(x0, y1) * (1 - fx) + p(x1, y1) * fx) * fy));
        }
        continue;
      }
      let sum = 0;
      const acc = [0, 0, 0];
      for (let v = Math.floor(v0); v < Math.ceil(v1 - 1e-9); v++) {
        const wy = Math.min(v + 1, v1) - Math.max(v, v0);
        for (let u = Math.floor(u0); u < Math.ceil(u1 - 1e-9); u++) {
          const k = wy * (Math.min(u + 1, u1) - Math.max(u, u0));
          const i = (v * img.width + u) * 3;
          acc[0] += k * img.data[i];
          acc[1] += k * img.data[i + 1];
          acc[2] += k * img.data[i + 2];
          sum += k;
        }
      }
      for (let c = 0; c < 3; c++) out[o + c] = Math.round((255 * acc[c]) / sum);
    }
  }
  return { width: w, height, data: out };
}

// Where a picture is transparent, the gray behind it shows.
function onGray(img) {
  if (!img.alpha) return img;
  return { ...img, data: img.data.map((v, i) => GRAY / 255 + (v - GRAY / 255) * img.alpha[Math.floor(i / 3)]) };
}

// Pictures side by side on neutral gray, no text, nothing retouched. All get the
// height of the frame, unless that makes one far too wide, such as a panorama
// next to a vertical video.
function savePanels(file, pictures) {
  const frame = pictures[pictures.length - 1];
  const height = Math.max(1, Math.round((Math.min(PANEL_WIDTH, frame.width) * frame.height) / frame.width));
  const panels = pictures.map((p) => fitPanel(onGray(p), Math.min(height, Math.max(1, Math.round((2 * PANEL_WIDTH * p.height) / p.width)))));
  const width = panels.reduce((s, p) => s + p.width, 0) + GAP * (panels.length - 1);
  const data = new Uint8Array(width * height * 3).fill(GRAY);
  let x = 0;
  for (const p of panels) {
    const top = Math.floor((height - p.height) / 2);
    for (let y = 0; y < p.height; y++) data.set(p.data.subarray(y * p.width * 3, (y + 1) * p.width * 3), ((y + top) * width + x) * 3);
    x += p.width + GAP;
  }
  fs.writeFileSync(file, writePng(width, height, data), { flag: 'wx' });
}

// Share of pixels that the LUT pushed all the way to black or white.
function newlyClipped(shot, after) {
  let n = 0;
  let all = 0;
  for (let i = 0; i < shot.data.length; i += 3) {
    if (!isSolid(shot, i / 3)) continue;
    all++;
    let hit = false;
    for (let c = 0; c < 3; c++) {
      const was = shot.data[i + c];
      const now = after.data[i + c];
      if ((now <= 0.002 && was > 0.012) || (now >= 0.998 && was < 0.988)) hit = true;
    }
    if (hit) n++;
  }
  return (100 * n) / all;
}

// Above this, a gradient such as a clear sky could show bands.
const SAFE_STEP = 24;

// Builds the LUT, evens out abrupt spots, and as a last resort uses less of it.
function smoothValues(looks, notes) {
  const full = buildValues(looks, LUT_SIZE);
  const plain = buildValues([], LUT_SIZE);
  for (let share = 1; ; share *= 0.85) {
    const values = relax(full.map((v, i) => plain[i] + (v - plain[i]) * share), LUT_SIZE, SAFE_STEP);
    if (largestStep(values, LUT_SIZE) <= SAFE_STEP || share < 0.05) {
      if (share < 1) notes.push(`This look could show banding, so it was eased to ${Math.round(share * 100)} percent of what was asked.`);
      return values;
    }
  }
}

const HOW_TO_READ =
  '0 percent is no change. Minus is darker, softer, less colorful; plus is brighter, punchier, more colorful. ' +
  'black_level and white_level are RGB percent: 0 is pure black, 100 is pure white. ' +
  'A lean is the color that grays pick up: 0.3 is clearly visible, 1 is strong. With a visible lean, do not call the color unchanged.';

// What the finished LUT does to ordinary colors, strength and corrections included.
function describeChange(values) {
  const cube = { size: LUT_SIZE, values, min: [0, 0, 0], max: [1, 1, 1] };
  const through = (L, a = 0, b = 0) => displayToOklab(...applyCube(cube, oklabToLinear(L, a, b).map((v) => toDisplay(clamp(v, 0, 1)))));
  const percent = (ratio) => Math.round((ratio - 1) * 100);
  const level = (v) => Math.round((applyCube(cube, [v, v, v]).reduce((s, x) => s + x, 0) / 3) * 100);
  const lean = (L) => {
    const [, a, b] = through(L);
    const amount = Math.hypot(a, b) / 0.07;
    if (amount < 0.08) return { color: 'neutral', amount: 0 };
    const hue = (Math.atan2(b, a) * 180) / Math.PI;
    const gap = (x) => Math.abs(((x - hue + 540) % 360) - 180);
    return { color: Object.keys(COLORS).sort((p, q) => gap(COLORS[p]) - gap(COLORS[q]))[0], amount: round(amount) };
  };
  let before = 0;
  let after = 0;
  for (const L of [0.45, 0.6, 0.75]) {
    const [, ga, gb] = through(L);
    for (let h = 0; h < 360; h += 30) {
      const [a, b] = [0.07 * Math.cos((h * Math.PI) / 180), 0.07 * Math.sin((h * Math.PI) / 180)];
      const [, a1, b1] = through(L, a, b);
      before += 0.07;
      after += Math.hypot(a1 - ga, b1 - gb);
    }
  }
  return {
    midtone_brightness_percent: percent(through(0.55)[0] / 0.55),
    contrast_percent: percent((through(0.7)[0] - through(0.4)[0]) / 0.3),
    colorfulness_percent: percent(after / before),
    black_level: level(0),
    white_level: level(1),
    shadows_lean: lean(0.28),
    midtones_lean: lean(0.55),
    highlights_lean: lean(0.82),
    how_to_read: HOW_TO_READ,
  };
}

const looksFlat = (rgb) => {
  const lab = toOklabList(rgb);
  const [lo, hi] = lightnessQuantiles(lab, [0.01, 0.99]);
  let chroma = 0;
  for (let i = 0; i < lab.length; i += 3) chroma += Math.hypot(lab[i + 1], lab[i + 2]);
  return lo > 0.26 && hi < 0.86 && chroma / (lab.length / 3) < 0.04;
};

const PRIVACY =
  'Only file paths and numbers are in this result. Do not open, read or attach the picture files yourself: that would send them to the model provider. Give the user the paths and let them look.';

export function makeLut(input, { base = null } = {}) {
  const notes = [];
  const strength = readStrength(input.strength);
  const time = readTime(input.time);
  const name = readName(input.name);
  const adjust = readAdjust(input, notes);
  if (!input.reference && !Object.keys(adjust).length) {
    throw new UserError('Give a reference picture, or at least one adjustment such as temperature or contrast.');
  }
  const refPath = input.reference ? resolvePath(input.reference, 'reference picture', { base }) : null;
  const shotPath = input.footage ? resolvePath(input.footage, 'footage', { base }) : null;
  const ref = refPath ? openPicture(refPath, 'reference picture', { bars: true }) : null;
  const shot = shotPath ? openPicture(shotPath, 'footage', { time, maxSide: 1920 }) : null;
  if (ref) notes.push(...ref.notes);
  if (shot) notes.push(...shot.notes);

  const refRgb = ref ? samplePixels(ref) : null;
  const shotRgb = shot ? samplePixels(shot) : null;
  // Corrections on top of a reference always count in full. Without a reference
  // they are the look, and strength applies to them.
  const looks = [];
  if (refRgb) looks.push({ look: deriveLook(shotRgb || ordinaryFrame(), refRgb), strength });
  if (Object.keys(adjust).length) looks.push({ look: { ...identityLook(), adjust }, strength: refRgb ? 1 : strength });
  if (shotRgb && looksFlat(shotRgb)) {
    notes.push('This frame is low in contrast and color, the way log footage looks. If it is log, convert it to Rec.709 in your editor first and place this LUT after that step.');
  }
  if (refPath && !shot) notes.push('No footage was given, so the LUT assumes an ordinary, neutral shot. Give a frame from the real footage for a closer match and a preview.');

  const values = smoothValues(looks, notes);
  const label = name || (refPath && cleanName(path.basename(refPath, path.extname(refPath)))) || 'custom';
  const stem = `${label}${name ? '' : '-look'}${strength < 1 ? `-${Math.round(strength * 100)}` : ''}`;
  const beside = shotPath || refPath || path.join(os.homedir(), 'lut-from-reference', 'x');
  const [lutFile, previewFile] = save(input.output_dir, beside, base, notes, (dir) =>
    saveNew(dir, stem, ['.cube', '-preview.png'], (file) => writeCube(file, LUT_SIZE, values, label)),
  );

  const result = {
    lut_file: lutFile,
    preview_file: null,
    lut_size: LUT_SIZE,
    strength: round(strength),
    change: describeChange(values),
    numbers: {
      largest_step: round(largestStep(values, LUT_SIZE), 1),
      largest_step_of_an_untouched_lut: 8,
    },
  };
  if (Object.keys(adjust).length) result.adjust = adjust;
  if (shot) {
    // The preview comes from the file on disk, not from the math above, so it
    // shows what the editor will show.
    const cube = readCube(lutFile);
    const after = { ...shot, data: applyCube(cube, shot.data) };
    savePanels(previewFile, ref ? [ref, shot, after] : [shot, after]);
    result.preview_file = previewFile;
    result.preview_order = ref ? ['reference', 'before', 'after'] : ['before', 'after'];
    if (shot.kind === 'video') result.frame_time_seconds = shot.time === null ? null : round(shot.time);
    const afterRgb = samplePixels(after);
    if (refRgb) {
      result.numbers.color_distance_before = round(lookDistance(shotRgb, refRgb), 1);
      result.numbers.color_distance_after = round(lookDistance(afterRgb, refRgb), 1);
      result.numbers.color_distance_unit = 'average CIEDE2000 to the reference, dark parts compared with dark parts and bright with bright; lower is closer';
    }
    result.numbers.newly_clipped_percent = round(newlyClipped(shot, after), 1);
  }
  result.notes = notes;
  result.privacy = PRIVACY;
  return result;
}

export function previewLut(input, { base = null } = {}) {
  const notes = [];
  for (const key of Object.keys(input)) {
    if (!PREVIEW_OPTIONS.includes(key)) throw new UserError(`Unknown option "${key}". Use: ${PREVIEW_OPTIONS.join(', ')}.`);
  }
  const time = readTime(input.time);
  const lutPath = resolvePath(input.lut, 'LUT file', { base });
  const shotPath = resolvePath(input.footage, 'footage', { base });
  const cube = readCube(lutPath);
  const shot = openPicture(shotPath, 'footage', { time, maxSide: 1920 });
  notes.push(...shot.notes);
  const after = { ...shot, data: applyCube(cube, shot.data) };
  const shotName = cleanName(path.basename(shotPath, path.extname(shotPath)));
  const lutName = cleanName(path.basename(lutPath, path.extname(lutPath)));
  const [previewFile] = save(input.output_dir, shotPath, base, notes, (dir) =>
    saveNew(dir, `${shotName}-with-${lutName}`, ['.png'], (file) => savePanels(file, [shot, after])),
  );
  const result = {
    preview_file: previewFile,
    preview_order: ['before', 'after'],
    lut_file: lutPath,
    numbers: { newly_clipped_percent: round(newlyClipped(shot, after), 1) },
  };
  if (shot.kind === 'video') result.frame_time_seconds = shot.time === null ? null : round(shot.time);
  result.notes = notes;
  result.privacy = PRIVACY;
  return result;
}

