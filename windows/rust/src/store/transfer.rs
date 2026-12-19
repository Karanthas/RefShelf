use super::*;
use std::io::{Read, Seek, SeekFrom};

const CHUNK: usize = 4 * 1024 * 1024;
const MANIFEST_LIMIT: u64 = 8192;

#[derive(Default)]
pub(super) struct Jobs {
    items: BTreeMap<String, Job>,
    completed: BTreeMap<String, Job>,
    blocked: Vec<String>,
    receiving: bool,
    root_id: FileId,
    same_volume: bool,
}

struct Job {
    key: String,
    hash: String,
    pages: i64,
    upload: bool,
    size: usize,
    chunks: Vec<String>,
    missing: BTreeSet<usize>,
}

fn free_space(path: &Path) -> Option<u64> {
    #[cfg(windows)]
    return crate::system::free_space(path).ok();
    #[cfg(not(windows))]
    {
        let _ = path;
        None
    }
}

// Never treat a broken link as a missing file or remove an unreadable file.
fn exists(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

fn matches_file(path: &Path, size: usize, hash: &str) -> Result<bool> {
    if !exists(path)? {
        return Ok(false);
    }
    let (file, _) = open_checked(path, false)?;
    matches_hash(&file, size, hash)
}

fn read_manifest(bytes: &[u8]) -> Result<Value> {
    // The four values are integers or hex digests. No string can contain a colon.
    // Count separators before serde_json can collapse repeated keys.
    ensure!(
        bytes.iter().filter(|&&b| b == b':').count() == 4,
        "PDF 清单字段缺失或重复"
    );
    let manifest = serde_json::from_slice(bytes).context("PDF 清单格式无效")?;
    fields(&manifest, &["schema", "size", "hash", "chunks"])?;
    Ok(manifest)
}

impl Job {
    fn part(&self, i: usize) -> String {
        format!("refshelf-pdf-{}-{i}.part", self.hash)
    }

    // Private incoming blocks live beside library.sqlite, outside files and backups.
    fn destination(&self, i: usize) -> String {
        if self.upload {
            self.part(i)
        } else {
            format!(".refshelf-incoming-{}-{i}.part", self.hash)
        }
    }

    fn len(&self, i: usize) -> usize {
        CHUNK.min(self.size - i * CHUNK)
    }

    fn done(&self) -> usize {
        self.size - self.missing.iter().map(|&i| self.len(i)).sum::<usize>()
    }

    fn manifest_name(&self) -> String {
        format!("refshelf-pdf-{}.json", self.hash)
    }

    fn manifest(&self) -> Value {
        json!({"schema":1,"hash":self.hash,"size":self.size,"chunks":self.chunks})
    }

    fn published(&self, folder: &Folder) -> Result<bool> {
        let Some(bytes) = folder.get(&self.manifest_name(), MANIFEST_LIMIT)? else {
            return Ok(false);
        };
        ensure!(
            read_manifest(&bytes)? == self.manifest(),
            "PDF 清单与原件不符"
        );
        Ok(true)
    }

    fn load_manifest(&mut self, bytes: &[u8]) -> Result<()> {
        let manifest = read_manifest(bytes)?;
        if self.upload {
            ensure!(manifest == self.manifest(), "PDF 清单与原件不符");
        } else {
            ensure!(
                manifest["schema"] == 1 && manifest["hash"] == self.hash,
                "PDF 清单版本无效"
            );
            self.size = manifest["size"]
                .as_u64()
                .filter(|&n| n > 0 && n <= MAX_PDF_BYTES as u64)
                .context("PDF 大小无效")? as usize;
            self.chunks = manifest["chunks"]
                .as_array()
                .filter(|a| a.len() == self.size.div_ceil(CHUNK))
                .context("PDF 分块数无效")?
                .iter()
                .map(|v| {
                    v.as_str()
                        .filter(|s| digest(s))
                        .map(str::to_owned)
                        .context("PDF 分块摘要无效")
                })
                .collect::<Result<_>>()?;
        }
        Ok(())
    }

    fn scan(&mut self, folder: &Folder, root: &Path) -> Result<()> {
        for i in 0..self.chunks.len() {
            let valid = if self.upload {
                self.valid_remote(folder, i)?
            } else {
                matches_file(
                    &root.join(self.destination(i)),
                    self.len(i),
                    &self.chunks[i],
                )?
            };
            if !valid {
                self.missing.insert(i);
            }
        }
        Ok(())
    }

    fn valid_remote(&self, folder: &Folder, i: usize) -> Result<bool> {
        match folder {
            Folder::Local(path, _) => {
                matches_file(&path.join(self.part(i)), self.len(i), &self.chunks[i])
            }
            Folder::Dav(_) => {
                let Some(bytes) = folder.get(&self.part(i), self.len(i) as u64)? else {
                    return Ok(false);
                };
                ensure!(
                    bytes.len() == self.len(i) && sha256(&bytes) == self.chunks[i],
                    "WebDAV 分块损坏，请用可信备份修复。"
                );
                Ok(true)
            }
        }
    }

    fn verify(&mut self, folder: &Folder) -> Result<()> {
        for i in 0..self.chunks.len() {
            self.missing.insert(i);
            ensure!(self.valid_remote(folder, i)?, "PDF 分块损坏，请重试");
            self.missing.remove(&i);
        }
        Ok(())
    }

    fn write_part(
        &self,
        dir: &Path,
        i: usize,
        bytes: &[u8],
        check: impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(
            bytes.len() == self.len(i) && sha256(bytes) == self.chunks[i],
            "PDF 分块损坏或原件已变化，请用可信备份修复。"
        );
        let name = self.destination(i);
        let path = dir.join(&name);
        let damaged = if exists(&path)? {
            let (file, identity) = open_checked(&path, false)?;
            if matches_hash(&file, self.len(i), &self.chunks[i])? {
                return Ok(());
            }
            Some(identity)
        } else {
            None
        };
        // publish syncs the replacement before invoking this last preflight.
        publish(dir, name, bytes, || {
            check()?;
            if let Some(old) = damaged
                && exists(&path)?
            {
                let (file, current) = open_checked(&path, false)?;
                ensure!(
                    current == old && !matches_hash(&file, self.len(i), &self.chunks[i])?,
                    "分块已更改，请重试"
                );
                drop(file);
                fs::remove_file(&path)?;
            }
            Ok(())
        })
    }

    fn upload(
        &mut self,
        source: &Path,
        folder: &Folder,
        check: impl Fn() -> Result<()>,
    ) -> Result<()> {
        if let Some(&i) = self.missing.first() {
            let (mut file, _) = open_checked(source, false)?;
            ensure!(file.metadata()?.len() == self.size as u64, "原件已变化");
            file.seek(SeekFrom::Start((i * CHUNK) as u64))?;
            let mut bytes = vec![0; self.len(i)];
            file.read_exact(&mut bytes)?;
            match folder {
                Folder::Local(path, _) => self.write_part(path, i, &bytes, &check)?,
                Folder::Dav(_) => {
                    ensure!(sha256(&bytes) == self.chunks[i], "原件已变化");
                    // A previous PUT may have succeeded before its readback failed.
                    if !self.valid_remote(folder, i)? {
                        folder.publish(self.part(i), &bytes, &check)?;
                    }
                }
            }
            self.missing.remove(&i);
        }
        if self.missing.is_empty() {
            ensure!(matches_file(source, self.size, &self.hash)?, "原件已变化");
            self.verify(folder)?;
            if !self.published(folder)? {
                folder.publish(
                    self.manifest_name(),
                    &serde_json::to_vec(&self.manifest())?,
                    check,
                )?;
            }
        }
        Ok(())
    }

    fn download(
        &mut self,
        store: &Store,
        base: &Value,
        version: i64,
        folder: &Folder,
        check: impl Fn() -> Result<()>,
    ) -> Result<()> {
        let root = &store.root;
        if let Some(&i) = self.missing.first() {
            let part = self.part(i);
            let data = folder
                .get(&part, self.len(i) as u64)?
                .context(match folder {
                    Folder::Dav(_) => {
                        "WebDAV 缺块 · 请在原件端停用后重新测试并启用「自动同步 PDF」。"
                    }
                    Folder::Local(_, _) => "共享分块丢失",
                })?;
            self.write_part(root, i, &data, &check)?;
            self.missing.remove(&i);
        }
        if self.missing.is_empty() {
            let mut bytes = Vec::with_capacity(self.size);
            for i in 0..self.chunks.len() {
                self.missing.insert(i);
                let part = read_revision(&root.join(self.destination(i)), self.len(i) as u64)?;
                ensure!(
                    part.len() == self.len(i) && sha256(&part) == self.chunks[i],
                    "暂存分块已损坏，请重试"
                );
                bytes.extend(part);
                self.missing.remove(&i);
            }
            let hash = value_str(base, "hash")?;
            ensure!(
                bytes.len() == self.size && bytes.starts_with(b"%PDF-") && sha256(&bytes) == hash,
                "PDF 原件摘要不符"
            );
            let info =
                crate::index::describe(&bytes, "paper.pdf").context("PDFium 无法读取原件")?;
            ensure!(info["pages"] == base["pages"], "PDF 页数与同步记录不符");
            check()?;
            ensure!(self.published(folder)?, "共享 PDF 清单已更改");
            store.attach_bytes(
                value_str(base, "id")?,
                version,
                self.pages,
                &bytes,
                hash,
                "desktop:sync",
            )?;
            for i in 0..self.chunks.len() {
                let _ = fs::remove_file(root.join(self.destination(i)));
            }
        }
        Ok(())
    }
}

impl Folder {
    fn free_space(&self) -> Option<u64> {
        match self {
            Self::Local(path, _) => free_space(path),
            Self::Dav(_) => None,
        }
    }
}

impl Jobs {
    fn add(
        &mut self,
        id: String,
        mut job: Job,
        folder: &Folder,
        root: &Path,
        local: &Items,
    ) -> Result<()> {
        let manifest = folder.get(&job.manifest_name(), MANIFEST_LIMIT)?;
        let published = manifest.is_some();
        if let Some(bytes) = manifest {
            if job.load_manifest(&bytes).is_err() {
                self.blocked.push(job.key);
                return Ok(());
            }
            if job.upload && folder.polling() && !local.contains_key(&id) {
                return Ok(());
            }
        }
        job.scan(folder, root)?;
        if !job.upload || !published || !job.missing.is_empty() {
            self.items.insert(id, job);
        } else if local.contains_key(&id) {
            self.completed.insert(id, job);
        }
        Ok(())
    }

    pub(super) fn begin_downloads(&mut self) -> bool {
        self.receiving = true;
        self.completed.clear();
        self.items.retain(|_, j| !j.upload && j.size > 0);
        !self.items.is_empty()
    }

    pub(super) fn preview(&self, root: &Path, folder: &Folder) -> Value {
        let jobs = self
            .items
            .iter()
            .map(|(id, j)| {
                json!({"id":id,"key":j.key,
            "direction":if j.upload {"upload"} else if j.size == 0 {"waiting"} else {"download"},
            "size":j.size,"done":j.done()})
            })
            .collect::<Vec<_>>();
        let mut reply =
            json!({"jobs":jobs,"localFree":free_space(root),"sharedFree":folder.free_space()});
        if !self.blocked.is_empty() {
            reply["blocked"] = json!(self.blocked);
        }
        if self.same_volume {
            reply["sameVolume"] = json!(true);
        }
        reply
    }

    fn space(&self, root: &Path, folder: &Folder) -> Result<()> {
        let (mut local, mut shared) = (0u64, 0u64);
        for j in self.items.values() {
            if j.upload {
                shared += (j.size - j.done()) as u64;
            } else {
                local += (2 * j.size - j.done()) as u64;
            }
        }
        if self.same_volume {
            shared += local;
            local = shared;
        }
        ensure!(
            folder.free_space().is_none_or(|n| n >= shared),
            "共享目录空间不足，需要 {shared} 字节"
        );
        ensure!(
            free_space(root).is_none_or(|n| n >= local),
            "本机空间不足，需要 {local} 字节"
        );
        Ok(())
    }

    pub(super) fn verify_uploads(
        &mut self,
        root: &Path,
        folder: &Folder,
        push: &Names,
    ) -> Result<()> {
        ensure!(
            !self.receiving && open_checked(root, true)?.1 == self.root_id,
            "附件传输请求已失效"
        );
        self.space(root, folder)?;
        let finished = self
            .completed
            .iter_mut()
            .filter_map(|(id, job)| push.contains(id).then_some(job));
        for job in self.items.values_mut().filter(|j| j.upload).chain(finished) {
            ensure!(
                job.missing.is_empty() && job.published(folder)?,
                "请先完成 PDF 上传"
            );
            job.verify(folder)?;
        }
        Ok(())
    }
}

impl Store {
    pub(super) fn original(&self, id: &str) -> Result<PathBuf> {
        uuid(id)?;
        let files = self.root.join("files");
        ensure!(files.canonicalize()? == files, "附件目录无效");
        Ok(files.join(format!("{id}.pdf")))
    }

    pub(super) fn pdf_jobs(
        &self,
        folder: &Folder,
        remote: &Items,
        local_items: &Items,
    ) -> Result<Jobs> {
        let root_id = open_checked(&self.root, true)?.1;
        let mut jobs = Jobs {
            root_id,
            same_volume: matches!(folder,Folder::Local(_,id) if id.0==root_id.0),
            ..Jobs::default()
        };
        let mut hashes = Names::new();
        for id in self.strings("SELECT id FROM papers WHERE pages>0 AND trashed=0")? {
            let paper = self.paper(&id)?;
            let hash = value_str(&paper, "hash")?;
            if let Some(other) = remote.get(&id)
                && other["trashed"] == true
                && self.sync_base(&id)?.is_none_or(|base| !same(&base, other))
            {
                continue;
            }
            if !hashes.insert(hash.into()) {
                continue;
            }
            // Immutable manifests already checked for this configuration need no
            // round trip on idle polls. Recheck edited items before publishing.
            if folder.polling()
                && !local_items.contains_key(&id)
                && self.dav_pdfs.borrow().contains(hash)
            {
                continue;
            }
            let original = self.original(&id)?;
            if open_checked(&original, false)?.0.metadata()?.len() > MAX_PDF_BYTES as u64 {
                jobs.blocked.push(value_str(&paper, "key")?.to_owned());
                continue;
            }
            let bytes = read_revision(&original, MAX_PDF_BYTES as u64)?;
            ensure!(
                bytes.starts_with(b"%PDF-") && sha256(&bytes) == hash,
                "原件已损坏或被替换"
            );
            let job = Job {
                key: value_str(&paper, "key")?.into(),
                hash: hash.into(),
                pages: paper["pages"].as_i64().context("原件页数无效")?,
                upload: true,
                size: bytes.len(),
                chunks: bytes.chunks(CHUNK).map(sha256).collect(),
                missing: BTreeSet::new(),
            };
            let blocked = jobs.blocked.len();
            jobs.add(id.clone(), job, folder, &self.root, local_items)?;
            if matches!(folder, Folder::Dav(_))
                && blocked == jobs.blocked.len()
                && !jobs.items.contains_key(&id)
            {
                self.dav_pdfs.borrow_mut().insert(hash.into());
            }
        }
        let mut pending = self.strings("SELECT id FROM papers WHERE pages=0 AND trashed=0")?;
        pending.extend(remote.keys().cloned());
        for id in pending {
            let local: Option<(i64, bool)> = self
                .db
                .query_row("SELECT pages,trashed FROM papers WHERE id=?", [&id], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .optional()?;
            if local.is_some_and(|(pages, _)| pages > 0) {
                continue;
            }
            let base = self.sync_base(&id)?;
            let here = local_items.get(&id);
            // A restore wins automatically only when the other side still matches
            // the old trash record. A deletion conflict needs a new preview.
            let unchanged = |item: &Value| base.as_ref().is_some_and(|b| same(b, item));
            if local.is_some_and(|(_, trashed)| trashed) && !here.is_some_and(unchanged) {
                continue;
            }
            let Some(item) = remote
                .get(&id)
                .filter(|r| !unchanged(r))
                .or(here)
                .or(base.as_ref())
            else {
                continue;
            };
            check_item(item)?;
            ensure!(item["id"] == id, "本机同步基线无效");
            let hash = value_str(item, "hash")?;
            if item["trashed"] == true || hash.is_empty() || !hashes.insert(hash.into()) {
                continue;
            }
            let job = Job {
                key: value_str(item, "key")?.into(),
                hash: hash.into(),
                pages: item["pages"].as_i64().context("同步页数无效")?,
                upload: false,
                size: 0,
                chunks: vec![],
                missing: BTreeSet::new(),
            };
            jobs.add(id, job, folder, &self.root, local_items)?;
        }
        Ok(jobs)
    }

    pub fn sync_pdf_step(&self, args: &Value) -> Result<Value> {
        fields(args, &["op", "libraryID", "ticket", "id"])?;
        let mut slot = self.library_ticket.borrow_mut();
        let ticket = slot.as_mut().context("请重新选择共享目录")?;
        ensure!(
            args["libraryID"] == self.library_id && args["ticket"] == ticket.token,
            "附件传输请求已失效"
        );
        let id = value_str(args, "id")?;
        let folder = &ticket.folder;
        let _guard = folder.check(self)?;
        let jobs = ticket.pdfs.as_mut().context("未授权 PDF 传输")?;
        let (_root_guard, root_id) = open_checked(&self.root, true)?;
        ensure!(root_id == jobs.root_id, "文献库目录已更改");
        let check = || -> Result<()> {
            let anchor = self.anchor()?;
            folder.check(self)?;
            ensure!(
                open_checked(&self.root, true)?.1 == root_id
                    && anchor.head == ticket.anchor.head
                    && anchor.pair == ticket.anchor.pair
                    && (jobs.receiving || anchor.generation == ticket.anchor.generation),
                "目录或文献库已更改，请重新同步"
            );
            let (rev, hash) = &ticket.head;
            let current = match folder {
                Folder::Local(path, _) => last_revision(path, PREFIX, *rev)? == *rev,
                Folder::Dav(_) => folder
                    .get(
                        &format!("{PREFIX}{}.json", rev.checked_add(1).context("修订号无效")?),
                        LIMIT,
                    )?
                    .is_none(),
            };
            ensure!(
                current
                    && (*rev == 0
                        || folder
                            .get(&format!("{PREFIX}{rev}.json"), LIMIT)?
                            .is_some_and(|bytes| sha256(&bytes) == *hash)),
                "共享目录已更新，请重新同步"
            );
            Ok(())
        };
        jobs.space(&self.root, folder)?;
        check()?;
        let job = jobs.items.get_mut(id).context("无此附件任务")?;
        ensure!(
            job.upload != jobs.receiving && job.size > 0,
            "附件传输阶段不符"
        );
        let paper = self.paper(id)?;
        ensure!(
            paper["trashed"] == false && paper["key"] == job.key,
            "文献已变化"
        );
        if job.upload {
            ensure!(
                paper["hash"] == job.hash && paper["pages"] == job.pages,
                "原件已变化"
            );
            job.upload(&self.original(id)?, folder, check)?;
        } else {
            let base = self.sync_base(id)?.context("缺少已提交基线")?;
            ensure!(
                paper["pages"] == 0
                    && paper["hash"] == ""
                    && base["id"] == id
                    && base["key"] == job.key
                    && base["hash"] == job.hash
                    && base["pages"] == job.pages
                    && base["trashed"] == false
                    && job.published(folder)?,
                "PDF 与已提交记录不符"
            );
            job.download(
                self,
                &base,
                paper["version"].as_i64().context("文献版本无效")?,
                folder,
                check,
            )?;
        }
        let result = json!({"done":job.done(),"complete":job.missing.is_empty()});
        if jobs.receiving && job.missing.is_empty() {
            jobs.items.remove(id);
        }
        Ok(result)
    }
}
