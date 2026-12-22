// An error whose message is meant for the person who uses the tool.
export class UserError extends Error {}

// The largest photos that phones and cameras make today have 200 million pixels.
// A damaged or hostile file can claim to have billions.
export const MAX_PIXELS = 200e6;

export class TooLarge extends Error {
  constructor(width, height) {
    super(`${width} x ${height} pixels`);
  }
}

export function checkSize(width, height) {
  if (!width || !height) throw new Error('This picture has no size.');
  if (width * height > MAX_PIXELS) throw new TooLarge(width, height);
}
