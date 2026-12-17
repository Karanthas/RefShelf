#!/bin/sh
set -eu

out=${1:-build/win-native/engines}
case "/$out/" in
  */engines/) ;;
  *) echo "Output must be a directory named engines." >&2; exit 1 ;;
esac
seven_zip=${SEVEN_ZIP:-}
if [ -z "$seven_zip" ]; then
  seven_zip=$(command -v 7zz || command -v 7z || true)
fi
if [ -z "$seven_zip" ]; then
  echo "7-Zip is required (set SEVEN_ZIP or install 7zz)." >&2
  exit 1
fi

pdfium_url=https://github.com/bblanchon/pdfium-binaries/releases/download/chromium%2F8206/pdfium-win-x64.tgz
pdfium_sha=6b24b1d1247e2471ef90042546ec8500bffc3d6948b03c367bc148e87dd45489
pdfium_dll_sha=6cf559f7cfc9b780802a2416494b3b3043f67be8e09b08037a3b35e6a7002f8b
tesseract_url=https://digi.bib.uni-mannheim.de/tesseract/tesseract-ocr-w64-setup-5.4.0.20240606.exe
tesseract_sha=c885fff6998e0608ba4bb8ab51436e1c6775c2bafc2559a19b423e18678b60c9
tesseract_exe_sha=babb405f4366b480d02cd8ff2bac8d497170f6c1711ce6f3d5d8bf0fb7fa6ed9
eng_url=https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/923915d4ced2a7235221788285785a29c4a42d4a/eng.traineddata
eng_sha=7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2
chi_url=https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/923915d4ced2a7235221788285785a29c4a42d4a/chi_sim.traineddata
chi_sha=486251aa9fd3e972b6b99ae100a0df3eba0fc54b5f8ab5acb696252fb773026a
jbig_url=https://www.cl.cam.ac.uk/~mgk25/jbigkit/download/jbigkit-2.1.tar.gz
jbig_sha=de7106b6bfaf495d6865c7dd7ac6ca1381bd12e0d81405ea81e7f2167263d932

temporary=$(mktemp -d "${TMPDIR:-/tmp}/refshelf-engines.XXXXXX")
trap 'rm -rf "$temporary"' EXIT INT TERM
curl -fsSL "$pdfium_url" -o "$temporary/pdfium.tgz"
curl -fsSL "$tesseract_url" -o "$temporary/tesseract.exe"
curl -fsSL "$eng_url" -o "$temporary/eng.traineddata"
curl -fsSL "$chi_url" -o "$temporary/chi_sim.traineddata"
curl -fsSL "$jbig_url" -o "$temporary/jbigkit-2.1.tar.gz"

hash() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  else
    shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}
check() {
  actual=$(hash "$1")
  [ "$actual" = "$2" ] || { echo "SHA-256 mismatch: $1" >&2; exit 1; }
}
check "$temporary/pdfium.tgz" "$pdfium_sha"
check "$temporary/tesseract.exe" "$tesseract_sha"
check "$temporary/eng.traineddata" "$eng_sha"
check "$temporary/chi_sim.traineddata" "$chi_sha"
check "$temporary/jbigkit-2.1.tar.gz" "$jbig_sha"

mkdir -p "$temporary/pdfium" "$temporary/tesseract"
tar -xzf "$temporary/pdfium.tgz" -C "$temporary/pdfium"
"$seven_zip" x -y "-o$temporary/tesseract" "$temporary/tesseract.exe" >/dev/null
check "$temporary/tesseract/tesseract.exe" "$tesseract_exe_sha"

[ ! -e "$out" ] || { echo "Output already exists: $out" >&2; exit 1; }
mkdir -p "$out/tessdata" "$out/licenses/pdfium" "$out/licenses/tesseract/source"
cp "$temporary/pdfium/bin/pdfium.dll" "$out/pdfium.dll"
check "$out/pdfium.dll" "$pdfium_dll_sha"
cp "$temporary/pdfium/LICENSE" "$out/licenses/pdfium/LICENSE"
cp -R "$temporary/pdfium/licenses/." "$out/licenses/pdfium/"
cp "$temporary/tesseract/doc/LICENSE" "$out/licenses/tesseract/LICENSE"
cp "$temporary/tesseract/doc/README.md" "$out/licenses/tesseract/README.md"
cp "$temporary/eng.traineddata" "$out/tessdata/eng.traineddata"
cp "$temporary/chi_sim.traineddata" "$out/tessdata/chi_sim.traineddata"
cp "$temporary/jbigkit-2.1.tar.gz" "$out/licenses/tesseract/source/jbigkit-2.1.tar.gz"

license() {
  curl -fsSL "$2" -o "$out/licenses/tesseract/$1"
}
license libarchive.txt https://raw.githubusercontent.com/libarchive/libarchive/master/COPYING
license blake2.txt https://raw.githubusercontent.com/BLAKE2/BLAKE2/master/COPYING
license bzip2.txt https://raw.githubusercontent.com/Distrotech/bzip2/master/LICENSE
license openssl.txt https://raw.githubusercontent.com/openssl/openssl/openssl-3.0/LICENSE.txt
license libdeflate.txt https://raw.githubusercontent.com/ebiggers/libdeflate/master/COPYING
license expat.txt https://raw.githubusercontent.com/libexpat/libexpat/master/COPYING
license gcc-runtime.txt https://raw.githubusercontent.com/gcc-mirror/gcc/master/COPYING.RUNTIME
license giflib.txt https://raw.githubusercontent.com/mirrorer/giflib/master/COPYING
license libiconv.txt https://raw.githubusercontent.com/arthenica/libiconv/master/COPYING.LIB
license jbigkit-gpl2.txt https://raw.githubusercontent.com/nu774/jbigkit/master/COPYING
license libjpeg-turbo.md https://raw.githubusercontent.com/libjpeg-turbo/libjpeg-turbo/main/LICENSE.md
license leptonica.txt https://raw.githubusercontent.com/DanBloomberg/leptonica/master/leptonica-license.txt
license lerc.txt https://raw.githubusercontent.com/Esri/lerc/master/LICENSE
license lz4.txt https://raw.githubusercontent.com/lz4/lz4/dev/LICENSE
license xz.txt https://raw.githubusercontent.com/tukaani-project/xz/master/COPYING
license openjpeg.txt https://raw.githubusercontent.com/uclouvain/openjpeg/master/LICENSE
license libpng.txt https://raw.githubusercontent.com/libpng/libpng/main/LICENSE
license libwebp.txt https://raw.githubusercontent.com/webmproject/libwebp/main/COPYING
license libtiff.md https://raw.githubusercontent.com/libsdl-org/libtiff/master/LICENSE.md
license mingw-w64.txt https://raw.githubusercontent.com/mingw-w64/mingw-w64/master/COPYING
license zstd.txt https://raw.githubusercontent.com/facebook/zstd/dev/LICENSE
license zlib.txt https://raw.githubusercontent.com/madler/zlib/master/LICENSE

for file in \
  tesseract.exe libarchive-13.dll libb2-1.dll libbz2-1.dll libcrypto-3-x64.dll \
  libdeflate.dll libexpat-1.dll libgcc_s_seh-1.dll libgif-7.dll libiconv-2.dll \
  libjbig-0.dll libjpeg-8.dll libleptonica-6.dll libLerc.dll liblz4.dll \
  liblzma-5.dll libopenjp2-7.dll libpng16-16.dll libsharpyuv-0.dll \
  libstdc++-6.dll libtesseract-5.dll libtiff-6.dll libwebp-7.dll \
  libwebpmux-3.dll libwinpthread-1.dll libzstd.dll zlib1.dll
do
  cp "$temporary/tesseract/$file" "$out/$file"
done

cat > "$out/ENGINE-SOURCES.txt" <<EOF
PDFium 161.0.8206.0 (chromium/8206)
$pdfium_url
archive sha256 $pdfium_sha
pdfium.dll sha256 $pdfium_dll_sha

Tesseract 5.4.0.20240606, UB Mannheim Windows x64 build
$tesseract_url
installer sha256 $tesseract_sha
tesseract.exe sha256 $tesseract_exe_sha

English tessdata_fast commit 923915d4ced2a7235221788285785a29c4a42d4a
$eng_url
eng.traineddata sha256 $eng_sha

Simplified Chinese tessdata_fast from the same commit
$chi_url
chi_sim.traineddata sha256 $chi_sha

JBIG-KIT 2.1 corresponding source (GPL-2.0 dependency of libtiff)
$jbig_url
jbigkit-2.1.tar.gz sha256 $jbig_sha

All runtime files are copied unchanged. PDFium notices are under licenses/pdfium;
Tesseract and tessdata use Apache-2.0 under licenses/tesseract.
The OCR dependency license texts are stored by component name in licenses/tesseract.
libjbig-0.dll is GPL-2.0; its exact reported 2.1 source is bundled under
licenses/tesseract/source. LGPL libraries remain replaceable DLLs beside the executable.
EOF

check "$out/tesseract.exe" "$tesseract_exe_sha"
check "$out/tessdata/eng.traineddata" "$eng_sha"
check "$out/tessdata/chi_sim.traineddata" "$chi_sha"
echo "Prepared Windows x64 PDF/OCR assets in $out"
