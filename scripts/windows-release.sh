#!/bin/bash
# Cross-package the existing desktop bundle on macOS. No installation on the build machine.
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(node -p "require('./package.json').version")
node_version=24.16.0
node_sum=edaca9bd58ec8e92037dac4e877d52f6b8f430b81c18b57e264b4e2fb111cd56
runtime=node-v$node_version-win-x64
name=RefShelf-$version-Windows-x64
out="$PWD/build/release/v$version-windows"
[[ ! -e "$out" ]] || { echo "Release already exists at $out" >&2; exit 1; }
command -v makensis >/dev/null || { echo 'This packaging step needs makensis.' >&2; exit 1; }
mkdir -p build/release build/cache
work=$(mktemp -d "$PWD/build/release/.windows.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
app="$work/RefShelf"
mkdir -p "$app/windows" "$app/web" "$app/Licenses" "$app/node_modules/pdfjs-dist/legacy/build" \
  "$app/node_modules/@napi-rs" "$work/downloads"
printf '{"private":true,"type":"module","version":"%s"}\n' "$version" > "$app/package.json"
cp INSTALL.txt "$app/"
cp INSTALL.txt "$work/downloads/"
archive="$PWD/build/cache/$runtime.zip"
if [[ ! -f "$archive" ]]; then
  curl --fail --location --proto '=https' "https://nodejs.org/dist/v$node_version/$runtime.zip" --output "$work/node.zip"
  echo "$node_sum  $work/node.zip" | shasum -a 256 -c -
  mv "$work/node.zip" "$archive"
fi
echo "$node_sum  $archive" | shasum -a 256 -c -
unzip -p "$archive" "$runtime/node.exe" > "$app/node.exe"
unzip -p "$archive" "$runtime/LICENSE" > "$app/Licenses/node.txt"
for lib in glisse react react-dom scheduler pdfjs-dist; do
  cp "node_modules/$lib/LICENSE" "$app/Licenses/$lib.txt"
done
cp node_modules/@napi-rs/canvas/LICENSE "$app/Licenses/napi-rs-canvas.txt"
for f in windows/host.mjs windows/store.mjs windows/bridge.js windows/system.mjs \
         windows/references.mjs windows/lookup.mjs windows/cli.mjs windows/agent.mjs \
         windows/indexer.mjs windows/pdf.ts windows/project-bib.mjs; do
  node --check "$f"
  cp "$f" "$app/windows/"
done
cp windows/shell.ps1 windows/approval.ps1 windows/word.ps1 "$app/windows/"
ditto --norsrc dist "$app/web"
for dir in cmaps standard_fonts wasm; do
  ditto --norsrc "node_modules/pdfjs-dist/$dir" "$app/web/$dir"
done
cp node_modules/pdfjs-dist/package.json "$app/node_modules/pdfjs-dist/"
cp node_modules/pdfjs-dist/legacy/build/pdf.mjs node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs \
  "$app/node_modules/pdfjs-dist/legacy/build/"
ditto --norsrc node_modules/@napi-rs/canvas "$app/node_modules/@napi-rs/canvas"

read -r canvas_version canvas_url canvas_integrity < <(node -e '
  const entry = require("./package-lock.json").packages["node_modules/@napi-rs/canvas-win32-x64-msvc"]
  if (!entry?.version || !entry.resolved || !entry.integrity?.startsWith("sha512-")) process.exit(1)
  process.stdout.write([entry.version, entry.resolved, entry.integrity].join(" ") + "\n")
')
canvas_archive="$PWD/build/cache/canvas-win32-x64-msvc-$canvas_version.tgz"
canvas_input="$canvas_archive"
if [[ ! -f "$canvas_archive" ]]; then
  curl --fail --location --proto '=https' "$canvas_url" --output "$work/canvas.tgz"
  canvas_input="$work/canvas.tgz"
fi
node - "$canvas_input" "$canvas_integrity" <<'NODE'
const {createHash} = require('node:crypto')
const {readFileSync} = require('node:fs')
const [archive, integrity] = process.argv.slice(2)
const actual = 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64')
if (actual !== integrity) throw new Error('Windows canvas archive integrity mismatch')
NODE
if [[ "$canvas_input" != "$canvas_archive" ]]; then
  mv "$canvas_input" "$canvas_archive"
fi
canvas_target="$app/node_modules/@napi-rs/canvas-win32-x64-msvc"
mkdir -p "$canvas_target"
tar -xzf "$canvas_archive" --strip-components=1 -C "$canvas_target"
[[ -s "$canvas_target/icudtl.dat" ]]
file "$canvas_target/skia.win32-x64-msvc.node" | grep -F 'PE32+' | grep -i 'x86-64'
sips -s format ico web/refshelf.png --out "$app/RefShelf.ico" >/dev/null
makensis -V2 -INPUTCHARSET UTF8 "-DAPP=$app" "-DVERSION=$version" windows/launcher.nsi
# Delete only files distributed by this version. Never recursively delete a user's directory.
(cd "$app" && find . -depth -mindepth 1 | while IFS= read -r entry; do
  op=Delete; [[ ! -d "$entry" ]] || op=RMDir
  printf '%s "$INSTDIR\\%s"\n' "$op" "$(printf '%s' "${entry#./}" | tr / '\\')"
done) > "$work/remove.nsh"
installer="$work/downloads/$name.exe"
makensis -V2 -INPUTCHARSET UTF8 "-DAPP=$app" "-DVERSION=$version" "-DOUTPUT=$installer" "-DREMOVE_FILES=$work/remove.nsh" windows/installer.nsi
file "$app/node.exe" | grep -F 'PE32+' | grep -i 'x86-64'
for exe in "$app/RefShelf.exe" "$installer"; do file "$exe" | grep 'PE32 executable (GUI)'; done
(cd "$work" && zip -q -X -r "downloads/$name.zip" RefShelf)
connector="RefShelf-Connector-$(plutil -extract version raw extension/manifest.json).zip"
node --check extension/popup.js
zip -q -X "$work/downloads/$connector" extension/manifest.json extension/popup.js extension/popup.html extension/refshelf.png extension/popup.css
(cd "$work/downloads"
  unzip -tq "$connector"
  unzip -tq "$name.zip"
  shasum -a 256 "$name.exe" "$name.zip" "$connector" INSTALL.txt > SHA256SUMS.txt
  shasum -a 256 -c SHA256SUMS.txt
)
mv "$work/downloads" "$out"
echo "$out"
