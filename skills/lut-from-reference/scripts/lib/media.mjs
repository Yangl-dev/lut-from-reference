// Opens pictures and video frames from the local disk.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isJpeg, readJpeg } from './jpeg.mjs';
import { isPng, readPng } from './png.mjs';
import { profileToSrgb } from './icc.mjs';
import { TooLarge, UserError, checkSize } from './errors.mjs';

const VIDEO = new Set(['.mov', '.mp4', '.m4v', '.mkv', '.avi', '.mxf', '.webm', '.mts', '.m2ts', '.mpg', '.mpeg', '.3gp', '.wmv']);
const MAC = process.platform === 'darwin';
const MAC_FRAME = fileURLToPath(new URL('./mac-frame.js', import.meta.url));

const tidy = (s) => s.normalize('NFKC').replace(/\s+/g, ' ').toLowerCase();

// Accepts what people really paste: quotes, ~, file links, escaped spaces.
export function resolvePath(input, what, { mustExist = true, base = null } = {}) {
  if (typeof input !== 'string' || !input.trim()) throw new UserError(`No path was given for the ${what}.`);
  let p = input.trim().replace(/^(['"])(.*)\1$/s, '$2');
  if (/^file:/i.test(p)) {
    try {
      p = fileURLToPath(p);
    } catch {
      throw new UserError(`The ${what} is not a file on this computer: ${input}`);
    }
  } else if (/^[a-z][a-z0-9+.-]+:\/\//i.test(p)) {
    throw new UserError(`The ${what} has to be a file on this computer. Save it to disk first and give its path.`);
  }
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = path.join(os.homedir(), p.slice(1));
  if (!path.isAbsolute(p)) {
    if (!base) throw new UserError(`Please give the full path of the ${what}, for example ${path.join(os.homedir(), 'Pictures', 'photo.jpg')}`);
    p = path.resolve(base, p);
  }
  if (!mustExist || fs.existsSync(p)) return p;
  try {
    fs.accessSync(p);
  } catch (e) {
    if (e.code === 'EACCES' || e.code === 'EPERM') throw e;
  }
  const unescaped = p.replace(/\\(.)/g, '$1');
  if (path.sep === '/' && fs.existsSync(unescaped)) return unescaped;
  // Screenshot names on a Mac contain a narrow space that is easily lost.
  for (const candidate of [p, unescaped]) {
    try {
      const want = tidy(path.basename(candidate));
      const hits = fs.readdirSync(path.dirname(candidate)).filter((f) => tidy(f) === want);
      if (hits.length === 1) return path.join(path.dirname(candidate), hits[0]);
    } catch {
      // The folder is missing or not readable; the message below covers it.
    }
  }
  throw new UserError(`The ${what} was not found: ${p}`);
}

function which(name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const dirs = (process.env.PATH || '').split(path.delimiter);
  // Desktop apps start without the usual shell PATH, so look in common places too.
  dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin', '/usr/bin', path.join(os.homedir(), 'bin'));
  if (process.platform === 'win32') dirs.push('C:\\ffmpeg\\bin', path.join(process.env.LOCALAPPDATA || 'C:\\', 'Microsoft', 'WinGet', 'Links'));
  for (const d of dirs) {
    if (!d) continue;
    const full = path.join(d, exe);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {
      // Keep looking.
    }
  }
  return null;
}

const findFfmpeg = () => (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH) ? process.env.FFMPEG_PATH : which('ffmpeg'));

function withTempFile(ext, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lut-'));
  try {
    return fn(path.join(dir, `frame${ext}`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 45000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  return { ok: !r.error && r.status === 0, out: r.stdout || '', err: r.stderr || (r.error ? r.error.message : '') };
}

const produced = (file) => fs.existsSync(file) && fs.statSync(file).size > 0;

function convertStill(file) {
  return withTempFile('.png', (tmp) => {
    if (MAC) {
      const about = run('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', file]).out;
      const sides = [...about.matchAll(/pixel(?:Width|Height): (\d+)/g)].map((m) => Number(m[1]));
      if (sides.length === 2) checkSize(...sides);
      const longest = Math.max(0, ...sides);
      const smaller = longest > 3000 ? ['--resampleHeightWidthMax', '3000'] : [];
      run('/usr/bin/sips', ['-s', 'format', 'png', ...smaller, file, '--out', tmp]);
      if (produced(tmp)) return readPng(fs.readFileSync(tmp));
    }
    const ffmpeg = findFfmpeg();
    if (ffmpeg) {
      run(ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'file', '-i', file, '-frames:v', '1', '-pix_fmt', 'rgb24', '-y', tmp]);
      if (produced(tmp)) return readPng(fs.readFileSync(tmp));
    }
    throw new UserError(`This picture format could not be opened: ${path.basename(file)}. Export it as JPEG or PNG and try again.`);
  });
}

// Each of these saves one frame to tmp and returns { time, end, hdr }: the moment
// the frame really is from, and the moment the clip ends. A time below 0 means
// that any typical frame will do.
export function frameWithMac(file, time, tmp) {
  let got;
  try {
    got = JSON.parse(run('/usr/bin/osascript', ['-l', 'JavaScript', MAC_FRAME, file, String(time), tmp]).out);
  } catch {
    // The script is not allowed to run, or it took too long. Quick Look still
    // draws a picture of the clip, but does not say which moment it is from.
    run('/usr/bin/qlmanage', ['-t', '-s', '1920', '-o', path.dirname(tmp), file]);
    const drawn = path.join(path.dirname(tmp), `${path.basename(file)}.png`);
    if (produced(drawn)) fs.renameSync(drawn, tmp);
    got = { time: null };
  }
  return produced(tmp) ? got : null;
}

export function frameWithFfmpeg(ffmpeg, file, time, tmp) {
  const local = ['-hide_banner', '-nostdin', '-protocol_whitelist', 'file'];
  const info = run(ffmpeg, [...local, '-i', file]).err;
  const d = /Duration: (\d+):(\d+):([\d.]+)/.exec(info);
  const end = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0;
  const line = /Stream #[^\n]*Video:[^\n]*/.exec(info)?.[0] || '';
  const hdr = /arib-std-b67|smpte2084/.test(line);
  const size = /, (\d{2,5})x(\d{2,5})/.exec(line);
  const tagged = /\((?:tv|pc)?,? ?(bt709|bt2020nc|smpte170m|bt470bg)/.test(line);
  // Untagged HD footage is Rec.709; without this hint it would be read as SD.
  const matrix = !tagged && size && Number(size[2]) >= 720 ? ':in_color_matrix=bt709' : '';
  // The two extra flags keep white at 255. Without them it comes out as 253.
  const scale = `scale=w='min(1920,iw)':h=-2:flags=bicubic+accurate_rnd+full_chroma_int${matrix}`;
  const save = ['-frames:v', '1', '-pix_fmt', 'rgb24', '-y', tmp];

  // The small extra makes 3.33 find the frame at 3.3333.
  const wanted = time < 0 ? end * 0.4 : time + 0.005;
  const moment = Math.max(0, end ? Math.min(wanted, end - 0.001) : wanted);
  // FFmpeg cuts this number off after the microseconds, so 8.04 would become
  // 8.039999 and miss a frame that starts there. Steps of 1/65536 are exact.
  const at = Math.ceil(moment * 65536) / 65536;
  // Starts at a key frame before the moment and holds every frame until the next
  // one, so this saves what is on the screen at that moment. showinfo prints the
  // time of each frame on the way. settb makes both count in microseconds: many
  // .avi, .mxf and .mov files count in whole frames, and there fps would round the
  // moment up and save the next frame.
  const hold = `settb=AVTB,showinfo,tpad=stop=-1:stop_mode=clone,fps=1:round=up:start_time=${at}`;
  let found = null;
  const began = Date.now();
  // Some formats, such as .mts, have no index and land too late: then go back further.
  for (const lead of [0.5, 5, 30]) {
    const from = Math.max(0, at - lead);
    const log = run(ffmpeg, [...local, '-noaccurate_seek', '-ss', from.toFixed(3), '-copyts', '-start_at_zero', '-i', file, '-vf', `${hold},${scale}`, ...save]).err;
    const times = [...log.matchAll(/ pts:\s*(-?\d+)/g)].map((m) => Number(m[1]) / 1e6);
    const shown = times.filter((t) => t <= at).pop();
    if (produced(tmp)) found = { time: shown ?? times[0] ?? null, end, hdr };
    if (from === 0 || (found && shown !== undefined) || Date.now() - began > 15000) break;
  }
  if (found) return found;
  run(ffmpeg, [...local, '-loglevel', 'error', '-i', file, '-vf', scale, ...save]);
  return produced(tmp) ? { time: 0, end, hdr } : null;
}

function videoFrame(file, time) {
  fs.closeSync(fs.openSync(file, 'r')); // A file that may not be read says so here.
  return withTempFile('.png', (tmp) => {
    const ffmpeg = findFfmpeg();
    const got = (ffmpeg && frameWithFfmpeg(ffmpeg, file, time, tmp)) || (MAC && frameWithMac(file, time, tmp));
    if (got) {
      const png = readPng(fs.readFileSync(tmp));
      const tag = png.icc ? png.icc.toString('latin1').replace(/\0/g, '') : '';
      // The profile is only used to spot HDR. The code values stay as stored:
      // that is what an editor feeds to a LUT.
      return { ...png, icc: null, time: got.time, end: got.end, hdr: got.hdr ?? (png.hdr || /\(9,|2020|2100|HLG|PQ/.test(tag)) };
    }
    throw new UserError(
      `No frame could be read from the video ${path.basename(file)}. Export one still frame from your editor as PNG or JPEG and use that instead` +
        (ffmpeg ? '.' : MAC ? ', or install ffmpeg.' : ', or install ffmpeg so that video files can be read directly.'),
    );
  });
}

// The frame that was used is not always from the second that was asked for.
function aboutTheMoment({ time, end }, wish) {
  if (wish < 0 || (time !== null && Math.abs(time - wish) <= 0.1)) return null;
  const s = (v) => Number(v.toFixed(2));
  if (time === null) return `The frame may not be the one from ${s(wish)} seconds, because the exact moment could not be read from this clip.`;
  if (end && wish > end) return `The clip ends at ${s(end)} seconds, so its last frame was used.`;
  return `The frame used for ${s(wish)} seconds is the one from ${s(time)} seconds.`;
}

// Transparent pixels have no say in the color of the smaller picture.
function shrink(img, maxSide) {
  const k = Math.min(1, maxSide / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * k));
  const h = Math.max(1, Math.round(img.height * k));
  const out = new Float32Array(w * h * 3);
  const alpha = img.alpha && new Float32Array(w * h);
  const sx = img.width / w;
  const sy = img.height / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let r = 0;
      let g = 0;
      let b = 0;
      let seen = 0;
      for (let v = y0; v < y1; v++) {
        let i = (v * img.width + x0) * 3;
        for (let u = x0; u < x1; u++, i += 3) {
          const a = alpha ? img.alpha[i / 3] / 255 : 1;
          r += a * img.data[i];
          g += a * img.data[i + 1];
          b += a * img.data[i + 2];
          seen += a;
        }
      }
      if (alpha) alpha[y * w + x] = seen / ((y1 - y0) * (x1 - x0));
      if (!seen) continue;
      const n = seen * 255;
      const o = (y * w + x) * 3;
      out[o] = r / n;
      out[o + 1] = g / n;
      out[o + 2] = b / n;
    }
  }
  return { width: w, height: h, data: out, alpha };
}

function upright(img, orientation) {
  if (orientation <= 1) return img;
  const { width: w, height: h, data } = img;
  const swap = orientation >= 5;
  const W = swap ? h : w;
  const H = swap ? w : h;
  const out = new Float32Array(data.length);
  const alpha = img.alpha && new Float32Array(w * h);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let u;
      let v;
      if (orientation === 2) [u, v] = [w - 1 - x, y];
      else if (orientation === 3) [u, v] = [w - 1 - x, h - 1 - y];
      else if (orientation === 4) [u, v] = [x, h - 1 - y];
      else if (orientation === 5) [u, v] = [y, x];
      else if (orientation === 6) [u, v] = [y, h - 1 - x];
      else if (orientation === 7) [u, v] = [w - 1 - y, h - 1 - x];
      else [u, v] = [w - 1 - y, x];
      const s = (v * w + u) * 3;
      const o = (y * W + x) * 3;
      out[o] = data[s];
      out[o + 1] = data[s + 1];
      out[o + 2] = data[s + 2];
      if (alpha) alpha[o / 3] = img.alpha[s / 3];
    }
  }
  return { width: W, height: H, data: out, alpha };
}

// Film stills often carry black bars; they would be mistaken for deep shadows.
function cropBars(img) {
  const { width: w, height: h, data } = img;
  const dark = (x, y) => {
    const o = (y * w + x) * 3;
    return Math.max(data[o], data[o + 1], data[o + 2]) < 0.055;
  };
  const rowDark = (y) => {
    let n = 0;
    for (let x = 0; x < w; x++) if (dark(x, y)) n++;
    return n >= w * 0.995;
  };
  const colDark = (x, top, bottom) => {
    let n = 0;
    for (let y = top; y < bottom; y++) if (dark(x, y)) n++;
    return n >= (bottom - top) * 0.995;
  };
  let top = 0;
  let bottom = h;
  let left = 0;
  let right = w;
  while (top < h * 0.35 && rowDark(top)) top++;
  while (bottom > h * 0.65 && rowDark(bottom - 1)) bottom--;
  while (left < w * 0.35 && colDark(left, top, bottom)) left++;
  while (right > w * 0.65 && colDark(right - 1, top, bottom)) right--;
  // Bars come in matching pairs. A single dark edge is part of the picture.
  const pair = (a, b, size) => a > size * 0.02 && b > size * 0.02 && a + b < size * 0.65 && Math.abs(a - b) <= size * 0.03;
  if (!pair(top, h - bottom, h)) [top, bottom] = [0, h];
  if (!pair(left, w - right, w)) [left, right] = [0, w];
  if (top === 0 && bottom === h && left === 0 && right === w) return img;
  top = top ? top + 2 : 0;
  bottom = bottom < h ? bottom - 2 : h;
  left = left ? left + 2 : 0;
  right = right < w ? right - 2 : w;
  const W = right - left;
  const H = bottom - top;
  const out = new Float32Array(W * H * 3);
  for (let y = 0; y < H; y++) out.set(data.subarray(((y + top) * w + left) * 3, ((y + top) * w + right) * 3), y * W * 3);
  return { width: W, height: H, data: out, cropped: true };
}

function openStill(file, what) {
  const buf = fs.readFileSync(file);
  try {
    if (isPng(buf)) return readPng(buf);
    if (isJpeg(buf)) {
      const jpeg = readJpeg(buf);
      if (jpeg.cut) throw new UserError(`The ${what} is incomplete, as if a copy or download stopped early: ${path.basename(file)}`);
      if (!jpeg.cmyk) return jpeg;
    }
  } catch (e) {
    if (e instanceof UserError || e instanceof TooLarge) throw e;
  }
  return convertStill(file);
}

// Returns { width, height, data (RGB 0..1), alpha (0..1, only if something is
// transparent), kind, time, notes }.
export function openPicture(file, what, { time = -1, maxSide = 1600, bars = false } = {}) {
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new UserError(`The ${what} is a folder, not a file: ${file}`);
  const ext = path.extname(file).toLowerCase();
  const notes = [];
  let raw;
  let kind = 'still';
  if (VIDEO.has(ext)) {
    kind = 'video';
    raw = videoFrame(file, time);
  } else {
    if (stat.size > 400 * 1024 * 1024) throw new UserError(`The ${what} is too large to open as a picture: ${path.basename(file)}`);
    try {
      raw = openStill(file, what);
    } catch (e) {
      if (!(e instanceof TooLarge)) throw e;
      throw new UserError(`The ${what} is too large to open: ${path.basename(file)} has ${e.message}. Save a smaller copy, for example 4000 pixels wide, and use that.`);
    }
  }
  if (raw.hdr) {
    notes.push(
      `The ${what} looks like HDR video or an HDR picture. A LUT from this tool is meant for normal (Rec.709) color, so convert to Rec.709 in your editor first, then export a still frame from there.`,
    );
  }
  let img = upright(shrink(raw, maxSide), raw.orientation || 1);
  const convert = profileToSrgb(raw.icc);
  if (convert) {
    const { data } = img;
    for (let i = 0; i < data.length; i += 3) {
      const c = convert(data[i], data[i + 1], data[i + 2]);
      data[i] = c[0];
      data[i + 1] = c[1];
      data[i + 2] = c[2];
    }
  }
  const moment = kind === 'video' && aboutTheMoment(raw, time);
  if (moment) notes.push(moment);
  if (img.alpha) {
    const most = img.alpha.reduce((a, b) => Math.max(a, b), 0);
    if (!most) throw new UserError(`The ${what} is completely transparent: ${path.basename(file)}`);
    img.alpha = img.alpha.map((a) => a / most);
  } else if (bars) {
    img = cropBars(img);
    if (img.cropped) notes.push(`Black bars around the ${what} were ignored.`);
  }
  return { ...img, kind, time: raw.time, notes };
}
