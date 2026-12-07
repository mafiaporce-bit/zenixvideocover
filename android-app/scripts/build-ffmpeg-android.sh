#!/usr/bin/env bash
# Builds FFmpeg with x264 for Android (arm64) as ONE self-contained program.
# The app runs it as a separate program, so it is packaged as lib/arm64-v8a/libffmpeg.so.
#
# Why build it here: a ready-made Linux build (glibc) was killed on a real phone.
# This one is compiled with the Android NDK against Android's own C library.
# Licence: FFmpeg + x264 built with --enable-gpl are GPL software.
set -euo pipefail

OUT="${1:?usage: build-ffmpeg-android.sh <output-dir>}"
FFMPEG_TAG="n7.1.1"
X264_SHA="31e19f92f00c7003fa115047ce50978bc98c3a0d"   # x264 "stable" branch
API=24

NDK="${ANDROID_NDK_LATEST_HOME:-${ANDROID_NDK_HOME:-${ANDROID_NDK_ROOT:-${ANDROID_NDK:-}}}}"
if [ -z "$NDK" ] || [ ! -d "$NDK" ]; then
  NDK="$(ls -d "${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/usr/local/lib/android/sdk}}"/ndk/* 2>/dev/null | sort -V | tail -n 1)"
fi
[ -d "$NDK" ] || { echo "Android NDK not found"; exit 1; }
TC="$NDK/toolchains/llvm/prebuilt/linux-x86_64"
CC="$TC/bin/aarch64-linux-android${API}-clang"
CXX="$TC/bin/aarch64-linux-android${API}-clang++"
[ -x "$CC" ] || { echo "NDK compiler not found at $CC"; exit 1; }
echo "NDK: $NDK"; "$CC" --version | head -n 1

WORK="$(mktemp -d)"; PREFIX="$WORK/prefix"; JOBS="$(nproc)"
mkdir -p "$OUT" "$PREFIX"

echo "== x264"
mkdir "$WORK/x264" && cd "$WORK/x264"
git init -q && git remote add origin https://github.com/mirror/x264
git fetch -q --depth 1 origin "$X264_SHA" && git checkout -q FETCH_HEAD
CC="$CC" ./configure --prefix="$PREFIX" --host=aarch64-linux --cross-prefix="$TC/bin/llvm-" \
  --enable-static --enable-pic --disable-cli --disable-opencl --disable-avs --disable-swscale \
  --disable-lavf --disable-ffms --disable-gpac --disable-lsmash --bit-depth=8 \
  || { echo "--- x264 config.log (tail)"; tail -n 60 config.log; exit 1; }
make -j"$JOBS" >/dev/null
make install >/dev/null
cat "$PREFIX/lib/pkgconfig/x264.pc" | grep -E "^Libs"

echo "== ffmpeg $FFMPEG_TAG"
cd "$WORK"
git clone -q --depth 1 --branch "$FFMPEG_TAG" https://github.com/FFmpeg/FFmpeg ffmpeg
cd ffmpeg
PKG_CONFIG_LIBDIR="$PREFIX/lib/pkgconfig" ./configure \
  --prefix="$PREFIX" --target-os=android --arch=aarch64 --enable-cross-compile \
  --cc="$CC" --cxx="$CXX" --ar="$TC/bin/llvm-ar" --nm="$TC/bin/llvm-nm" --ranlib="$TC/bin/llvm-ranlib" --strip="$TC/bin/llvm-strip" \
  --pkg-config=pkg-config --pkg-config-flags="--static" \
  --enable-gpl --enable-libx264 --enable-static --disable-shared \
  --disable-doc --disable-ffplay --disable-ffprobe --disable-avdevice --disable-network --disable-debug \
  --disable-vulkan --disable-v4l2-m2m --disable-mediacodec --disable-jni \
  --extra-cflags="-I$PREFIX/include" --extra-ldflags="-L$PREFIX/lib -static" --extra-libs="-lm" \
  || { echo "--- ffmpeg config.log (tail)"; tail -n 80 ffbuild/config.log; exit 1; }
make -j"$JOBS" ffmpeg >/dev/null

"$TC/bin/llvm-strip" -o "$OUT/libffmpeg.so" ffmpeg
chmod 755 "$OUT/libffmpeg.so"
echo "$FFMPEG_TAG x264@${X264_SHA:0:8} ndk=$(basename "$NDK") api=$API static" > "$OUT/ffmpeg-build.txt"
ls -la "$OUT"; file "$OUT/libffmpeg.so" || true
rm -rf "$WORK"
echo "== ffmpeg for Android built"
