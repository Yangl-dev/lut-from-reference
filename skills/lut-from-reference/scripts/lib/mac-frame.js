// Saves one frame of a video as a PNG file, with the video framework that is
// part of macOS. Run by osascript, the script runner on every Mac:
//   osascript -l JavaScript mac-frame.js clip.mov 12 frame.png
// A time below 0 means "you choose". Prints the time of the frame it saved.
function run([file, wish, out]) {
  ['AVFoundation', 'CoreGraphics', 'CoreMedia', 'ImageIO'].forEach((name) => ObjC.import(name));
  const seconds = $.CMTimeGetSeconds;
  const moment = (s) => $.CMTimeMakeWithSeconds(s, 1e6);

  // Some movie files point to media stored elsewhere, even on a server.
  // Reading stays inside the file itself.
  const inside = $.NSDictionary.dictionaryWithObjectForKey(0xffff, $.AVURLAssetReferenceRestrictionsKey);
  const asset = $.NSClassFromString('AVURLAsset').URLAssetWithURLOptions($.NSURL.fileURLWithPath(file), inside);
  const tracks = asset.tracksWithMediaType($.AVMediaTypeVideo);
  if (!Number(tracks.count)) return JSON.stringify({ video: false });
  const track = tracks.objectAtIndex(0);
  // Picture and sound can start and stop at different times.
  const parts = ObjC.unwrap(track.segments).filter((part) => !part.empty).map((part) => part.timeMapping.target);
  if (!parts.length) parts.push(track.timeRange);
  const start = seconds(parts[0].start);
  const end = seconds($.CMTimeRangeGetEnd(parts[parts.length - 1]));

  // The small extra makes 3.33 find the frame at 3.3333.
  const wanted = Number(wish) < 0 ? start + (end - start) * 0.4 : Number(wish) + 0.005;
  const at = moment(Math.max(start, Math.min(wanted, end - 0.001)));
  // The exact frame. If the Mac cannot decode that one, a frame within a tenth
  // of a second, and after that the nearest one it can.
  for (const slack of [0, 0.1, 1e6]) {
    const frames = $.NSClassFromString('AVAssetImageGenerator').assetImageGeneratorWithAsset(asset);
    frames.appliesPreferredTrackTransform = true;
    frames.maximumSize = $.CGSizeMake(1920, 1920);
    frames.requestedTimeToleranceBefore = moment(slack);
    frames.requestedTimeToleranceAfter = moment(slack);
    const actual = Ref();
    const image = frames.copyCGImageAtTimeActualTimeError(at, actual, null);
    if (!Number($.CGImageGetWidth(image))) continue;
    const png = $.CGImageDestinationCreateWithURL($.NSURL.fileURLWithPath(out), $('public.png'), 1, null);
    $.CGImageDestinationAddImage(png, image, null);
    if (!$.CGImageDestinationFinalize(png)) break;
    return JSON.stringify({ video: true, time: seconds(actual[0]), end, hdr: track.hasMediaCharacteristic('public.contains-hdr-video') });
  }
  return JSON.stringify({ video: true });
}
