import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { windowsWeb } from './windows-web.mjs'

const native = process.platform === 'win32'
const target = native ? 'x86_64-pc-windows-msvc' : 'x86_64-pc-windows-gnu'
const seven = process.env.SEVEN_ZIP || (native ? '7z' : '7zz')
const read = file => readFileSync(file, 'utf8')
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const run = (bin, args, cwd) => execFileSync(bin, args, { cwd, stdio: 'inherit' })
const version = JSON.parse(read('package.json')).version
const name = 'RefShelf-' + version + '-Windows-x64'
const release = resolve('build/release/v' + version + '-windows-native')
const preview = process.argv[2] === '--preview'
if (preview && (!native || process.argv[3] !== '--library-copy' || process.argv.length !== 5))
  throw new Error('On Windows use npm run preview:windows -- --library-copy <backup>')
if (!preview && existsSync(release)) throw new Error('Release already exists at ' + release)
const manifest = ['--locked', '--manifest-path', 'windows/rust/Cargo.toml']
const agentEnabled = process.env.REFSHELF_AGENT !== '0'
if (!agentEnabled) manifest.push('--no-default-features')
run('cargo', ['build', ...manifest, '--bins', '--release', '--target', target])
mkdirSync('build/release', { recursive:true })
const work = mkdtempSync(resolve('build/release/.native-'))
const app = join(work,'RefShelf')
const downloads = join(work,'downloads')
const copy = (source, relative) => cpSync(source, join(app,relative), { recursive:true })
const cache = resolve('build/cache')
mkdirSync(cache, { recursive:true })

function assets() {
  const engineDir = 'build/win-native/engines'
  if (!existsSync(engineDir)) run('bash', ['scripts/windows-pdf-assets.sh', engineDir])
  for (const entry of read('scripts/windows-engines.sha256').trim().split(/\r?\n/)) {
    const [expected,file] = entry.split('  ')
    const source = join(engineDir, file)
    if (sha(source) !== expected) throw new Error('SHA-256 mismatch for ' + file)
    copy(source,file)
  }
  copy(join(engineDir,'licenses'),'licenses')
  copy(join(engineDir,'ENGINE-SOURCES.txt'),'ENGINE-SOURCES.txt')
  const sdk = '1.0.3537.50'
  const archive = join(cache, 'webview2-' + sdk + '.zip')
  if (!existsSync(archive)) {
    const url = 'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/' + sdk + '/microsoft.web.webview2.' + sdk + '.nupkg'
    run('curl', ['--fail','--location','--proto','=https',url,'-o',join(work,'sdk.zip')])
    renameSync(join(work,'sdk.zip'),archive)
  }
  if (sha(archive) !== '5ea526bbd728adda0da4d31219267e96460494a427e4894c4e09d9f320f4b9aa')
    throw new Error('Unexpected WebView2 SDK archive')
  run(seven, ['e','-bso0','-y',archive,'build/native/x64/WebView2Loader.dll','LICENSE.txt','NOTICE.txt','-o'+work])
  copy(join(work,'WebView2Loader.dll'),'WebView2Loader.dll')
  for (const file of ['LICENSE.txt','NOTICE.txt']) copy(join(work,file),'licenses/webview2/'+file)
}

function licenses() {
  for (const lib of ['glisse','react','react-dom','scheduler','pdfjs-dist'])
    copy('node_modules/'+lib+'/LICENSE','licenses/'+lib+'.txt')
  const meta = JSON.parse(execFileSync('cargo',['metadata',...manifest,'--format-version','1','--filter-platform',target],{maxBuffer:16*1024*1024}))
  for (const pkg of meta.packages.filter(p=>p.source)) {
    const dir = dirname(pkg.manifest_path)
    for (const file of readdirSync(dir).filter(f=>/^(licen[sc]e|copying|notice)/i.test(f)))
      copy(join(dir,file),'licenses/rust/'+pkg.name+'-'+pkg.version+'/'+file)
  }
}

function packageApp() {
  mkdirSync(downloads)
  cpSync('INSTALL.txt',join(downloads,'INSTALL.txt'))
  const files = readdirSync(app,{recursive:true,withFileTypes:true}).map(entry=>({
    dir:entry.isDirectory(), path:join(entry.parentPath,entry.name).slice(app.length+1).replaceAll('/','\\')
  }))
  // Generate explicit, bottom-up uninstall instructions. Never remove a user directory recursively.
  const remove = join(work,'remove.nsh')
  writeFileSync(remove,files.sort((a,b)=>b.path.length-a.path.length)
    .map(f=>(f.dir?'RMDir':'Delete')+' "$INSTDIR\\'+f.path+'"').join('\n')+'\n')
  const installer = join(downloads,name+'.exe')
  const flag = native ? '/' : '-'
  run('makensis',[flag+'V2',flag+'INPUTCHARSET','UTF8',flag+'DAPP='+app,flag+'DVERSION='+version,
    flag+'DOUTPUT='+installer,flag+'DREMOVE_FILES='+remove,...(agentEnabled ? [] : [flag+'DDESKTOP_ONLY']),'windows/installer.nsi'])
  // Only the ZIP needs a manifest. The installed copy has its own NSIS uninstaller.
  const portableFiles = files.filter(f=>!f.dir).map(f=>[f.path,sha(join(app,...f.path.split('\\')))])
  writeFileSync(join(app,'.refshelf-portable.json'),JSON.stringify({version, agentEnabled, files:Object.fromEntries(portableFiles)}))
  const connector = 'RefShelf-Connector-'+JSON.parse(read('extension/manifest.json')).version+'.zip'
  run(seven,['a','-bso0','-tzip',join(downloads,name+'.zip'),basename(app)],work)
  run(seven,['a','-bso0','-tzip',join(downloads,connector),...['manifest.json','popup.js','popup.html','popup.css','refshelf.png'].map(f=>'extension/'+f)])
  for (const file of [name+'.zip',connector]) run(seven,['t','-bso0',join(downloads,file)])
  const sums = readdirSync(downloads).sort().map(f=>sha(join(downloads,f))+'  '+f)
  writeFileSync(join(downloads,'SHA256SUMS.txt'),sums.join('\n')+'\n')
  renameSync(downloads,release)
  console.log(release)
}

try {
  for (const binary of agentEnabled ? ['RefShelf.exe','refshelf-agent.exe'] : ['RefShelf.exe'])
    copy(join('windows/rust/target',target,'release',binary),binary)
  copy('windows/RefShelf.ico','RefShelf.ico')
  copy('INSTALL.txt','INSTALL.txt')
  for (const file of ['shell.ps1','word.ps1','translate.py']) copy('windows/'+file,'windows/'+file)
  if (agentEnabled) copy('windows/approval.ps1','windows/approval.ps1')
  windowsWeb(join(app,'web'))
  assets()
  if (preview) run(join(app,'RefShelf.exe'),process.argv.slice(3))
  else { licenses(); packageApp() }
} finally {
  rmSync(work,{recursive:true,force:true})
}
