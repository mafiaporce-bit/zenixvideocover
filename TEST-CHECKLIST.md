# ZENIX VideoCover — real-phone test checklist

Only the recipient's actual WhatsApp screen counts. "Sent" or "Delivered" in the terminal is **not** proof.

Test video: ____________________  Cover: ____________________  Thumb width: ______

| # | Check | Android | iPhone |
|---|---|---|---|
| 1 | Before the video downloads, the chat bubble shows **my cover** (not a video frame) | ☐ Yes ☐ No | ☐ Yes ☐ No |
| 2 | After the video downloads (or with auto-download on), the bubble **still** shows my cover | ☐ Yes ☐ No | ☐ Yes ☐ No |
| 3 | After closing and reopening the chat, the cover is still there | ☐ Yes ☐ No | ☐ Yes ☐ No |
| 4 | The play button and duration show on the bubble | ☐ Yes ☐ No | ☐ Yes ☐ No |
| 5 | Pressing play starts the **original video at once**, with no cover flash | ☐ Yes ☐ No | ☐ Yes ☐ No |
| 6 | The cover looks sharp enough to read (text and logo) | ☐ Yes ☐ No | ☐ Yes ☐ No |
| 7 | **Forwarding** to someone else keeps my cover | ☐ Yes ☐ No | ☐ Yes ☐ No |
| 8 | The saved video matches the original (`node hash.mjs` says IDENTICAL) | ☐ Yes ☐ No | ☐ Yes ☐ No |
| 9 | The chat list / notification preview shows my cover | ☐ Yes ☐ No | ☐ Yes ☐ No |

Also note:

* WhatsApp Web / Desktop on the recipient side: cover shown? ☐ Yes ☐ No
* Sender's own phone (the secondary account): cover shown? ☐ Yes ☐ No

**Decision**

* Checks 1, 2 and 5 pass → build Part 2 (the full app).
* Check 1 passes but check 2 fails → WhatsApp replaces the cover after download. Stop and report it before building more.
* Check 1 fails → WhatsApp ignores the supplied thumbnail. Stop and report it.

Send screenshots of the chat bubble before and after the download, plus `out\send-*.json`.

---

## v0.2 experiment log (receiver phone, video auto-download OFF)

Send each one, then screenshot the bubble **before** download, **after** download, and while **playing**.

| Send | Before download: cover? | After download: cover still there? | Play: starts on real video, no cover flash? |
|---|---|---|---|
| A. `--hq` | ☐ Yes ☐ No | ☐ Yes ☐ No | ☐ Yes ☐ No |
| B. `--cover-frame` | ☐ Yes ☐ No | ☐ Yes ☐ No | ☐ Yes ☐ No |
| C. `--hq --cover-frame` | ☐ Yes ☐ No | ☐ Yes ☐ No | ☐ Yes ☐ No |

**B or C pass all three** → the cover survives. Part 2 can be built around it (note: video is re-encoded, not byte-identical).
**Only "before download" passes** → WhatsApp always replaces the cover after download; report it to the client honestly.
