# lut-from-reference

Give it a picture whose colors you like. It gives you a color file (a LUT) that moves the colors of your own video toward that picture.

![Three pictures side by side: a sunset photo, a mountain shot in plain daylight, and the same mountain shot in the colors of the sunset photo](examples/before-after.jpg)

*Left: reference. Middle: original footage. Right: the same frame with the LUT. This is the preview picture the tool saves, not retouched. [Picture credits](examples/CREDITS.md)*

- Say "match the look of sunset.jpg" in Claude Code, Claude Desktop or Codex. You get a 33-point .cube file.
- See a before/after preview on a frame from your own footage first.
- Import the .cube into DaVinci Resolve, Premiere Pro, Final Cut Pro or CapCut.
- It changes color and contrast only. It does not add film texture such as grain or halation.
- The tool runs on your computer and does not upload your footage.

Free and open source (MIT).

**Full version (not for sale yet):** grade a whole folder at once, match shots from different cameras, convert iPhone and action-camera log footage, and a set of hand-picked looks. Planned price: $29 one-time. If you would buy it, [open a pre-order issue](https://github.com/Yangl-dev/lut-from-reference/issues/new?template=pre-order.yml). No payment, no card, no email needed, only a GitHub account. Issues are public.

Not affiliated with Anthropic or OpenAI.

## Install

Pick the assistant you use.

### Claude Code

You need [Node.js](https://nodejs.org) 18 or later and git. In a terminal:

```bash
claude plugin marketplace add Yangl-dev/lut-from-reference
claude plugin install lut-from-reference@yangl-dev
```

Then start a new Claude Code session.

### Claude Desktop

Nothing else to install, not even Node.js.

1. Download [lut-from-reference.mcpb](https://github.com/Yangl-dev/lut-from-reference/releases/latest/download/lut-from-reference.mcpb).
2. Double-click the downloaded file. Claude Desktop shows an install window: click Install.
3. If no window appears, open Settings > Desktop app in Claude Desktop and click Manage next to Extensions (in older versions, Settings > Extensions). Click Advanced settings, then Install Extension under Extension Developer, and choose the file.

### Codex

You need [Node.js](https://nodejs.org) 18 or later and git. In a terminal (the folder it opens in is fine):

```bash
git clone https://github.com/Yangl-dev/lut-from-reference.git
codex mcp add lut-from-reference -- "$(command -v node)" "$PWD/lut-from-reference/server/index.js"
```

If the terminal does not know `codex`, you probably have only the desktop app. On a Mac, write `/Applications/Codex.app/Contents/Resources/codex` in place of `codex`. On Windows, write `node` in place of `"$(command -v node)"`.

Then start a new Codex session. Keep the new folder where it is, because Codex runs the tool from there.

### Other assistants

Any app that can run a local MCP server works the same way: the command is `node`, or the full path that `command -v node` prints, and its one argument is the full path of `server/index.js` in a copy of this repository.

## Use

Tell your assistant where the reference picture is, and where your own footage is. For example:

> Match the look of ~/Pictures/sunset.jpg on my clip ~/Movies/hike.mov

`~` is your home folder. To copy the path of a file on a Mac, right-click it in Finder, hold the Option key and choose Copy "hike.mov" as Pathname. On Windows, hold Shift, right-click it and choose Copy as path.

The .cube file and a before/after picture are saved next to your footage. Look at the picture first, then import the .cube.

The LUT is matched to one frame of your clip, the one in the picture. To match another moment, or for any other change, say so. You get a new .cube each time:

> Use the frame at 12 seconds.

> Half the strength, and a little warmer.

It also works without a reference picture:

> Make a cool, faded film look for ~/Movies/street.mp4

And you can try a finished .cube file on another shot, or on another moment of the same clip:

> Show me that LUT on ~/Movies/beach.mov

No footage at hand? Download [this reference](examples/reference-golden-sunset.jpg) and [this shot](examples/footage-mountain.jpg). They make the picture at the top of this page.

**Which files work.** JPEG and PNG pictures work everywhere. On a Mac, HEIC and TIFF pictures and .mov and .mp4 clips also open without anything extra. For other video files, and for video on Windows or Linux, install [FFmpeg](https://ffmpeg.org), or export one frame from your editor as PNG or JPEG.

## Import the .cube into your editor

The LUT is made for normal (Rec.709) footage. If your clip is log or HDR, convert it to Rec.709 first and put this LUT after that step.

**DaVinci Resolve 21, free or Studio**

1. Open Project Settings (the gear, bottom right) and go to Color Management. Under Lookup Tables, click Open LUT Folder, copy the .cube file into that folder, then click Update Lists.
2. On the Color page, click LUTs in the top toolbar. If the file is not in the list, right-click there and choose Refresh.
3. Drag the LUT onto a node, or right-click it and choose Apply LUT to Current Node.

**Adobe Premiere 27**

1. Open your sequence, select Color in the header, and select the clip in the Clip Grid.
2. In the Color Controls panel, click Add operation (+) under Clip, choose LUT, and browse to the .cube file.
3. If you are asked, the color space is Rec.709 and the data range is full.

In Premiere 26, it is Window > Lumetri Color > Basic Correction > Input LUT > Browse.

**CapCut on a computer**

1. Click the Adjustment tab, choose LUT on the left, click Import, and pick the .cube file.
2. Select your clip on the timeline and open Adjust > Basic. Turn on LUT and pick the file under Name. Intensity sets the strength.

**Final Cut Pro**

Use the Custom LUT effect. Apple explains it here: [Apply LUTs in Final Cut Pro](https://support.apple.com/guide/final-cut-pro/apply-luts-ver24f966423/mac).

The Resolve, Premiere and CapCut steps were checked against the makers' own guides in December 2026. The Final Cut Pro step was not.

## Good to know

- It matches overall brightness, contrast and color. It does not copy grain, glow, or edits to one part of a picture.
- Skin keeps more of its own color than the rest of the picture, to keep people looking natural. It still gets brighter or darker with the look.
- Very strong references are toned down a little, so that skies and other smooth areas do not show bands.
- Strength goes from 0 to 1. A look at strength 0 changes nothing at all.
- Your editor may show the whole clip a little brighter or darker than the preview picture, because viewers handle color in different ways. The change the LUT makes is the same.
- Files you already have are never overwritten.

## Your pictures stay on your computer

The tool has no network code. It reads the files you name, saves its results on your disk, and gives the assistant only text: file paths, numbers and short notes.

What it cannot control is the chat itself. A picture you paste or attach there goes to the company that runs your assistant, and so does a picture you ask the assistant to look at. Give file paths instead.

## Tested on

- macOS 27.3 on Apple silicon, with Node.js 18.20 and 24.13.
- Claude Code 2.1.319: installed with the commands above, and the tool run from the installed copy.
- Codex 0.140 (alpha): added with the commands above. Codex started the tool and made a LUT with it.
- Claude Desktop 19.39 on macOS 27.3: installed by opening the downloaded file and clicking Install. Claude started the tool with its built-in Node.js and listed both of its tools. The Settings route above has not been tried.
- The .cube file: FFmpeg and OpenColorIO load it and show the same colors as the preview. So does DaVinci Resolve Studio 21.0.2, where it was loaded through the scripting interface, not by clicking: 99 percent of the graded frame is within 1 level out of 255 of the preview, and nothing is more than 5 off. It has not been opened in Premiere, Final Cut Pro or CapCut yet.
- Windows and Linux: not tested yet.

## License

[MIT](LICENSE). The example pictures are CC0, see the [credits](examples/CREDITS.md).
