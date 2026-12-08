# MultiCut Pro

A Premiere Pro panel that cuts long multi-mic shows (podcasts, streams, interviews) in seconds: it removes silences and filler words, switches cameras to whoever is talking, and makes per-speaker captions, without razoring your timeline clip by clip.

[![Support on Ko-fi](https://img.shields.io/badge/Support%20on-Ko--fi-FF5E5B?logo=ko-fi&logoColor=white)](https://ko-fi.com/martin8041)

![MultiCut Pro panel tabs: Silence, Cameras, Fillers, Captions](docs/img/hero.png)

## What it does

| Tab | What it does |
|---|---|
| **Silence** | Finds dead air across every mic from the real audio and shows a live preview before anything is cut. Optional punch-in zooms on alternating cuts. |
| **Cameras** | Auto multicam: puts the camera of whoever is talking on screen, using each person's mic. Wide shots for crosstalk, reaction shots, maximum shot length. |
| **Fillers** | Transcribes on your PC and lists every um, uh, "you know", "I mean", stutter and (optionally) cough or curse word. Untick what you want to keep. Each cut is checked against the audio so the next word isn't clipped. |
| **Captions** | Transcribes each mic on its own, so every line knows who said it. Speaker colours, SRT / YouTube / SAMI export, or a caption track on the timeline. |
| **Retake** | Redo a line in the speaker's own voice, learned from the episode, with optional lip sync. |
| **Workflow** | Runs several of the above in one go and makes one cut copy with everything applied. Includes a "Check this cut" pass that compares a cut with its original for sync and order problems. |

<p>
  <img src="docs/img/panel-workflow.png" width="32%" alt="Workflow tab">
  <img src="docs/img/panel-fillers.png" width="32%" alt="Fillers tab">
  <img src="docs/img/panel-retake.png" width="32%" alt="Retake tab">
</p>

## Why it's fast, and why your edit survives

Most cutters razor and ripple one clip at a time inside Premiere, which slows to a crawl on a two-hour timeline. MultiCut takes Premiere's own XML export of your sequence, applies every cut at once, and imports the result as a **new** sequence. Your original is never touched.

Anything that export would drop (LUTs, effects, adjustment layers) is put back on the cut copy. If something can't be carried over, the panel tells you before it cuts.

Transcription runs locally: about 10 seconds per 15 minutes of audio on an RTX GPU, and on any modern CPU without one. Nothing is uploaded unless you turn the optional cloud engine on.

## Requirements

- Windows 10 or 11
- Adobe Premiere Pro 2025 (25.0) or newer
- An NVIDIA GPU makes transcription much faster but isn't required

## Install

1. Download **`MultiCutPro-x.y.z-Setup.exe`** from the [latest release](https://github.com/martin8041/multicut-pro/releases/latest).
2. Close Premiere Pro and run it. It installs for your Windows user only, no admin needed. Windows SmartScreen may warn because the installer isn't code-signed: click **More info > Run anyway**.
3. Open Premiere Pro and go to **Window > Extensions > MultiCut Pro**.

Every feature is free, with no trial and no account. The release also has the signed `.zxp` if you prefer an extension manager such as ZXPInstaller.

## Install from source

1. Allow unsigned panels (one time): in `regedit`, under `HKEY_CURRENT_USER\Software\Adobe\CSXS.12`, add a string value `PlayerDebugMode` = `1`.
2. Copy (or junction) the `panel` folder to `%APPDATA%\Adobe\CEP\extensions\com.multicutpro.panel`.
3. Restart Premiere Pro and open **Window > Extensions > MultiCut Pro**.

The speech engine sets itself up on first use: whisper.cpp for the CPU is bundled in `panel/engine/win-x64`, a CUDA build and the Whisper models are downloaded once into `%APPDATA%\MultiCutPro`, and FFmpeg (LGPL build) is fetched the first time it's needed if you don't have one.

To build a signed installer (`.zxp`, `.ccx` and a per-user `Setup.exe`):

```
cd panel
npm install
node build/build.js
```

You need your own signing certificate in `panel/build/cert/` (see `panel/build/RELEASING.md`).

## Repository layout

| Folder | What's in it |
|---|---|
| [`panel/`](panel) | The CEP panel: UI (`index.html`, `js/`), Premiere scripting (`script.jsx`), the XML cut engine, speech tools, tests and the build script. |
| [`cloud/`](cloud) | Optional server: a Cloudflare Worker + D1 + R2 for licences, metered cloud transcription and problem reports, plus a GPU worker (`gpu_worker.py`). See [`cloud/README.md`](cloud/README.md). |
| [`site/`](site) | Draft landing page, privacy policy and terms. |

## Tests

```
cd panel
npm install
python test/run_all.py --offline
```

The offline suite runs the XML engine over recorded Premiere sequences in `test/fixtures` and checks the output is identical, plus unit tests for silence, fillers, captions, cameras and the rest.

## Support the project

MultiCut Pro is free and open source. If it saves you editing time, you can [buy me a coffee on Ko-fi](https://ko-fi.com/martin8041).

## Licence

MIT, see [LICENSE](LICENSE). Bundled third-party pieces keep their own licences: whisper.cpp (MIT), Adobe `CSInterface.js`, and FFmpeg (LGPL, downloaded separately, not included).

Adobe and Premiere Pro are trademarks of Adobe Inc. MultiCut Pro is not affiliated with Adobe.
