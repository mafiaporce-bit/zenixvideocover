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

echo "== 3/5 video tool (static FFmpeg for arm64, GPLv3, from the @ffmpeg-installer/linux-arm64 npm package)"
JNI="$ROOT/android-app/android/app/src/main/jniLibs/arm64-v8a"
mkdir -p "$JNI"
T="$(mktemp -d)"
( cd "$T" && npm pack @ffmpeg-installer/linux-arm64@4.1.4 --silent >/dev/null && tar xzf ./*.tgz )
echo "115a825e246078acf820ea2afcaf1b3ff87f1b93f7035ecad38d3223cca55297  $T/package/ffmpeg" | sha256sum -c -
cp "$T/package/ffmpeg" "$JNI/libffmpeg.so"
chmod 755 "$JNI/libffmpeg.so"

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
