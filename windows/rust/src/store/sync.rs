use super::*;
use anyhow::ensure;
use std::io::Read;
use tempfile::NamedTempFile;

const MAX_BYTES: u64 = 8 * 1024 * 1024;

pub(super) type Cursor = (i64, String);
pub(super) type FileId = (u64, u64);

pub(super) struct Ticket {
    token: String,
    paper: Value,
    folder: PathBuf,
    folder_id: FileId,
    anchor: Cursor,
    head: Cursor,
}

struct History {
    head: Cursor,
    base: Value,
    remote: Value,
}

pub(super) fn fields(value: &Value, allowed: &[&str]) -> Result<()> {
    ensure!(
        value
            .as_object()
            .is_some_and(|v| v.keys().all(|k| allowed.contains(&k.as_str()))),
        "同步字段无效"
    );
    Ok(())
}

pub(super) fn check_marks(marks: &Value, paper: &Value) -> Result<()> {
    validate_marks(
        marks,
        value_str(paper, "hash")?,
        paper["pages"].as_i64().context("页码无效")?,
    )?;
    for mark in marks.as_array().context("批注列表无效")? {
        fields(
            mark,
            &[
                "id",
                "hash",
                "text",
                "page",
                "boxes",
                "note",
                "translation",
                "segments",
            ],
        )?;
        if let Some(parts) = mark["segments"].as_array() {
            for part in parts {
                fields(part, &["page", "text", "boxes"])?;
            }
        }
    }
    Ok(())
}

pub(super) fn open_checked(path: &Path, directory: bool) -> Result<(fs::File, FileId)> {
    checked_handle(path, directory, false)
}

pub(super) fn database_id(path: &Path) -> Result<FileId> {
    Ok(checked_handle(path, false, true)?.1)
}

fn checked_handle(path: &Path, directory: bool, _database: bool) -> Result<(fs::File, FileId)> {
    let expected = path.symlink_metadata()?;
    ensure!(
        if directory {
            expected.is_dir()
        } else {
            expected.is_file()
        },
        "共享目录或文件无效"
    );
    let mut options = fs::File::options();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
            FILE_SHARE_WRITE,
        };
        options
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
            .share_mode(if directory || _database {
                FILE_SHARE_READ | FILE_SHARE_WRITE
            } else {
                FILE_SHARE_READ
            });
    }
    let file = options.open(path)?;
    #[cfg(unix)]
    let identity = {
        use std::os::unix::fs::MetadataExt;
        let meta = file.metadata()?;
        ensure!(
            (directory || meta.nlink() == 1)
                && meta.ino() == expected.ino()
                && meta.dev() == expected.dev(),
            "共享批注不能是链接"
        );
        (meta.dev(), meta.ino())
    };
    #[cfg(windows)]
    let identity = {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        ensure!(
            unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } != 0
                && info.dwFileAttributes & 0x400 == 0
                && (directory || info.nNumberOfLinks == 1),
            "共享批注不能是链接"
        );
        (
            info.dwVolumeSerialNumber as u64,
            (info.nFileIndexHigh as u64) << 32 | info.nFileIndexLow as u64,
        )
    };
    Ok((file, identity))
}

pub(super) fn read_revision(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let (file, _) = open_checked(path, false)?;
    let meta = file.metadata()?;
    ensure!(
        meta.is_file() && meta.len() <= limit,
        "共享文件无效或超过 {} MiB",
        limit / (1024 * 1024)
    );
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 == meta.len(), "共享文件读取不完整");
    Ok(bytes)
}

fn prefix(paper: &Value) -> Result<String> {
    Ok(format!(
        "refshelf-marks-{}-",
        value_str(paper, "id")?.to_ascii_lowercase()
    ))
}

pub(super) fn last_revision(folder: &Path, prefix: &str, anchor: i64) -> Result<i64> {
    let mut last = 0;
    let mut count = 0;
    for item in folder.read_dir()? {
        let name = item?.file_name();
        let name = name.to_string_lossy();
        if !name
            .get(..prefix.len())
            .is_some_and(|s| s.eq_ignore_ascii_case(prefix))
        {
            continue;
        }
        let number = name
            .strip_prefix(prefix)
            .and_then(|s| s.strip_suffix(".json"))
            .context("共享文件名无效")?;
        let revision = number.parse::<i64>().context("共享序号无效")?;
        ensure!(
            revision > 0 && number == revision.to_string(),
            "共享序号无效"
        );
        last = last.max(revision);
        count += 1;
    }
    ensure!(
        last >= anchor && last == count,
        "共享历史缺失或已回退，请核对目录"
    );
    Ok(last)
}

pub(super) fn publish(
    folder: &Path,
    name: String,
    data: &[u8],
    check: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let mut file = NamedTempFile::new_in(folder)?;
    file.write_all(data)?;
    file.as_file().sync_all()?;
    check()?;
    file.persist_noclobber(folder.join(name))
        .context("无法发布，请检查目录后重新同步")?;
    Ok(())
}

fn history(folder: &Path, paper: &Value, anchor: &Cursor) -> Result<History> {
    let prefix = prefix(paper)?;
    let last = last_revision(folder, &prefix, anchor.0)?;
    let mut digest = String::new();
    let mut base = json!([]);
    let mut remote = json!([]);
    for revision in anchor.0.max(1)..=last {
        let bytes = read_revision(&folder.join(format!("{prefix}{revision}.json")), MAX_BYTES)
            .context("共享批注缺失或无法读取")?;
        let mut row: Value = serde_json::from_slice(&bytes).context("共享批注格式无效")?;
        ensure!(
            row.as_object().is_some_and(|v| v.len() == 7)
                && row["schema"] == 1
                && row["id"] == paper["id"]
                && row["key"] == paper["key"]
                && row["hash"] == paper["hash"]
                && row["revision"] == revision
                && row["parent"].is_string(),
            "共享历史不连续或与本篇不匹配"
        );
        if revision != anchor.0 || revision == 1 {
            ensure!(row["parent"] == digest, "共享历史不连续");
        }
        check_marks(&row["marks"], paper)?;
        digest = sha256(&bytes);
        remote = row["marks"].take();
        if revision == anchor.0 {
            ensure!(digest == anchor.1, "共享历史与上次同步不符");
            base = remote.clone();
        }
    }
    Ok(History {
        head: (last, digest),
        base,
        remote,
    })
}

impl Store {
    fn sync_anchor(&self, id: &str) -> Result<Cursor> {
        let row = self
            .db
            .query_row(
                "SELECT revision,digest FROM sync_marks WHERE id=?",
                [id],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?;
        ensure!(
            row.as_ref().is_none_or(|(revision, _)| *revision > 0),
            "本机同步历史无效"
        );
        Ok(row.unwrap_or_default())
    }

    fn check_ticket(&self, ticket: &Ticket) -> Result<()> {
        let paper = &ticket.paper;
        let id = value_str(paper, "id")?;
        let current: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM papers
            WHERE id=? AND version=? AND hash=? AND key=? AND trashed=0)",
            params![
                id,
                paper["version"].as_i64(),
                value_str(paper, "hash")?,
                value_str(paper, "key")?
            ],
            |r| r.get(0),
        )?;
        ensure!(
            current && self.sync_anchor(id)? == ticket.anchor,
            "本机文献已更改，请重新同步"
        );
        Ok(())
    }

    pub fn sync_open(
        &self,
        args: &Value,
        choose: impl FnOnce() -> Result<Option<PathBuf>>,
    ) -> Result<Value> {
        self.sync_ticket.take();
        fields(args, &["op", "libraryID", "id", "hash", "version"])?;
        ensure!(args["libraryID"] == self.library_id, "文献库已切换");
        let id = value_str(args, "id")?;
        ensure!(
            Uuid::parse_str(id)?.to_string() == id.to_ascii_lowercase(),
            "条目标识无效"
        );
        let paper = self.paper(id)?;
        ensure!(
            args["hash"] == paper["hash"]
                && args["version"] == paper["version"]
                && paper["trashed"] == false,
            "文献已更改，请重新打开"
        );
        check_marks(&paper["marks"], &paper)?;
        let Some(path) = choose()? else {
            return Ok(Value::Null);
        };
        ensure!(path.is_absolute(), "请选择共享目录");
        let (_directory, folder_id) = open_checked(&path, true)?;
        let folder = path.canonicalize()?;
        ensure!(
            !folder.ancestors().any(|p| p == self.root
                || (cfg!(windows) && p.as_os_str().eq_ignore_ascii_case(self.root.as_os_str()))),
            "请选择文献库以外的目录"
        );
        self.pdf(id)?;
        if !table_exists(&self.db, "sync_marks")? {
            self.before_upgrade("sync")?;
            self.db.execute(
                "CREATE TABLE IF NOT EXISTS sync_marks(id TEXT PRIMARY KEY,
                revision INTEGER NOT NULL,digest TEXT NOT NULL)",
                [],
            )?;
        }
        let anchor = self.sync_anchor(id)?;
        let History { head, base, remote } = history(&folder, &paper, &anchor)?;
        let token = Uuid::new_v4().to_string();
        let reply = json!({"ticket":token, "base":base, "remote":remote});
        self.sync_ticket.replace(Some(Ticket {
            token,
            paper,
            folder,
            folder_id,
            anchor,
            head,
        }));
        Ok(reply)
    }

    pub fn sync_commit(&self, args: &Value) -> Result<Value> {
        let ticket = self.sync_ticket.take().context("请重新选择共享目录")?;
        fields(args, &["op", "libraryID", "ticket", "marks"])?;
        ensure!(
            args["libraryID"] == self.library_id && args["ticket"] == ticket.token,
            "同步请求已失效"
        );
        let paper = &ticket.paper;
        let id = value_str(paper, "id")?;
        let marks = &args["marks"];
        check_marks(marks, paper)?;
        self.check_ticket(&ticket)?;
        self.pdf(id)?;
        let folder = &ticket.folder;
        let (_directory, folder_id) = open_checked(folder, true)?;
        ensure!(
            folder_id == ticket.folder_id && folder.canonicalize()? == *folder,
            "共享目录已更改"
        );
        let History {
            mut head, remote, ..
        } = history(folder, paper, &ticket.anchor)?;
        ensure!(head == ticket.head, "共享批注已更新，请重新同步");
        let published = *marks != remote;
        if published {
            let revision = head.0.checked_add(1).context("共享序号无效")?;
            let data =
                serde_json::to_vec(&json!({"schema":1,"id":paper["id"], "key":paper["key"],
                "hash":paper["hash"], "revision":revision, "parent":head.1, "marks":marks}))?;
            ensure!(data.len() as u64 <= MAX_BYTES, "共享批注超过 8 MiB");
            publish(
                folder,
                format!("{}{revision}.json", prefix(paper)?),
                &data,
                || self.check_ticket(&ticket),
            )?;
            head = (revision, sha256(&data));
        }
        // Shared I/O is finished before taking SQLite's writer slot.
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        self.check_ticket(&ticket)?;
        let changed = *marks != paper["marks"];
        if changed {
            tx.execute(
                "UPDATE papers SET data=json_set(data,'$.marks',json(?)),
                version=version+1,actor='desktop:sync' WHERE id=?",
                params![marks.to_string(), id],
            )?;
        }
        if head != ticket.anchor {
            tx.execute(
                "INSERT OR REPLACE INTO sync_marks(id,revision,digest) VALUES(?,?,?)",
                params![id, head.0, head.1],
            )?;
        }
        tx.commit()?;
        Ok(json!({"changed":changed, "published":published}))
    }
}
