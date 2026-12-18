# Embedded by the desktop host. Only the host can activate a completed staging directory.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$message = '从 Python 官网、PyPI 和 Argos 下载约 107 MB，安装到当前用户目录。选区只在本机翻译。'
if ([System.Windows.Forms.MessageBox]::Show($message, '下载英中离线包？', 'OKCancel', 'Question', 'Button2') -ne 'OK') {
    exit 2
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$stage = $env:REFSHELF_STAGE
$archive = Join-Path $stage 'download.zip'
$client = [Net.WebClient]::new()
function Expand-VerifiedPackage($url, $sha) {
    $client.DownloadFile($url, $archive)
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $sha) { exit 3 }
    [IO.Compression.ZipFile]::ExtractToDirectory($archive, $stage)
    [IO.File]::Delete($archive)
}

Expand-VerifiedPackage 'https://www.python.org/ftp/python/3.13.17/python-3.13.17-embed-amd64.zip' '9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38'
Expand-VerifiedPackage 'https://files.pythonhosted.org/packages/3e/04/62a3d7fc86f357353e3ff3e63ba22cca380a8fc3c957c912f34aff066bee/ctranslate2-4.9.4-cp313-cp313-win_amd64.whl' '82be3083f6f54d4c6d1facdb74438e5beb2b15898a5ccff5c8d4269e3515020f'
Expand-VerifiedPackage 'https://files.pythonhosted.org/packages/a3/39/41b3c56beb8ced46bfb346a638ca588741fcd10b6e1143d9143787e1c66d/sentencepiece-0.2.3-cp313-cp313-win_amd64.whl' '84e9def430ca8cc848b84adb304ffb77bff151cfc7dc66eb881f0385258f536b'
Expand-VerifiedPackage 'https://argos-net.com/v1/translate-en_zh-1_9.argosmodel' '433e7c4f034d87fbe2353161e05f18646d7999452f801a4e1f0378522b9850ab'

# CTranslate2 also needs the MSVC runtime already included in the SentencePiece wheel.
Copy-Item -LiteralPath (Join-Path $stage 'sentencepiece.libs\msvcp140-a4c2229bdc2a2a630acdc095b4d86008.dll') -Destination (Join-Path $stage 'msvcp140.dll')
exit 0
