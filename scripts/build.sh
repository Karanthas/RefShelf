#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
app="build/RefShelf.app"
out="$app/Contents"
mkdir -p "$out/MacOS" "$out/Resources" build/cache
cp mac/Info.plist "$out/Info.plist"
cp mac/RefShelf.icns mac/Word.applescript INSTALL.txt "$out/Resources/"
mkdir -p "$out/Resources/Licenses"
for lib in glisse react react-dom scheduler pdfjs-dist; do
  cp "node_modules/$lib/LICENSE" "$out/Resources/Licenses/$lib.txt"
done
# Only replace generated assets from this build.
for dir in cmaps standard_fonts wasm; do
  ditto "node_modules/pdfjs-dist/$dir" "dist/$dir"
done
rsync -a --delete dist/ "$out/Resources/web/"
sources=()
if [[ "${REFSHELF_AGENT:-1}" == 0 ]]; then
  sources+=(-D DESKTOP_ONLY)
  for file in mac/*.swift; do
    case "$file" in mac/Agent.swift|mac/AgentChanges.swift|mac/Research.swift|mac/Transport.swift) continue ;; esac
    sources+=("$file")
  done
else
  sources=(mac/*.swift)
fi
swiftc -swift-version 5 -target "$(uname -m)-apple-macos26.0" -module-cache-path build/cache -O -o "$out/MacOS/RefShelf" "${sources[@]}"
codesign --force --sign - "$app"
echo "$PWD/$app"
