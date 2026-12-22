// node --test
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeLut, previewLut, LUT_SIZE } from '../skills/lut-from-reference/scripts/lib/core.mjs';
import { applyCube, readCube } from '../skills/lut-from-reference/scripts/lib/cube.mjs';
import { deltaE2000, displayToLab, displayToOklab, oklabToLinear, toDisplay } from '../skills/lut-from-reference/scripts/lib/color.mjs';
import { ADJUSTMENTS } from '../skills/lut-from-reference/scripts/lib/grade.mjs';
import { openPicture } from '../skills/lut-from-reference/scripts/lib/media.mjs';
import { readPng, writePng } from '../skills/lut-from-reference/scripts/lib/png.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lut-test-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

// A small painted scene: sky, ground, a skin-colored patch.
function scene(name, tint = [1, 1, 1], gain = 1) {
  const w = 160;
  const h = 90;
  const data = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const t = y / h;
      let c = t < 0.5 ? [0.45 + 0.3 * t, 0.62 + 0.2 * t, 0.85] : [0.42 - 0.3 * (t - 0.5), 0.38 - 0.2 * (t - 0.5), 0.25];
      if (x > 60 && x < 95 && y > 30 && y < 70) c = [0.82, 0.62, 0.52];
      for (let k = 0; k < 3; k++) data[(y * w + x) * 3 + k] = Math.round(255 * Math.min(1, c[k] * tint[k] * gain * (0.85 + (0.3 * x) / w)));
    }
  }
  const file = path.join(dir, name);
  fs.writeFileSync(file, writePng(w, h, data));
  return file;
}
const example = (name) => fileURLToPath(new URL(`../examples/${name}.jpg`, import.meta.url));
const footage = scene('footage.png');
const reference = scene('reference.png', [1.15, 0.95, 0.7], 0.8);
const identity = (i) => [i % LUT_SIZE, Math.floor(i / LUT_SIZE) % LUT_SIZE, Math.floor(i / LUT_SIZE ** 2)].map((v) => v / (LUT_SIZE - 1));

test('CIEDE2000 matches the published test pairs', () => {
  const pairs = [
    [[50, 2.6772, -79.7751], [50, 0, -82.7485], 2.0425],
    [[50, 2.5, 0], [73, 25, -18], 27.1492],
    [[60.2574, -34.0099, 36.2677], [60.4626, -34.1751, 39.4387], 1.2644],
    [[2.0776, 0.0795, -1.135], [0.9033, -0.0636, -0.5514], 0.9082],
  ];
  for (const [a, b, want] of pairs) assert.ok(Math.abs(deltaE2000(a, b) - want) < 0.0001);
});

test('Oklab there and back changes nothing', () => {
  for (const c of [[0, 0, 0], [1, 1, 1], [0.2, 0.7, 0.4], [0.9, 0.1, 0.3]]) {
    oklabToLinear(...displayToOklab(...c)).forEach((v, i) => assert.ok(Math.abs(toDisplay(v) - c[i]) < 1e-5));
  }
});

test('a reference and footage give a complete 33-point .cube and a preview', () => {
  const r = makeLut({ reference, footage, name: 'match', output_dir: dir });
  const cube = readCube(r.lut_file);
  assert.equal(cube.size, 33);
  assert.equal(cube.values.length, 33 ** 3 * 3);
  assert.ok(cube.values.every((v) => v >= 0 && v <= 1));
  const text = fs.readFileSync(r.lut_file, 'utf8');
  assert.match(text, /^TITLE "match"\nLUT_3D_SIZE 33\n\n(\d\.\d{6} \d\.\d{6} \d\.\d{6}\n){35937}$/);
  assert.ok(readPng(fs.readFileSync(r.preview_file)).width > 160 * 3);
  assert.deepEqual(r.preview_order, ['reference', 'before', 'after']);
  assert.ok(r.numbers.color_distance_after < 0.7 * r.numbers.color_distance_before);
});

test('a look at strength 0 changes nothing', () => {
  for (const look of [{ reference, footage }, { temperature: 1, fade: 1 }]) {
    const r = makeLut({ ...look, strength: 0, output_dir: dir });
    const { values } = readCube(r.lut_file);
    for (let i = 0; i < LUT_SIZE ** 3; i++) identity(i).forEach((v, c) => assert.ok(Math.abs(values[i * 3 + c] - v) < 1e-6));
    const { midtone_brightness_percent: tone, contrast_percent: contrast, colorfulness_percent: color, black_level: black } = r.change;
    assert.deepEqual([tone, contrast, color, black].map(Math.abs), [0, 0, 0, 0]);
  }
});

test('strength goes up to 1 and leaves corrections on top of a reference alone', () => {
  for (const strength of [1.5, 50, -0.1, 'half']) assert.throws(() => makeLut({ reference, strength }), /strength goes from 0 to 1/);
  const alone = readCube(makeLut({ temperature: 0.3, output_dir: dir }).lut_file).values;
  const onTop = readCube(makeLut({ reference, footage, strength: 0, temperature: 0.3, output_dir: dir }).lut_file).values;
  assert.deepEqual(onTop, alone);
});

test('every correction is visible at 0.3 and strong at 0.7', () => {
  const { width, height, data } = openPicture(example('footage-street'), 'footage', { maxSide: 160 });
  const zone = { fade: [0, 0.35], shadows: [0.05, 0.45], highlights: [0.7, 2] };
  const signs = { fade: [1], shadow_amount: [], highlight_amount: [] };
  for (const key of Object.keys(ADJUSTMENTS)) {
    const [lo, hi] = zone[key] || [0, 2];
    for (const sign of signs[key] || [1, -1]) {
      const [some, more] = [0.3, 0.7].map((v) => {
        const out = applyCube(readCube(makeLut({ [key]: sign * v, output_dir: dir }).lut_file), data);
        let sum = 0;
        let n = 0;
        for (let i = 0; i < width * height * 3; i += 3) {
          const was = data.slice(i, i + 3);
          const [L] = displayToOklab(...was);
          if (L < lo || L >= hi) continue;
          sum += deltaE2000(displayToLab(...was), displayToLab(...out.slice(i, i + 3)));
          n++;
        }
        return sum / n;
      });
      assert.ok(some > 1.4 && more > 3, `${key} ${sign}: ${some.toFixed(1)}, ${more.toFixed(1)}`);
    }
  }
});

test('the reported change says what the finished LUT does', () => {
  const change = (look) => makeLut({ ...look, output_dir: dir }).change;
  const soft = change({ contrast: -0.5, brightness: -0.5, saturation: -0.5, temperature: -0.6 });
  assert.ok(soft.contrast_percent < -10 && soft.midtone_brightness_percent < -10 && soft.colorfulness_percent < -30);
  assert.equal(soft.midtones_lean.color, 'blue');
  const half = change({ contrast: -0.5, strength: 0.5 });
  assert.ok(Math.abs(half.contrast_percent - change({ contrast: -0.5 }).contrast_percent / 2) < 3);
  const { black_level: black, white_level: white } = change({ fade: 0.4 });
  assert.ok(black > 5 && black < 10 && white === 100);
});

test('no look has abrupt steps that would show as bands', () => {
  const wild = { contrast: 1, saturation: 1, temperature: 1, tint: -1, brightness: 1, shadow_color: 'blue', shadow_amount: 1, highlight_color: 'orange' };
  for (const look of [wild, { saturation: 1 }, { brightness: -1, contrast: 1 }, { reference, footage }]) {
    assert.ok(makeLut({ ...look, output_dir: dir }).numbers.largest_step <= 24);
  }
});

test('grays keep their order, black stays black, white stays white', () => {
  const step = (1 + LUT_SIZE + LUT_SIZE ** 2) * 3;
  const looks = [
    { contrast: 0.6, temperature: 0.4 },
    { brightness: 1, contrast: 1, saturation: 1, temperature: 1 },
    { reference: example('reference-mossy-forest'), footage: example('footage-workshop') },
  ];
  looks.forEach((look, n) => {
    const { values } = readCube(makeLut({ ...look, output_dir: dir }).lut_file);
    for (let o = step; o < values.length; o++) if (o % step < 3) assert.ok(values[o] >= values[o - step]);
    if (n) return;
    assert.deepEqual([...values.slice(0, 3)], [0, 0, 0]);
    assert.ok(Math.min(...values.slice(-3)) > 0.98);
  });
});

test('skin of every shade still looks like skin in a cold blue look', () => {
  const r = makeLut({ reference: example('reference-blue-coast'), footage: example('footage-park-walk'), output_dir: dir });
  const shades = [[241, 203, 180], [208, 163, 140], [178, 126, 94], [141, 96, 70], [104, 68, 50]];
  const out = applyCube(readCube(r.lut_file), Float32Array.from(shades.flat(), (v) => v / 255));
  shades.forEach((_, i) => {
    const [, a, b] = displayToOklab(...out.slice(i * 3, i * 3 + 3));
    const hue = (Math.atan2(b, a) * 180) / Math.PI;
    assert.ok(hue > 25 && hue < 70, `shade ${i} turned to hue ${hue.toFixed(0)}`);
  });
});

test('saturation -1 is black and white', () => {
  const { values } = readCube(makeLut({ saturation: -1, output_dir: dir }).lut_file);
  for (let i = 0; i < values.length; i += 3) assert.ok(Math.max(...values.slice(i, i + 3)) - Math.min(...values.slice(i, i + 3)) < 0.003);
});

test('files are never overwritten', () => {
  const a = makeLut({ fade: 0.3, name: 'same', output_dir: dir }).lut_file;
  const b = makeLut({ fade: 0.6, name: 'same', output_dir: dir }).lut_file;
  assert.notEqual(a, b);
  assert.ok(fs.existsSync(a) && fs.existsSync(b));
});

test('a saved LUT can be previewed on other footage', () => {
  const lut = makeLut({ reference, footage, name: 'again', output_dir: dir }).lut_file;
  const r = previewLut({ lut, footage: reference, output_dir: dir });
  assert.ok(fs.existsSync(r.preview_file));
  assert.throws(() => previewLut({ lut: footage, footage, output_dir: dir }), /is not a \.cube LUT file: footage\.png/);
});

test('interpolation hits the grid points exactly', () => {
  const cube = readCube(makeLut({ contrast: 0.5, output_dir: dir }).lut_file);
  const picks = [0, 5, 1000, 20000, 35936];
  const out = applyCube(cube, Float32Array.from(picks.flatMap(identity)));
  picks.forEach((i, k) => [0, 1, 2].forEach((c) => assert.ok(Math.abs(out[k * 3 + c] - cube.values[i * 3 + c]) < 1e-5)));
});

test('mistakes get a plain explanation', () => {
  assert.throws(() => makeLut({}), /Give a reference picture/);
  assert.throws(() => makeLut({ reference: path.join(dir, 'missing.jpg') }), /was not found/);
  assert.throws(() => makeLut({ reference: 'https://example.com/a.jpg' }), /has to be a file on this computer/);
  assert.throws(() => makeLut({ reference: 'photo.jpg' }), /full path/);
  assert.throws(() => makeLut({ warmth: 1 }), /Unknown option "warmth"/);
  for (const word of ['mauve', 'constructor', '__proto__', 'toString']) {
    assert.throws(() => makeLut({ shadow_color: word }), /shadow_color has to be one of/);
    assert.throws(() => makeLut(JSON.parse(`{"${word}": 1}`)), new RegExp(`Unknown option "${word}"`));
  }
});

test('the command line prints one JSON object, also for mistakes', () => {
  const cli = fileURLToPath(new URL('../skills/lut-from-reference/scripts/lut.mjs', import.meta.url));
  const run = (...args) => {
    const r = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    return [r.status, JSON.parse(r.stdout)];
  };
  // Option names from an error message work as they are printed.
  for (const option of ['--output-dir', '--output_dir']) assert.equal(run('make', '--fade', '0.3', option, dir)[0], 0);
  for (const option of ['warmth', '__proto__']) {
    const [code, { error }] = run('make', `--${option}`, '1');
    assert.equal(code, 1);
    assert.match(error, new RegExp(`Unknown option "${option}"`));
  }
});
