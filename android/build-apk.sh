#!/usr/bin/env bash
# Build the WebView client APK with only JDK + Android build-tools (no Gradle).
# Usage: ANDROID_SDK=/path/to/sdk JAVA_HOME=/path/to/jdk bash android/build-apk.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/android/app/src/main"
OUT="$ROOT/android/build"
SDK="${ANDROID_SDK:-${ANDROID_HOME:-}}"
JAVA="${JAVA_HOME:-}"

if [ -z "$SDK" ] || [ ! -d "$SDK" ]; then echo "请设置 ANDROID_SDK 指向 Android SDK 目录"; exit 1; fi
if [ -z "$JAVA" ] || [ ! -x "$JAVA/bin/javac" ]; then echo "请设置 JAVA_HOME 指向 JDK 17"; exit 1; fi

BT=$(ls -d "$SDK"/build-tools/* | sort -V | tail -1)
PLATFORM=$(ls -d "$SDK"/platforms/android-3[4-9] 2>/dev/null | sort -V | tail -1)
[ -n "$PLATFORM" ] || PLATFORM=$(ls -d "$SDK"/platforms/* | sort -V | tail -1)
echo "build-tools: $BT"
echo "platform:    $PLATFORM"

mkdir -p "$OUT/classes" "$OUT/dex" "$OUT/unsigned"
# stale class cleanup limited to our own output (avoids broad deletes)
find "$OUT/classes" -name '*.class' -delete 2>/dev/null || true

# 1. Compile Java
"$JAVA/bin/javac" -source 8 -target 8 -encoding UTF-8 \
  -classpath "$PLATFORM/android.jar" -d "$OUT/classes" \
  $(find "$APP/java" -name '*.java')
cp "$PLATFORM/android.jar" "$OUT/classes/"

# Windows tools (d8/apksigner) need JAVA_HOME in native path form.
export JAVA_HOME="$(cygpath -w "$JAVA")"

# 2. Dex (Java 8 bytecode -> DEX)
"$BT/d8.bat" --lib "$PLATFORM/android.jar" --output "$OUT/dex" \
  $(find "$OUT/classes" -name '*.class' ! -name 'module-info.class')

# 3. Package resources + manifest
mkdir -p "$OUT/gen"
"$BT/aapt.exe" package -f -m -M "$APP/AndroidManifest.xml" \
  -I "$PLATFORM/android.jar" -S "$APP/res" \
  -J "$OUT/gen" -F "$OUT/unsigned/arco-unsigned.apk"

# 4. Add classes.dex
cp "$OUT/dex/classes.dex" "$OUT/unsigned/"
(cd "$OUT/unsigned" && "$BT/aapt.exe" add arco-unsigned.apk classes.dex >/dev/null)

# 5. Sign (debug keystore, reproducible)
if [ ! -f "$ROOT/android/debug.keystore" ]; then
  "$JAVA/bin/keytool" -genkeypair -v -keystore "$ROOT/android/debug.keystore" \
    -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass android -keypass android \
    -dname "CN=Android Debug,O=Android,C=US" >/dev/null 2>&1
fi
cp "$OUT/unsigned/arco-unsigned.apk" "$OUT/arco-cloud-slicer.apk"
"$BT/apksigner.bat" sign --ks "$ROOT/android/debug.keystore" \
  --ks-key-alias androiddebugkey --ks-pass pass:android --key-pass pass:android \
  --v1-signing-enabled true --v2-signing-enabled true \
  "$OUT/arco-cloud-slicer.apk"

"$BT/apksigner.bat" verify --print-certs "$OUT/arco-cloud-slicer.apk" | head -6
ls -lh "$OUT/arco-cloud-slicer.apk"
echo "APK: $OUT/arco-cloud-slicer.apk"
