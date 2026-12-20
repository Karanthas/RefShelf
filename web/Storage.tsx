import { useEffect, useRef, useState } from 'react'
import { Button, Checkbox, Dialog, Glass, Modal, Spinner, Switch } from 'glisse'
import { version } from '../package.json'
import { Icon } from './Icons'
import type {DAV} from './webdav'
import SyncLibrary from './SyncLibrary'
import { call, copy, isNative, isPreview, type Library, type StorageInfo } from './native'
import logo from './refshelf.png'

export type StorageAction = 'newLibrary' | 'openLibrary' | 'retryLibrary' | 'migrateLibrary' | 'restore' |
  'showLibrary' | 'showBackup' | 'showPrevious' | 'backup'

export default function Storage({lib, refresh, info, open, busy, notice, notify, close, act, run, editing, dav}: {
  dav: DAV
  lib: Library
  refresh: () => Promise<Library>
  info: StorageInfo
  open: boolean
  busy: string
  notice: string
  run: (label: string, action: () => Promise<void>) => Promise<void>
  editing: () => boolean
  notify: (message: string) => void
  close: () => void
  act: (op: StorageAction, useDefault?: boolean) => void
}) {
  const ready = info.status === 'ready'
  const first = info.status === 'first'
  const path = first ? info.defaultPath : info.path
  const [confirm, setConfirm] = useState(false)
  const [size, setSize] = useState('')
  const [research, setResearch] = useState<boolean>()
  const canResearch = isNative && !isPreview && lib.agentEnabled
  const [update, setUpdate] = useState('')
  const [libraries, setLibraries] = useState<string[]>()
  const [selected, setSelected] = useState<string[]>([])
  const [failure, setFailure] = useState('')
  const automatic = useRef(true)
  useEffect(() => {
    if (!isNative || isPreview) return
    // A slow startup check must not interrupt editing or supersede a manual choice.
    call<{version:string|null}>('checkUpdate',{automatic:true}).then(result=>{
      if (result.version && automatic.current && !document.querySelector('dialog[open], .reader, .details, .toast, .storage-status, :focus:is(input, textarea)'))
        setUpdate(result.version)
    }).catch(()=>{})
    return ()=>{automatic.current=false}
  }, [])
  useEffect(() => {
    if (!open || !ready || !isNative) return
    let live = true
    setSize('')
    if (canResearch) {
      setResearch(undefined)
      call<boolean>('researchEnabled').then(value => { if (live) setResearch(value) })
        .catch(() => { if (live) notify('无法读取研究设置') })
    }
    call<number>('storageSize').then(bytes => {
      if (!live) return
      const unit = bytes >= 2**30 ? 'GB' : bytes >= 2**20 ? 'MB' : 'KB'
      setSize((bytes / {GB:2**30, MB:2**20, KB:1024}[unit]).toFixed(1) + ' ' + unit)
    }).catch(() => {})
    return () => { live = false }
  }, [open, ready, path, canResearch, notify])

  function check() {
    automatic.current=false
    void run('正在检查更新',async()=>{
      notify('')
      setFailure('')
      const result=await call<{version:string|null}>('checkUpdate',{automatic:false})
      if (result.version) setUpdate(result.version)
      else notify('已是最新版本')
    })
  }
  function uninstall() {
    automatic.current=false
    void run('正在查找已知文献库',async()=>{
      notify('')
      setFailure('')
      setSelected([])
      setLibraries(await call<string[]>('uninstallLibraries'))
    })
  }
  function proceed(op:'installUpdate'|'uninstallApp'|'skipUpdate') {
    const label = op==='installUpdate'?'正在下载并校验安装包':op==='uninstallApp'?'正在准备卸载':'正在保存'
    void run(label,async()=>{
      setFailure('')
      if (op!=='skipUpdate' && editing()) return setFailure('请先完成当前编辑')
      try {
        await call<boolean>(op,op==='uninstallApp'?{libraries:selected}:{version:update})
        setUpdate('')
        setLibraries(undefined)
      } catch (error) {
        setFailure(error instanceof Error ? error.message : String(error))
      }
    })
  }

  const status = (busy || notice) && <div className="storage-status" role="status">
    {busy && <Spinner size="sm"/>}{busy || notice}
  </div>
  const feedback = failure ? <p className="storage-error" role="alert">{failure}</p> : busy && status
  const maintenance = !isPreview && <div className="app-actions">
    <small>RefShelf {version}</small>
    <Button size="sm" icon={<Icon name="restore" size={15}/>} disabled={!!busy} onClick={check}>检查更新</Button>
    <Button size="sm" icon={<Icon name="trash" size={15}/>} disabled={!!busy} onClick={uninstall}>卸载…</Button>
  </div>
  const prompt = update ? <Dialog open className="maintenance-dialog" title={`发现新版本 v${update}`}
    description={`当前为 v${version}。校验通过后将退出应用并打开安装器。`}
    dismissible={!busy} onOpenChange={v=>{if(!v && !busy)setUpdate('')}} actions={<>
      <Button disabled={!!busy} onClick={()=>setUpdate('')}>暂不更新</Button>
      <Button disabled={!!busy} onClick={()=>proceed('skipUpdate')}>跳过此版本</Button>
      <Button disabled={!!busy} variant="filled" onClick={()=>proceed('installUpdate')}>直接更新</Button>
    </>}>{feedback}</Dialog> : libraries && <Dialog open className="maintenance-dialog" title="卸载 RefShelf"
    description={libraries.length ? '勾选要一并移除的文献库。独立备份和导入原件会保留。' : '未找到可移除的文献库。所有数据都会保留。'}
    dismissible={!busy} onOpenChange={v=>{if(!v && !busy)setLibraries(undefined)}} actions={<>
      <Button disabled={!!busy} onClick={()=>setLibraries(undefined)}>取消</Button>
      <Button disabled={!!busy} destructive onClick={()=>proceed('uninstallApp')}>
        {selected.length ? `卸载并移除 ${selected.length} 个库` : '仅卸载软件'}</Button>
    </>}>
    {!!libraries.length && <div className="uninstall-libraries">
      {libraries.map(root=><label key={root}>
        <Checkbox disabled={!!busy} checked={selected.includes(root)}
          onCheckedChange={on=>setSelected(old=>on?[...old,root]:old.filter(p=>p!==root))}/>
        <span>{root}{root===info.path && <small>当前库</small>}</span>
      </label>)}
    </div>}
    {feedback}
  </Dialog>
  if (ready && !open) return prompt || null
  if (!ready) return <><main className="library-start">
    <Glass variant="regular" className="start-panel">
      <img alt="RefShelf" src={logo}/>
      <h1>{first ? '选择文献库' : '文献库不可用'}</h1>
      {path && <p className="storage-path">{path}</p>}
      {!first && <p className="storage-error">{info.error}</p>}
      {!isPreview && <div className="start-actions">
        <Button size="lg" variant="filled" disabled={!!busy} icon={<Icon name={first?'database':'restore'}/>}
          onClick={()=>first ? act('newLibrary',true) : act('retryLibrary')}>{first?'使用默认位置':'重试'}</Button>
        <Button size="lg" disabled={!!busy} icon={<Icon name={first?'plus':'folder'}/>}
          onClick={()=>act(first?'newLibrary':'openLibrary')}>{first?'选择其他位置新建':'重新定位'}</Button>
        <Button size="lg" disabled={!!busy} icon={<Icon name={first?'folder':'database'}/>}
          onClick={()=>act(first?'openLibrary':'restore')}>{first?'打开已有库':'从备份恢复副本'}</Button>
      </div>}
      {maintenance}
      {!prompt && status}
    </Glass>
  </main>{prompt}</>

  return <><Modal open title="设置" className="storage-dialog" dismissible={!busy} closeButton={!busy}
    onOpenChange={open=>{if(!open && !busy) close()}}>
    <div className="storage-panel">
      <section className="storage-current">
        <div className="storage-name">
          <Icon name="database" size={22}/><strong>{info.name}</strong><small>{size}</small>
        </div>
        <div className="storage-location">
          <span className="storage-path">{path}</span>
          {path && <Button aria-label="复制路径" title="复制路径" icon={<Icon name="copy"/>} disabled={!!busy}
            onClick={()=>copy(path).then(()=>notify('已复制路径')).catch(()=>notify('无法复制，请选中路径手动复制'))}/>}
        </div>
        <div className="storage-actions">
          <Button icon={<Icon name="folder"/>} disabled={!!busy || isPreview} onClick={()=>act('showLibrary')}>打开文件夹</Button>
          <Button variant="filled" icon={<Icon name="move"/>} disabled={!!busy || isPreview} onClick={()=>act('migrateLibrary')}>迁移当前库…</Button>
        </div>
        {isNative && !isPreview && lib.libraryID && <SyncLibrary key={lib.libraryID} lib={lib} refresh={refresh}
          busy={!!busy} editing={editing} dav={dav} run={run} notify={notify}/>}
        {info.previousPath && <button className="storage-previous" title={info.previousPath} disabled={!!busy || isPreview} onClick={()=>act('showPrevious')}>
          <Icon name="open" size={15}/>打开原目录</button>}
      </section>
      <section>
        <h3>文献库</h3>
        <div className="storage-actions">
          <Button icon={<Icon name="plus"/>} disabled={!!busy || isPreview} onClick={()=>setConfirm(true)}>新建空库</Button>
          <Button icon={<Icon name="folder"/>} disabled={!!busy || isPreview} onClick={()=>act('openLibrary')}>打开已有库</Button>
        </div>
      </section>
      <section>
        <h3>备份与恢复
          {info.backupPath && <button className="storage-previous" title={info.backupPath} disabled={!!busy || isPreview} onClick={()=>act('showBackup')}>
            <Icon name="open" size={14}/>定位最近备份</button>}
        </h3>
        <div className="storage-actions">
          <Button icon={<Icon name="database"/>} disabled={!!busy || isPreview} onClick={()=>act('backup')}>备份文献库</Button>
          <Button icon={<Icon name="restore"/>} disabled={!!busy || isPreview} onClick={()=>act('restore')}>从备份恢复副本</Button>
        </div>
      </section>
      {canResearch && <label className="research-setting storage-name" title="仅检索本次授权的项目原文">
        <Icon name="search" size={20}/><strong>跨论文查证</strong><small>本机 Agent</small>
        <Switch aria-label="跨论文查证" disabled={!!busy || research === undefined} checked={research ?? false}
          onCheckedChange={enabled => run('', async () => {
            setResearch(await call<boolean>('researchEnabled', {enabled}))
          })}/>
      </label>}
      {maintenance}
      {!prompt && status}
    </div>
    <Dialog open={confirm} onOpenChange={setConfirm} title="新建空库？"
      description="创建一个空白文献库，原库和论文保留在原位置。" actions={<>
        <Button onClick={()=>setConfirm(false)}>取消</Button>
        <Button variant="filled" onClick={()=>{setConfirm(false);act('newLibrary')}}>选择位置…</Button>
      </>}/>
  </Modal>{prompt}</>
}
