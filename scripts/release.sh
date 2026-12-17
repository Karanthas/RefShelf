#!/bin/bash
# Package one build twice and check that both downloads contain the same app.
set -euo pipefail
cd "$(dirname "$0")/.."
app="build/RefShelf.app"
plist="$app/Contents/Info.plist"
version=$(plutil -extract CFBundleShortVersionString raw "$plist")
minimum=$(plutil -extract LSMinimumSystemVersion raw "$plist")
identifier=$(plutil -extract CFBundleIdentifier raw "$plist")
arch=$(lipo -archs "$app/Contents/MacOS/RefShelf")
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$arch" == arm64 ]] || { echo 'Expected a versioned arm64 build.' >&2; exit 1; }
name="RefShelf-$version-macOS-$arch"
out="build/release/v$version"
[[ ! -e "$out" ]] || { echo "Release already exists at $out" >&2; exit 1; }
mkdir -p build/release
work=$(mktemp -d build/release/.pack.XXXXXX)
trap 'rm -rf "$work"' EXIT
mkdir "$work/downloads"
cp INSTALL.txt "$work/downloads/"
connector="RefShelf-Connector-$(plutil -extract version raw extension/manifest.json).zip"
node --check extension/popup.js
ditto -c -k --norsrc --keepParent extension "$work/downloads/$connector"
unzip -tq "$work/downloads/$connector"
ditto -c -k --norsrc --keepParent "$app" "$work/downloads/$name.zip"
ditto -x -k "$work/downloads/$name.zip" "$work/root"
pkgbuild --analyze --root "$work/root" "$work/components.plist"
plutil -replace 0.BundleIsRelocatable -bool NO "$work/components.plist"
plutil -replace 0.BundleOverwriteAction -string upgrade "$work/components.plist"
pkgbuild --root "$work/root" --component-plist "$work/components.plist" --identifier "$identifier.pkg" \
  --version "$version" --install-location /Applications --ownership recommended "$work/RefShelf.pkg"
plutil -create xml1 "$work/requirements.plist"
plutil -insert os -json "[\"$minimum\"]" "$work/requirements.plist"
plutil -insert arch -json "[\"$arch\"]" "$work/requirements.plist"
productbuild --synthesize --product "$work/requirements.plist" --package "$work/RefShelf.pkg" "$work/Distribution.xml"
sed -i '' '/<installer-gui-script /a\
    <title>RefShelf</title>
' "$work/Distribution.xml"
productbuild --distribution "$work/Distribution.xml" --package-path "$work" "$work/downloads/$name.pkg"
pkgutil --expand-full "$work/downloads/$name.pkg" "$work/expanded"
payload="$work/expanded/RefShelf.pkg/Payload"
grep -q 'install-location="/Applications"' "$work/expanded/RefShelf.pkg/PackageInfo"
codesign --verify --deep --strict "$payload/RefShelf.app"
diff -qr "$work/root" "$payload"
(cd "$work/downloads" && shasum -a 256 "$name.pkg" "$name.zip" "$connector" INSTALL.txt > SHA256SUMS.txt && shasum -a 256 -c SHA256SUMS.txt)
mv "$work/downloads" "$out"
echo "$PWD/$out"
