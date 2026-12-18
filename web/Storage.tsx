import { useEffect, useState } from 'react'
import { Button, Dialog, Glass, Modal, Spinner } from 'glisse'
import { Icon } from './Icons'
import { call, copy, isNative, isPreview, type StorageInfo } from './native'
import logo from './refshelf.png'

export type StorageAction = 'newLibrary' | 'openLibrary' | 'retryLibrary' | 'migrateLibrary' | 'restore' |
  'showLibrary' | 'showBackup' | 'showPrevious' | 'backup'

export default function Storage({info, busy, notice, notify, close, act}: {
  info: StorageInfo
  busy: string
  notice: string
  notify: (message: string) => void
  close: () => void
  act: (op: StorageAction, useDefault?: boolean) => void
}) {
  const ready = info.status === 'ready'
  const first = info.status === 'first'
  const path = first ? info.defaultPath : info.path
  const [confirm, setConfirm] = useState(false)
  const [size, setSize] = useState('')
  useEffect(() => {
    if (!ready || !isNative) return
    let live = true
    setSize('')
    call<number>('storageSize').then(bytes => {
      if (!live) return
      const unit = bytes >= 2**30 ? 'GB' : bytes >= 2**20 ? 'MB' : 'KB'
      setSize((bytes / {GB:2**30, MB:2**20, KB:1024}[unit]).toFixed(1) + ' ' + unit)
    }).catch(() => {})
    return () => { live = false }
  }, [ready, path])

  const status = (busy || notice) && <div className="storage-status" role="status">
    {busy && <Spinner size="sm"/>}{busy || notice}
  </div>
  if (!ready) return <main className="library-start">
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
      {status}
    </Glass>
  </main>

  return <Modal open title="存储管理" className="storage-dialog" dismissible={!busy} closeButton={!busy}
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
      {status}
    </div>
    <Dialog open={confirm} onOpenChange={setConfirm} title="新建空库？"
      description="创建一个空白文献库，原库和论文保留在原位置。" actions={<>
        <Button onClick={()=>setConfirm(false)}>取消</Button>
        <Button variant="filled" onClick={()=>{setConfirm(false);act('newLibrary')}}>选择位置…</Button>
      </>}/>
  </Modal>
}
