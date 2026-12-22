// Finds out which way up a photo was taken. t is the TIFF part of an EXIF block.
export function readOrientation(t) {
  try {
    const little = t[0] === 0x49;
    const u16 = (o) => (little ? t.readUInt16LE(o) : t.readUInt16BE(o));
    const dir = little ? t.readUInt32LE(4) : t.readUInt32BE(4);
    const n = u16(dir);
    for (let i = 0; i < n; i++) {
      const e = dir + 2 + i * 12;
      if (u16(e) === 0x0112) {
        const v = u16(e + 8);
        return v >= 1 && v <= 8 ? v : 1;
      }
    }
  } catch {
    // Broken EXIF: treat the picture as upright.
  }
  return 1;
}
