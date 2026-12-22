// Packs the one-click install file for Claude Desktop and writes its checksum
// into server.json. An .mcpb file is a zip. This one is stored uncompressed with
// fixed dates, so the same source always gives the same bytes: anyone can run
//   node tools/build-mcpb.mjs
// and compare the checksum with the one in server.json and in the release.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from '../skills/lut-from-reference/scripts/lib/png.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outFile = path.join(root, 'dist', 'lut-from-reference.mcpb');

const list = (dir) =>
  fs
    .readdirSync(path.join(root, dir), { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? list(`${dir}/${e.name}`) : [`${dir}/${e.name}`]))
    .filter((f) => /\.(m?js|md)$/.test(f));

const files = ['manifest.json', 'package.json', 'icon.png', 'LICENSE', ...list('server'), ...list('skills')].sort();

const DATE = ((2026 - 1980) << 9) | (1 << 5) | 1; // 1 January 2026, midnight
const parts = [];
const index = [];
let offset = 0;
for (const name of files) {
  const data = fs.readFileSync(path.join(root, name));
  const nameBytes = Buffer.from(name, 'utf8');
  const head = Buffer.alloc(30);
  head.writeUInt32LE(0x04034b50, 0);
  head.writeUInt16LE(10, 4);
  head.writeUInt16LE(DATE, 12);
  head.writeUInt32LE(crc32(data), 14);
  head.writeUInt32LE(data.length, 18);
  head.writeUInt32LE(data.length, 22);
  head.writeUInt16LE(nameBytes.length, 26);
  const entry = Buffer.alloc(46);
  entry.writeUInt32LE(0x02014b50, 0);
  entry.writeUInt16LE((3 << 8) | 20, 4); // made on Unix, so the file mode below counts
  head.copy(entry, 6, 4, 30);
  entry.writeUInt32LE((0o100644 << 16) >>> 0, 38);
  entry.writeUInt32LE(offset, 42);
  parts.push(head, nameBytes, data);
  index.push(entry, nameBytes);
  offset += head.length + nameBytes.length + data.length;
}
const indexSize = index.reduce((s, b) => s + b.length, 0);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(indexSize, 12);
end.writeUInt32LE(offset, 16);
const bundle = Buffer.concat([...parts, ...index, end]);
const sha256 = createHash('sha256').update(bundle).digest('hex');

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, bundle);

const serverFile = path.join(root, 'server.json');
const server = JSON.parse(fs.readFileSync(serverFile, 'utf8'));
const before = server.packages[0].fileSha256;
server.packages[0].fileSha256 = sha256;
if (before !== sha256) fs.writeFileSync(serverFile, `${JSON.stringify(server, null, 2)}\n`);

console.log(`${path.relative(root, outFile)}  ${bundle.length} bytes, ${files.length} files`);
console.log(`sha256 ${sha256}  ${before === sha256 ? '(server.json already matches)' : '(server.json updated)'}`);
