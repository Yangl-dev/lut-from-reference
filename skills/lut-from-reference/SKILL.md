---
name: lut-from-reference
description: Make a color-grading LUT (.cube) from a reference picture, or from a look described in words, and preview it on a frame of the user's own footage. Use when the user says things like "match the look of this photo", "grade my clip like this image", asks for a LUT, a .cube file, a color grade or a film look for video or photos, or wants to see an existing LUT on their footage.
license: MIT
allowed-tools: Bash(node "${CLAUDE_SKILL_DIR}/scripts/lut.mjs" *)
---

# LUT from reference

Turns a reference picture, or a look in words, into a 33-point .cube file for video editors, and saves a before/after picture of one frame of the user's footage. Everything runs on the user's computer.

## Keep the pictures out of the chat

The tool prints file paths, numbers and short notes, never pictures. Do not open, read or attach the reference, the footage or the preview: that would send the picture to the model provider, and users are told this tool does not do that. Let the user look and tell you what they think. If the user asks you to look at a picture, say first that it will be sent to the provider.

## Steps

1. Find out two paths: the reference picture and the user's own footage (a video, or a still frame exported from it). If the footage is missing, ask for it once; the match depends on it, and there is no preview without it. If the user pasted a picture into the chat, ask where that file is on disk (on a Mac: right-click the file, hold Option, choose Copy as Pathname).
2. Run the tool with quoted paths:

   ```bash
   node "${CLAUDE_SKILL_DIR}/scripts/lut.mjs" make --reference "/path/photo.jpg" --footage "/path/clip.mov"
   ```

3. Tell the user where the .cube file and the preview picture are, what the finished LUT does in one plain sentence, and anything in `notes`. Take the sentence from the `change` numbers: plus is brighter, more contrast, more color; minus is darker, softer, less color; 0 is no change. If a lean amount is 0.3 or more, name that color first, and do not call the color unchanged. The preview shows, from left to right, the pictures listed in `preview_order`. Offer to open the preview for them (`open` on a Mac, `start` on Windows, `xdg-open` on Linux).
4. Adjust and run again if they want a change. Earlier files are never overwritten.

## Options

| Option | Use |
|---|---|
| `--time 12.5` | Which second of the video to match. A typical moment works best, not a title or a fade. Another moment gives another LUT; to check a finished LUT at another moment, use `preview` with `--time`. |
| `--strength 0.6` | Less of the look. 1 is all of it and the most there is, 0 changes nothing. For a stronger look, keep 1 and add contrast or saturation. |
| `--name "teal night"` | Name for the files. |
| `--output-dir "/path"` | Where to save. Without it, next to the footage. |

## Looks in words, and small corrections

These work without a reference, or on top of one. 0.3 is a visible step, above 0.7 is strong. On top of a reference they count in full, whatever the strength is.

| Words | Options |
|---|---|
| warmer / cooler | `--temperature 0.3` / `--temperature -0.3` |
| more magenta / greener | `--tint 0.2` / `--tint -0.2` |
| punchier / softer, flatter | `--contrast 0.3` / `--contrast -0.3` |
| brighter / darker | `--brightness 0.3` / `--brightness -0.3` |
| open or deepen the shadows | `--shadows 0.4` / `--shadows -0.4` |
| recover or lift the bright areas | `--highlights -0.4` / `--highlights 0.4` |
| faded film, lifted blacks | `--fade 0.4` |
| more or less color, black and white | `--saturation 0.3` / `--saturation -0.3` / `--saturation -1` |
| teal shadows, orange highlights | `--shadow-color teal --shadow-amount 0.4 --highlight-color orange --highlight-amount 0.3` |

Colors for shadows and highlights: red, orange, yellow, green, teal, blue, purple, pink.

Example, "a warm faded film look": `make --temperature 0.25 --fade 0.4 --contrast -0.1 --saturation -0.15 --footage "/path/clip.mov"`

## See an existing LUT on another clip

```bash
node "${CLAUDE_SKILL_DIR}/scripts/lut.mjs" preview --lut "/path/look.cube" --footage "/path/other-clip.mov"
```

## Good to know

- The LUT expects normal (Rec.709) footage. Log and HDR clips have to be converted to Rec.709 in the editor first, with the LUT placed after that step.
- Video files are read with ffmpeg if it is installed, or with tools built into macOS, which do not work in every sandboxed shell. If no frame can be read, ask for a still frame (PNG or JPEG) exported from the editor.
- `frame_time_seconds` is the moment of the frame that was really used. If it is not the one the user asked for, `notes` says so: tell them.
- `node: command not found` means Node.js is missing. It needs version 18 or later, from https://nodejs.org.
- Errors come back as one sentence in `error`. Pass it on in plain words and suggest the fix it names.
