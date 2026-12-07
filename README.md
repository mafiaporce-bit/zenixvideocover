# ZENIX VideoCover

Send a WhatsApp video with **your own cover** instead of the frame WhatsApp picks.
It runs on your own computer, in the browser. Nothing is uploaded anywhere except the video you send, to WhatsApp.

> ⚠ **Unofficial.** The app connects through [Baileys](https://github.com/WhiskeySockets/Baileys), which is not made or approved by WhatsApp.
> The linked account could be restricted or banned. **Use a secondary number.**
> The app sends one message to one chat, only after you confirm it. It has no bulk sending and no ban-avoidance features.

## What works (tested on real phones, 7 Dec 2026)

| | Android | iPhone |
|---|---|---|
| Cover before the video downloads | ✅ small and blurred | not confirmed yet |
| Cover after download | ✅ stays, sharp ("Lasting cover" mode) | ❌ iPhone shows its own frame, about 2 s in |
| Cover after forwarding | ✅ | ❌ |
| Playback starts on the real footage | ✅ | ✅ |

Two things to tell a client honestly:

* **iPhone:** WhatsApp on iPhone always makes its own thumbnail after download. No app can change that.
* **Opening moment:** when someone presses play, WhatsApp holds the thumbnail for about 0.2 s while its player opens. With a custom cover that is the cover. It is WhatsApp's own transition, not a frame added to your video.

## How "Lasting cover" works

The app makes a **copy** of your video where the cover is the very first frame, plus an MP4 *edit list* that tells players to skip that frame. Android builds its thumbnail from the first frame, and playback starts on your footage.

* The copy is re-encoded at high quality (x264, CRF 17), so it is not byte-identical. Audio is copied unchanged when it is already AAC.
* **Your original file is never changed.**
* After each build the app checks the finished file: the edit list is there, the first played frame matches your original, and the hidden frame is your cover. If a check fails, the file is discarded.

**"Untouched original"** mode sends your exact file byte for byte (checked by SHA-256). The cover then shows only until the video downloads.

## "All phones" mode (experimental, v0.4)

Tonight's iPhone test showed that the iPhone took its thumbnail from the first *keyframe in the part of the video that plays* (2.2 s in, exactly where the first playable keyframe was). The hidden frame is not in that part, so the iPhone skips it.

"All phones" therefore makes the cover the **real first frame**, but for the shortest time a video file allows:

* **Shortest:** one tick of a 1/90000-second clock, about 0.00001 s.
* **One frame:** a single normal frame (about 0.04 s), as a fallback.

The cover is also the only keyframe in the first 10 seconds, so a thumbnail maker cannot land on anything else. After each build the app checks that the first frame is the cover, that the footage follows, and how long the cover lasts.

**Not yet tested on real phones.** Send one to an iPhone and an Android phone before relying on it. In this mode the cover is part of the video, even if nobody can see it.

## Android app (APK, experimental)

The `android-app/` folder wraps the same engine in an Android app, so no computer is needed:

* **Capacitor 8** app shell with a WebView.
* **Node.js 24 inside the app** ([@capawesome/capacitor-nodejs](https://capawesome.io/docs/sdks/capacitor/nodejs/)), running `server.mjs` bundled into one file.
* **FFmpeg + x264 built for Android** with the NDK (`android-app/scripts/build-ffmpeg-android.sh`, GPL), started as a separate program. A ready-made Linux build did not run on a real phone.
* A small foreground service keeps the engine alive while you switch to WhatsApp to enter a pairing code.

GitHub Actions builds the APK on every push (`.github/workflows/android-apk.yml`) and publishes it under **Releases**.
Open the latest release on the phone, download the `.apk` and install it. Works on 64-bit ARM phones (all recent Samsung phones).

**Signing:** the signing key is not stored in this repository. Without the secrets `ZVC_KEYSTORE_B64` and `ZVC_KEYSTORE_PASSWORD`, each build is signed with a temporary key, so a newer APK cannot install over an older one (uninstall first, which also removes the WhatsApp link).

**If something does not work in the app:** tap **Diagnostics** at the bottom and send a screenshot.

## Start it (Windows)

1. Install **Node.js LTS** from https://nodejs.org (once).
2. Double-click **start.bat**. The first run installs what it needs, then opens `http://localhost:3210`.
3. Keep the black window open while you use the app. Close it to stop.

Or in PowerShell: `npm install` then `npm start`.

## Use it

1. **Video:** import an MP4 (H.264 + AAC is best; HD, Full HD and 4K are fine). You see resolution, size, length and frame rate.
2. **Cover:** use an image (JPG, PNG, WebP) or pick a frame from the video. Crop by dragging, zoom, darken, add text and a logo. Saved as a JPEG in the video's shape.
3. **Quality:** Lasting cover, All phones (experimental) or Untouched original; Original, 4K, 1080p or 720p (never upscaled); optional smaller file.
4. **Send:** connect WhatsApp (QR code or pairing code), choose **Send to myself** first, add a caption, **Prepare video**, then **Send to WhatsApp** and confirm.

The message preview is an illustration. The real result is what the recipient's phone shows.

## Open it on your phone

Double-click **start-lan.bat** instead. The window shows an address like `http://192.168.x.x:3210` and a **6-digit PIN**.
Open the address on a phone on the same Wi-Fi and enter the PIN. Allow the app through Windows Firewall if asked (private networks only).

## Privacy and safety

* Your WhatsApp login is stored only in `auth_session/` on this computer. The app never asks for a password or OTP.
* Videos and covers stay in `data/` on this computer.
* By default the app answers only on this computer. Phone access needs `start-lan.bat` and the PIN.
* **Disconnect and delete saved login** (tap the connection button) unlinks the computer and deletes `auth_session/`.
* Never upload `auth_session/` or `data/` anywhere. Both are in `.gitignore`.

## Project layout

| Path | What it is |
|---|---|
| `server.mjs` | The local app server |
| `public/index.html` | The whole interface, one file |
| `lib/media.mjs` | Video analysis, cover thumbnail, hidden-cover build and checks |
| `lib/wa.mjs` | WhatsApp link (Baileys) |
| `start.bat`, `start-lan.bat` | Windows starters |
| `send-test.mjs`, `hash.mjs`, `TEST-CHECKLIST.md`, `PHONE-SETUP.md` | The Part 1 command-line test kit |
| `data/`, `auth_session/` | Your projects and your WhatsApp login (private, not in Git) |

## Limits

* WhatsApp may refuse very large files or apply its own compression.
* 10-bit / HDR videos are converted to standard 8-bit colour.
* The cover design (text and logo layers) is kept until you reload the page; the saved cover image is kept for good.
* The Android APK is a first test build. WhatsApp linking and the video tool still need confirming on a real phone.

Copyright © 2026 Zenix_dev@company. All rights reserved. Developed by JPSums
