#!/usr/bin/env node
// Command line for the skill. Prints one JSON object with file paths and numbers.
import process from 'node:process';
import { explain, makeLut, previewLut, UserError, VERSION } from './lib/core.mjs';
import { ADJUSTMENTS, COLORS } from './lib/grade.mjs';

const HELP = `lut-from-reference ${VERSION}

  node lut.mjs make --reference photo.jpg --footage clip.mov [options]
  node lut.mjs make --temperature 0.3 --contrast 0.2 --footage frame.png [options]
  node lut.mjs preview --lut look.cube --footage other-clip.mov [options]

Options
  --reference FILE    picture whose look you want
  --footage FILE      your own video, or a still frame from it
  --time SECONDS      which moment of the video to use
  --strength 0..1     how much of the look; 1 is all of it (default), 0 changes nothing
  --name TEXT         name for the files
  --output-dir DIR    where to save (default: next to your footage)

Adjustments, on their own or in full on top of a reference
${Object.entries(ADJUSTMENTS)
  .map(([k, v]) => `  --${k.replace('_', '-').padEnd(18)}${`${v.min}..${v.max}`.padEnd(8)}${v.about}`)
  .join('\n')}
  --shadow-color, --highlight-color   ${Object.keys(COLORS).join(', ')}
`;

function parse(argv) {
  const out = Object.create(null);
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([a-z_-]+)(?:=(.*))?$/s.exec(argv[i]);
    if (!m) throw new UserError(`Did not understand "${argv[i]}". Put quotes around paths that contain spaces.`);
    const value = m[2] ?? argv[++i];
    if (value === undefined) throw new UserError(`--${m[1]} needs a value.`);
    out[m[1].replace(/-/g, '_')] = value;
  }
  return out;
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === 'make' || command === 'preview') {
    const input = parse(rest);
    const run = command === 'make' ? makeLut : previewLut;
    console.log(JSON.stringify(run(input, { base: process.cwd() }), null, 2));
  } else if (command === '--version' || command === '-v') console.log(VERSION);
  else {
    console.log(HELP);
    if (command && command !== 'help' && command !== '--help' && command !== '-h') process.exitCode = 2;
  }
} catch (e) {
  console.log(JSON.stringify({ error: explain(e) }, null, 2));
  process.exitCode = 1;
}
