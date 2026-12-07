# Run the test on your Samsung phone (Termux)

About 15 minutes the first time. The same script runs on the phone and the laptop.

## 1. Install Termux

Get **Termux from F-Droid** (https://f-droid.org/packages/com.termux/).
The Play Store version is old and its packages won't install.

## 2. Set it up (type each line, press Enter)

```
termux-setup-storage
pkg update -y && pkg upgrade -y
pkg install -y nodejs-lts ffmpeg unzip
```

Tap **Allow** when it asks for storage access.

## 3. Unzip and install

Download the ZIP to your phone's **Download** folder, then:

```
cd ~
unzip -o /sdcard/Download/zenix-videocover-part1.zip
cd zenix-videocover-poc
npm install --omit=optional
```

(`--omit=optional` skips the laptop-only video tool. Termux's FFmpeg is used instead.)

## 4. Have the secondary WhatsApp ready

Either:

* **Samsung Dual Messenger:** Settings > Advanced features > Dual Messenger > WhatsApp, then register the secondary number there, or
* the secondary number on **another phone**.

## 5. Dry run

Phone paths start with `/sdcard/`, for example:

```
node send-test.mjs --video /sdcard/DCIM/Camera/promo.mp4 --cover /sdcard/Download/cover.jpg --dry-run
```

Check the cover it made at `out/thumb-sent.jpg`. To view it in the Gallery, copy it out with
`cp out/thumb-sent.jpg /sdcard/Download/`.

## 6. Link with a pairing code and send to yourself

You can't scan a QR code on your own screen, so use `--pair` with the **secondary** number:

```
termux-wake-lock
node send-test.mjs --video /sdcard/DCIM/Camera/promo.mp4 --cover /sdcard/Download/cover.jpg --self --pair 9715XXXXXXXX
```

1. Termux shows an 8-character code.
2. Quickly open the **secondary** WhatsApp > ⋮ > Linked devices > Link a device > **Link with phone number instead**, and enter the code.
3. Go back to Termux, check the summary and type `SEND`.

`termux-wake-lock` stops Android from pausing Termux while you switch apps. The code expires in about a minute, so if it fails, just run the command again.

After the first link, you don't need `--pair` any more.

## 7. Send to a test recipient

```
node send-test.mjs --video /sdcard/DCIM/Camera/promo.mp4 --cover /sdcard/Download/cover.jpg --to 9715XXXXXXXX
```

Then go through **TEST-CHECKLIST.md**.

## Compare the received video (optional)

A video WhatsApp saved on a phone is usually in
`/sdcard/Android/media/com.whatsapp/WhatsApp/Media/WhatsApp Video/`.

```
node hash.mjs /sdcard/DCIM/Camera/promo.mp4 "/sdcard/Android/media/com.whatsapp/WhatsApp/Media/WhatsApp Video/VID-....mp4"
```

## Unlink when finished

```
node send-test.mjs --logout
termux-wake-unlock
```
