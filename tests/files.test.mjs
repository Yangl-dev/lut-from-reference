// What goes in and what comes out: video frames, unusual pictures, file names.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import numberedClip from './numbered-clip.mjs';
import { explain, makeLut } from '../skills/lut-from-reference/scripts/lib/core.mjs';
import { readCube } from '../skills/lut-from-reference/scripts/lib/cube.mjs';
import { frameWithFfmpeg, frameWithMac, openPicture } from '../skills/lut-from-reference/scripts/lib/media.mjs';
import { crc32, readPng, writePng } from '../skills/lut-from-reference/scripts/lib/png.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lut-test-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const save = (name, bytes) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return file;
};

// A picture with many colors, sized as asked.
const color = (x, y) => [40 + ((x * 7) % 200), 30 + ((y * 5) % 190), 20 + (((x + y) * 3) % 210)];
const picture = (w, h) => writePng(w, h, Uint8Array.from({ length: w * h * 3 }, (_, i) => color(Math.floor(i / 3) % w, Math.floor(i / 3 / w))[i % 3]));

const largestGap = (a, b) => (a.length === b.length ? a.reduce((most, v, i) => Math.max(most, Math.abs(v - b[i])), 0) : Infinity);

const chunk = (type, body) => {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, 'latin1');
  body.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
};
const signature = picture(1, 1).subarray(0, 8);
const rawPng = (width, height, type, rows) => {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8;
  head[9] = type;
  return Buffer.concat([signature, chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
};

// Every frame of this clip shows its own number, so a test can see which one it got.
const clip = save('numbered.mp4', numberedClip);
const pixel = ({ width, height, data }, u, v, across = width) => [...data.subarray((Math.floor(v * height) * width + Math.floor(u * across)) * 3).subarray(0, 3)];
const numberOn = (png, across) => parseInt(Array.from({ length: 12 }, (_, i) => (pixel(png, (i + 0.5) / 12, 0.25, across)[0] > 127 ? 1 : 0)).join(''), 2);

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const readers = {
  'the Mac itself': process.platform === 'darwin' && ((time, out) => frameWithMac(clip, time, out)),
  FFmpeg: spawnSync(ffmpeg, ['-version']).status === 0 && ((time, out) => frameWithFfmpeg(ffmpeg, clip, time, out)),
};
for (const [name, grab] of Object.entries(readers)) {
  test(`${name} reads the frame that is on the screen at the time asked for`, { skip: !grab && 'not on this computer' }, () => {
    const out = path.join(dir, 'frame.png');
    const moments = [[0, 0, 0], [2, 50, 2], [7.97, 199, 7.96], [11.9, 250, 10], [12, 251, 12], [15.96, 350, 15.96], [99, 350, 15.96], [-1, 160, 6.4]];
    for (const [wish, number, time] of moments) {
      const got = grab(wish, out);
      const png = readPng(fs.readFileSync(out));
      assert.equal(numberOn(png), number, `at ${wish} seconds`);
      assert.ok(Math.abs(got.time - time) < 0.01, `at ${wish} seconds it said ${got.time}`);
      const drawn = [[128, 128, 128], [204, 60, 50], [60, 150, 70], [50, 80, 190], [205, 150, 125], [235, 235, 235]];
      drawn.forEach((rgb, i) => pixel(png, (i + 0.5) / 6, 0.75).forEach((v, c) => assert.ok(Math.abs(v - rgb[c]) <= 4, `color ${i}: ${v} for ${rgb[c]}`)));
    }
  });
}

test('FFmpeg reads the right frame when a file counts time in whole frames', { skip: !readers.FFmpeg && 'not on this computer' }, () => {
  const out = path.join(dir, 'frame.png');
  const remake = (name, ...how) => {
    const file = path.join(dir, name);
    const { status, stderr } = spawnSync(ffmpeg, ['-loglevel', 'error', '-y', '-i', clip, ...how, file]);
    assert.equal(status, 0, String(stderr));
    return file;
  };
  const check = (file, moments) => {
    for (const [wish, number, time] of moments) {
      const got = frameWithFfmpeg(ffmpeg, file, wish, out);
      assert.deepEqual([numberOn(readPng(fs.readFileSync(out))), Number(got.time.toFixed(2))], [number, time], `${path.basename(file)} at ${wish} seconds`);
    }
  };
  const moments = [[2, 50, 2], [7, 175, 7], [7.97, 199, 7.96], [12, 251, 12]];
  check(remake('steps.mov', '-c', 'copy', '-video_track_timescale', '25'), moments);
  check(remake('steps.avi', '-c:v', 'mjpeg', '-r', '25'), moments);
  // Only every tenth frame, so the next one is 0.4 seconds away.
  check(remake('slow.avi', '-c:v', 'mjpeg', '-vf', 'framestep=10', '-r', '2.5'), [[3, 70, 2.8], [7, 170, 6.8]]);
  // This moment is exactly the start of a frame.
  check(clip, [[8.035, 201, 8.04]]);
});

test('the result says which moment of the video was used', { skip: !Object.values(readers).some(Boolean) && 'nothing here reads video' }, () => {
  const at = (time) => {
    const r = makeLut({ contrast: 0.2, footage: clip, time, output_dir: dir });
    const png = readPng(fs.readFileSync(r.preview_file));
    return [numberOn(png, (png.width - 12) / 2), r.frame_time_seconds, r.notes.join()];
  };
  assert.deepEqual(at(12), [251, 12, '']);
  assert.deepEqual(at(undefined), [160, 6.4, '']);
  assert.deepEqual(at(11.5), [250, 10, 'The frame used for 11.5 seconds is the one from 10 seconds.']);
  assert.deepEqual(at(60), [350, 15.96, 'The clip ends at 16 seconds, so its last frame was used.']);
});

test('a video that cannot be opened is reported at once', () => {
  const began = Date.now();
  assert.throws(() => makeLut({ contrast: 0.2, footage: save('broken.mov', 'not a video') }), /No frame could be read from the video broken\.mov/);
  assert.ok(Date.now() - began < 15000);
});

test('a video that may not be read is reported as that', { skip: (process.platform === 'win32' || process.getuid() === 0) && 'every file can be read here' }, () => {
  const locked = save('locked.mov', numberedClip);
  fs.chmodSync(locked, 0);
  assert.throws(() => makeLut({ contrast: 0.2, footage: locked }), (e) => /^No permission to use .*locked\.mov/.test(explain(e)));
});

// A color profile as an editor or a phone writes it: three primaries and a gamma.
const profile = (primaries, gamma) => {
  const b = Buffer.alloc(324);
  b.write('RGB XYZ ', 16, 'latin1');
  b.writeUInt32BE(6, 128);
  ['rXYZ', 'gXYZ', 'bXYZ', 'rTRC', 'gTRC', 'bTRC'].forEach((name, i) => {
    const at = 204 + i * 20;
    b.write(name, 132 + i * 12, 'latin1');
    b.writeUInt32BE(at, 136 + i * 12);
    b.write(i < 3 ? 'XYZ ' : 'curv', at, 'latin1');
    if (i < 3) return primaries[i].forEach((v, k) => b.writeInt32BE(Math.round(v * 65536), at + 8 + k * 4));
    b.writeUInt32BE(1, at + 8);
    b.writeUInt16BE(Math.round(gamma * 256), at + 12);
  });
  return chunk('iCCP', Buffer.concat([Buffer.from('x\0\0'), deflateSync(b)]));
};

test('a Rec.709 tag leaves the numbers alone, a wide-gamut tag is converted', () => {
  const plain = picture(60, 40);
  const data = (tag) => openPicture(save('tagged.png', Buffer.concat([plain.subarray(0, 33), tag, plain.subarray(33)])), 'footage').data;
  const stored = openPicture(save('plain.png', plain), 'footage').data;
  const rec709 = [[0.436, 0.2225, 0.0139], [0.3851, 0.7169, 0.0971], [0.1431, 0.0606, 0.7139]];
  const p3 = [[0.5151, 0.2412, -0.0011], [0.292, 0.6922, 0.0419], [0.1571, 0.0666, 0.7841]];
  assert.equal(largestGap(data(profile(rec709, 1.961)), stored), 0);
  assert.equal(largestGap(data(profile(rec709, 2.4)), stored), 0);
  assert.ok(largestGap(data(profile(p3, 2.2)), stored) > 0.05);
});

test('transparent parts of a picture do not count', () => {
  const [w, h] = [80, 60];
  const rows = Buffer.alloc((w * 2 * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w * 2; x++) {
      const o = y * (w * 8 + 1) + 1 + x * 4;
      // The left half is the picture. Then a faint black shadow, then nothing.
      if (x < w) rows.set([...color(x, y), 255], o);
      else rows[o + 3] = x < w * 1.5 ? 90 : 0;
    }
  }
  const lut = (reference) => readCube(makeLut({ reference, output_dir: dir }).lut_file).values;
  assert.equal(largestGap(lut(save('window.png', rawPng(w * 2, h, 6, rows))), lut(save('inside.png', picture(w, h)))), 0);
  assert.throws(() => lut(save('nothing.png', rawPng(2, 1, 6, Buffer.alloc(9)))), /completely transparent/);
});

test('a small file that claims to be a giant picture is refused at once', () => {
  const giant = /too large to open: giant\.(png|jpg) has 65535 x 65535 pixels/;
  assert.throws(() => makeLut({ reference: save('giant.png', rawPng(65535, 65535, 2, Buffer.alloc(9))) }), giant);
  const jpeg = Buffer.from('ffd8ffc0001108ffffffff03011100021100031100ffd9', 'hex');
  assert.throws(() => makeLut({ reference: save('giant.jpg', jpeg) }), giant);
  // Eight by eight pixels that unpack to 50 million bytes.
  assert.throws(() => readPng(rawPng(8, 8, 2, Buffer.alloc(50e6))), { code: 'ERR_BUFFER_TOO_LARGE' });
});

test('a name can be a number', () => {
  const named = (name) => path.basename(makeLut({ fade: 0.3, name, output_dir: dir }).lut_file);
  assert.equal(named(2026), '2026.cube');
  assert.equal(named(0), '0.cube');
  assert.throws(() => named({ a: 1 }), /name has to be a word/);
});

test('runs at the same time never get in each other\'s way', async () => {
  const cli = fileURLToPath(new URL('../skills/lut-from-reference/scripts/lut.mjs', import.meta.url));
  const args = [cli, 'make', '--fade', '0.3', '--name', 'busy', '--footage', save('small.png', picture(60, 40)), '--output-dir', dir];
  const results = await Promise.all(Array.from({ length: 12 }, () => new Promise((done) => execFile(process.execPath, args, (_, out) => done(JSON.parse(out))))));
  assert.deepEqual(results.map((r) => r.error).filter(Boolean), []);
  const files = results.flatMap((r) => [r.lut_file, r.preview_file]);
  assert.equal(new Set(files).size, 24);
  assert.ok(files.every((f) => fs.existsSync(f)));
});

test('a panorama next to a vertical frame does not make a giant preview', () => {
  const r = makeLut({ reference: save('panorama.png', picture(3000, 150)), footage: save('vertical.png', picture(90, 160)), output_dir: dir });
  const { width, height } = readPng(fs.readFileSync(r.preview_file));
  assert.deepEqual([width, height], [1920 + 12 + 90 + 12 + 90, 160]);
});
