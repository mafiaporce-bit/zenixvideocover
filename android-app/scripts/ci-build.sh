#!/usr/bin/env bash
# Builds the ZENIX VideoCover APK. Used by .github/workflows/android-apk.yml.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
export ZVC_VERSION="$(node -p "require('./package.json').version")"
echo "== ZENIX VideoCover $ZVC_VERSION, build ${GITHUB_RUN_NUMBER:-local}"

echo "== 1/5 engine dependencies"
npm ci --omit=optional --ignore-scripts --no-audit --no-fund

echo "== 2/5 app shell dependencies + engine bundle"
cd "$ROOT/android-app"
npm ci --ignore-scripts --no-audit --no-fund
node scripts/build-node.mjs

echo "== 3/5 video tool (FFmpeg + x264 built for Android, GPL)"
JNI="$ROOT/android-app/android/app/src/main/jniLibs/arm64-v8a"
FF="$ROOT/android-app/.cache/ffmpeg-android"
mkdir -p "$JNI"
if [ -f "$FF/libffmpeg.so" ]; then
  echo "using the cached build: $(cat "$FF/ffmpeg-build.txt" 2>/dev/null)"
else
  bash "$ROOT/android-app/scripts/build-ffmpeg-android.sh" "$FF"
fi
cp "$FF/libffmpeg.so" "$JNI/libffmpeg.so"
chmod 755 "$JNI/libffmpeg.so"
echo "tool: $(cat "$FF/ffmpeg-build.txt") $(stat -c %s "$JNI/libffmpeg.so") bytes" | tee "$ROOT/tool.txt"

echo "== 3b/5 try the engine with this tool under an ARM emulator"
QEMU="$(command -v qemu-aarch64-static || command -v qemu-aarch64 || true)"
if [ -n "$QEMU" ]; then
  ZVC_QEMU="$QEMU" node scripts/ci-smoke.mjs "$JNI/libffmpeg.so" || true
else
  echo "smoke: SKIPPED (no qemu)" | tee "$ROOT/smoke.txt"
fi

echo "== 4/5 capacitor sync"
npx cap sync android

echo "== 5/5 gradle"
cd "$ROOT/android-app/android"
chmod +x gradlew
# Signing key: kept out of the repository.
export ZVC_KEYSTORE_FILE="${RUNNER_TEMP:-/tmp}/zvc.keystore"
if [ -n "${ZVC_KEYSTORE_B64:-}" ] && [ -n "${ZVC_KEYSTORE_PASSWORD:-}" ]; then
  echo "$ZVC_KEYSTORE_B64" | base64 -d > "$ZVC_KEYSTORE_FILE"
  echo "signing: saved key (GitHub secret)" | tee "$ROOT/signing.txt"
else
  export ZVC_KEYSTORE_PASSWORD="$(openssl rand -hex 16)"
  rm -f "$ZVC_KEYSTORE_FILE"
  keytool -genkeypair -keystore "$ZVC_KEYSTORE_FILE" -alias zenix -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass "$ZVC_KEYSTORE_PASSWORD" -keypass "$ZVC_KEYSTORE_PASSWORD" -dname "CN=ZENIX VideoCover test build" >/dev/null 2>&1
  echo "signing: temporary key for this build only (a newer build cannot install over it)" | tee "$ROOT/signing.txt"
fi
# Downloads are cached between attempts, so a retry continues where the last one stopped.
OK=0
for attempt in 1 2 3 4; do
  echo "-- gradle attempt $attempt"
  if ./gradlew --no-daemon --init-script "$ROOT/android-app/scripts/ci-mirror.init.gradle" assembleRelease; then OK=1; break; fi
  sleep $((attempt * 20))
done
[ "$OK" = 1 ] || { echo "== GRADLE FAILED after 4 attempts"; exit 1; }

mkdir -p "$ROOT/out"
APK="$ROOT/out/ZENIX-VideoCover-v${ZVC_VERSION}-b${GITHUB_RUN_NUMBER:-0}.apk"
cp app/build/outputs/apk/release/app-release.apk "$APK"
ls -la "$APK"
echo "== APK contents (native code and engine)"
unzip -l "$APK" | grep -E "lib/|assets/public/nodejs|assets/public/index.html|builtin_modules" | awk '{print $1, $4}'
echo "== BUILD OK"
