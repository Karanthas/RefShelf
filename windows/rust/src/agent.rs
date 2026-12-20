mod research;

pub use research::run_worker as run_research_worker;

use crate::{Store, index, system};
use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use rusqlite::{OptionalExtension, params};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

const PERMISSIONS: &[&str] = &[
    "metadata", "evidence", "fulltext", "bib", "year", "import", "merge",
];
const META: &[&str] = &[
    "id", "key", "title", "authors", "year", "doi", "journal", "version", "pages",
];

type Approve = dyn Fn(&Value) -> Result<bool>;
type BeginSession = dyn Fn(&Value) -> Result<String>;

pub struct AgentOptions {
    pub approve: Box<Approve>,
    pub now: Box<dyn Fn() -> u64>,
    pub begin_session: Box<BeginSession>,
    pub session_active: Box<dyn Fn(&str) -> bool>,
    pub end_session: Box<dyn Fn(&str)>,
    pub client: String,
    pub process_id: u32,
}

impl AgentOptions {
    pub fn production() -> Self {
        let process_id = parent_process_id();
        Self {
            approve: Box::new(|request| {
                Ok(system::shell("approval.ps1", request)? == Value::Bool(true))
            }),
            now: Box::new(now),
            begin_session: Box::new(move |_| {
                let directory = crate::data_root()?.join("Agent");
                fs::create_dir_all(&directory)?;
                let marker = directory.join(format!("{}.grant", Uuid::new_v4()));
                use std::io::Write;
                let mut file = fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&marker)?;
                file.write_all(
                    json!({"pid":std::process::id(),"parent":process_id,"created":now()})
                        .to_string()
                        .as_bytes(),
                )?;
                Ok(marker.to_string_lossy().into_owned())
            }),
            session_active: Box::new(|marker| Path::new(marker).is_file()),
            end_session: Box::new(|marker| {
                let _ = fs::remove_file(marker);
            }),
            client: format!("本机进程 (PID {process_id})"),
            process_id,
        }
    }
}

#[derive(Clone)]
struct Grant {
    project: String,
    client: String,
    ids: Vec<String>,
    permissions: Vec<String>,
    sources: Vec<PathBuf>,
    merges: Vec<(String, String)>,
    hashes: HashMap<PathBuf, String>,
    expires: u64,
    session: String,
}

struct PreparedImport {
    source: PathBuf,
    requested_hash: Option<String>,
    length: Option<u64>,
    modified: Option<SystemTime>,
    file: Option<(Vec<u8>, String, Value)>,
}

pub struct Agent<'a> {
    store: &'a Store,
    options: AgentOptions,
    grant: Option<Grant>,
    imported: HashSet<String>,
    host_generation: Option<Value>,
    research: research::ResearchSession,
    research_base: Option<PathBuf>,
    research_executable: Option<PathBuf>,
}

impl<'a> Agent<'a> {
    pub fn new(store: &'a Store, options: AgentOptions) -> Result<Self> {
        store.db.execute_batch(
            "CREATE TABLE IF NOT EXISTS agent_operations(operation_id TEXT PRIMARY KEY,kind TEXT NOT NULL,digest TEXT NOT NULL,response TEXT NOT NULL,created REAL NOT NULL);
             CREATE TABLE IF NOT EXISTS agent_changes(operation_id TEXT NOT NULL,id TEXT NOT NULL,before_year TEXT,after_year TEXT,before_version INTEGER,after_version INTEGER,source TEXT,client TEXT NOT NULL,undone INTEGER NOT NULL DEFAULT 0,undo_version INTEGER,created REAL NOT NULL,PRIMARY KEY(operation_id,id));",
        )?;
        Ok(Self {
            store,
            options,
            grant: None,
            imported: HashSet::new(),
            host_generation: None,
            research: research::ResearchSession::default(),
            research_base: None,
            research_executable: None,
        })
    }

    pub fn production(store: &'a Store) -> Result<Self> {
        let mut agent = Self::new(store, AgentOptions::production())?;
        let base = crate::data_root()?;
        agent.host_generation = Some(system::preferences(&base)?["libraryGeneration"].clone());
        agent.research_base = Some(base);
        agent.research_executable = std::env::current_exe().ok();
        agent.check_library()?;
        Ok(agent)
    }

    pub fn set_research_runtime(&mut self, base: PathBuf, executable: PathBuf) {
        self.research_base = Some(base);
        self.research_executable = Some(executable);
    }

    pub fn revoke(&mut self) {
        if let Some(grant) = self.grant.take() {
            (self.options.end_session)(&grant.session);
        }
        self.imported.clear();
        self.research = research::ResearchSession::default();
    }

    pub fn request(&mut self, args: &Value) -> Result<Value> {
        let op = string(args, "op", 64)?;
        match op.as_str() {
            "authorize" => self.authorize(args),
            "end" => {
                self.revoke();
                Ok(json!({"ended":true}))
            }
            "search" => self.search(args),
            "research.search" | "research.inspect" => self.research_request(args),
            "get" => self.get(args),
            "sections" | "read" | "evidence" => self.evidence(&op, args),
            "fulltext" => self.fulltext(args),
            "cite" => self.cite(args, false),
            "export" => self.cite(args, true),
            "plan" => self.change(args, false),
            "apply" => self.change(args, true),
            "audit" => self.history(args, false),
            "undo" => self.history(args, true),
            _ => bail!("不支持的 Agent 操作"),
        }
    }

    fn authorize(&mut self, args: &Value) -> Result<Value> {
        if let Err(error) = self.check_library() {
            self.revoke();
            return Err(error);
        }
        let project = string(args, "project", 1000)?;
        let permissions = strings(args.get("permissions"), "权限")?;
        if permissions.is_empty()
            || permissions
                .iter()
                .any(|p| !PERMISSIONS.contains(&p.as_str()))
            || unique(&permissions).len() != permissions.len()
        {
            bail!("请求包含未知或空的权限")
        }
        let members = self.members(&project)?;
        let ids = match args.get("ids") {
            Some(value) => strings(Some(value), "文献标识")?,
            None => members.iter().cloned().collect(),
        };
        if unique(&ids).len() != ids.len()
            || ids.iter().any(|id| !members.contains(id))
            || (ids.is_empty() && !permissions.iter().any(|p| p == "import"))
        {
            bail!("授权文献不属于指定项目或标识无效")
        }
        let sources: Vec<PathBuf> = strings(args.get("sources"), "收录文件")?
            .into_iter()
            .map(PathBuf::from)
            .collect();
        let source_bytes = sources
            .iter()
            .map(|source| source.as_os_str().to_string_lossy().len())
            .sum::<usize>();
        if permissions.iter().any(|p| p == "import") != !sources.is_empty()
            || sources.len() > 100
            || unique_paths(&sources).len() != sources.len()
            || source_bytes > 65_536
            || sources.iter().any(|source| !valid_source_path(source))
        {
            bail!("请明确指定收录文件")
        }
        let merges = args
            .get("merges")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(|pair| {
                let target = string(&pair, "target", 128)?;
                let source = string(&pair, "source", 128)?;
                if target == source || !ids.contains(&target) || !ids.contains(&source) {
                    bail!("合并必须指定授权范围内的两条不同文献")
                }
                Ok((target, source))
            })
            .collect::<Result<Vec<_>>>()?;
        if permissions.iter().any(|p| p == "merge") != !merges.is_empty()
            || merges.len() > 100
            || merges.iter().collect::<HashSet<_>>().len() != merges.len()
        {
            bail!("请明确指定合并范围")
        }
        let expires = (self.options.now)() + 600_000;
        let papers = ids
            .iter()
            .map(|id| Ok(json!({"id":id,"title":self.paper(id)?["title"]})))
            .collect::<Result<Vec<_>>>()?;
        let request = json!({"action":"approve","library":self.store.root.file_name().and_then(|v|v.to_str()).unwrap_or("RefShelf"),"project":project,"client":self.options.client,"processID":self.options.process_id,"ids":ids,"permissions":permissions,"sources":sources,"merges":merges.iter().map(|(target,source)|json!({"target":target,"source":source})).collect::<Vec<_>>(),"papers":papers,"expires":expires});
        let pending = (self.options.begin_session)(&request)?;
        let approved = (self.options.approve)(&request);
        if !matches!(approved, Ok(true)) {
            (self.options.end_session)(&pending);
        }
        if !approved? {
            bail!("用户未批准此 Agent 任务")
        }
        if !(self.options.session_active)(&pending) {
            (self.options.end_session)(&pending);
            bail!("Agent 授权已撤销")
        }
        let hashes = sources
            .iter()
            .filter_map(|source| {
                inspect_source(&self.store.root, source)
                    .ok()
                    .map(|(_, hash)| (source.clone(), hash))
            })
            .collect();
        let current_members = self.members(&project)?;
        if expires <= (self.options.now)()
            || !(self.options.session_active)(&pending)
            || ids.iter().any(|id| !current_members.contains(id))
        {
            (self.options.end_session)(&pending);
            bail!("授权范围已变化，请重新授权")
        }
        if let Err(error) = self.check_library() {
            (self.options.end_session)(&pending);
            self.revoke();
            return Err(error);
        }
        self.revoke();
        self.grant = Some(Grant {
            project: project.clone(),
            client: self.options.client.clone(),
            ids: ids.clone(),
            permissions: permissions.clone(),
            sources,
            merges,
            hashes,
            expires,
            session: pending,
        });
        Ok(
            json!({"project":project,"ids":ids,"permissions":permissions,"expires":expires as f64/1000.0}),
        )
    }

    fn active(&mut self, permission: &str, ids: &[String]) -> Result<Grant> {
        self.check_grant(permission, ids, &[])
    }

    fn check_grant(
        &mut self,
        permission: &str,
        ids: &[String],
        trashed: &[String],
    ) -> Result<Grant> {
        if let Err(error) = self.check_library() {
            self.revoke();
            return Err(error);
        }
        let grant = self
            .grant
            .clone()
            .ok_or_else(|| anyhow!("Agent 请求尚未授权"))?;
        if grant.expires <= (self.options.now)() || !(self.options.session_active)(&grant.session) {
            self.revoke();
            bail!("Agent 授权已过期或已撤销")
        }
        let members = self.members(&grant.project)?;
        if grant
            .ids
            .iter()
            .any(|id| !members.contains(id) && !trashed.contains(id))
        {
            self.revoke();
            bail!("授权范围已变化，请重新授权")
        }
        if (!permission.is_empty() && !grant.permissions.iter().any(|p| p == permission))
            || ids.iter().any(|id| !grant.ids.contains(id))
        {
            bail!("Agent 请求超出授权范围")
        }
        Ok(grant)
    }

    fn check_library(&self) -> Result<()> {
        let Some(generation) = &self.host_generation else {
            return Ok(());
        };
        let base = self.research_base.as_ref().context("无法定位本机设置")?;
        if system::preferences(base)?["libraryGeneration"] != *generation {
            bail!("当前文献库已切换，请重新启动 Agent")
        }
        let active = crate::library_path(base)?;
        let active = active.canonicalize().context("无法核对当前文献库")?;
        let opened = self
            .store
            .root
            .canonicalize()
            .context("无法核对 Agent 文献库")?;
        let same = active == opened
            || (cfg!(windows)
                && active
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&opened.to_string_lossy()));
        if !same {
            bail!("当前文献库已切换，请重新启动 Agent")
        }
        Ok(())
    }

    fn members(&self, project: &str) -> Result<BTreeSet<String>> {
        if self
            .store
            .db
            .query_row("SELECT 1 FROM projects WHERE name=?", [project], |_| Ok(()))
            .optional()?
            .is_none()
        {
            bail!("授权项目已不存在")
        }
        let mut statement = self.store.db.prepare(
            "SELECT id FROM papers WHERE trashed=0 AND EXISTS (
                SELECT 1 FROM json_each(data,'$.projects') WHERE value=?
            )",
        )?;
        Ok(statement
            .query_map([project], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?)
    }

    fn paper(&self, id: &str) -> Result<Value> {
        self.store.paper(id)
    }

    fn search(&mut self, args: &Value) -> Result<Value> {
        let grant = self.active("metadata", &[])?;
        let query = args["query"].as_str().unwrap_or("").trim().to_lowercase();
        if query.len() > 512 {
            bail!("检索词过长")
        }
        let cursor = args["cursor"]
            .as_str()
            .and_then(|v| v.parse().ok())
            .or_else(|| args["cursor"].as_u64().map(|v| v as usize))
            .unwrap_or(0);
        let limit = args["limit"].as_u64().unwrap_or(20).clamp(1, 100) as usize;
        let mut papers = grant
            .ids
            .iter()
            .map(|id| self.paper(id))
            .collect::<Result<Vec<_>>>()?;
        papers.retain(|paper| {
            let author = args["author"].as_str().is_none_or(|v| {
                paper["authors"]
                    .as_str()
                    .unwrap_or("")
                    .to_lowercase()
                    .contains(&v.to_lowercase())
            });
            let year = args["year"].as_str().is_none_or(|v| paper["year"] == v);
            let tag = args["tag"].as_str().is_none_or(|v| {
                paper["tags"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|t| t == v))
            });
            let text = META
                .iter()
                .filter_map(|key| paper[*key].as_str())
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase();
            author && year && tag && (query.is_empty() || text.contains(&query))
        });
        let links = self
            .store
            .db
            .prepare("SELECT source_id,target_id FROM paper_merges")?
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<HashMap<_, _>>>()?;
        let matches = papers
            .iter()
            .filter_map(|paper| paper["id"].as_str().map(str::to_owned))
            .collect::<HashSet<_>>();
        papers.retain(|paper| {
            let id = paper["id"].as_str().unwrap_or("");
            links.get(id).is_none_or(|target| {
                !matches.contains(target)
                    || paper["key"].as_str().unwrap_or("").to_lowercase() == query
            })
        });
        papers.sort_by_key(|p| {
            format!(
                "{}{}",
                p["title"].as_str().unwrap_or(""),
                p["id"].as_str().unwrap_or("")
            )
        });
        let items = papers
            .iter()
            .skip(cursor)
            .take(limit)
            .map(metadata)
            .collect::<Vec<_>>();
        Ok(if cursor + limit < papers.len() {
            json!({"items":items,"cursor":(cursor+limit).to_string()})
        } else {
            json!({"items":items})
        })
    }

    fn get(&mut self, args: &Value) -> Result<Value> {
        let id = string(args, "id", 128)?;
        let grant = self.active("metadata", std::slice::from_ref(&id))?;
        let mut result = metadata(&self.paper(&id)?);
        if let Some(target) = self
            .store
            .db
            .query_row(
                "SELECT target_id FROM paper_merges WHERE source_id=?",
                [&id],
                |r| r.get::<_, String>(0),
            )
            .optional()?
            && grant.ids.contains(&target)
        {
            result["mergedInto"] = json!(target)
        }
        let aliases = self
            .store
            .db
            .prepare("SELECT source_id FROM paper_merges WHERE target_id=? ORDER BY source_id")?
            .query_map([&id], |r| r.get::<_, String>(0))?
            .filter_map(Result::ok)
            .filter(|v| grant.ids.contains(v))
            .collect::<Vec<_>>();
        if !aliases.is_empty() {
            result["aliases"] = json!(aliases)
        }
        Ok(result)
    }

    fn ensure(&mut self, id: &str, permission: &str, pages: &[u32]) -> Result<()> {
        self.active(permission, &[id.to_string()])?;
        index::ensure_pages(self.store, id, pages, || self.check_session())?;
        self.active(permission, &[id.to_string()])?;
        Ok(())
    }

    fn check_session(&self) -> Result<()> {
        let grant = self
            .grant
            .as_ref()
            .ok_or_else(|| anyhow!("Agent 请求尚未授权"))?;
        if grant.expires <= (self.options.now)() || !(self.options.session_active)(&grant.session) {
            bail!("Agent 授权已过期或已撤销")
        }
        Ok(())
    }

    fn evidence(&mut self, op: &str, args: &Value) -> Result<Value> {
        let id = string(args, "id", 128)?;
        self.active("evidence", std::slice::from_ref(&id))?;
        let paper = self.paper(&id)?;
        let base = json!({
            "paper": metadata(&paper),
            "attachment":{"id":id,"key":paper["key"],"hash":paper["hash"]},
            "id":id,"key":paper["key"],"hash":paper["hash"],"version":paper["version"]
        });
        if paper["pages"].as_u64().unwrap_or(0) == 0 {
            return Ok(merge(
                &base,
                json!({"hash":"","state":"unavailable","incomplete":true,"error":"尚未添加 PDF","hits":[],"paragraphs":[],"sections":[],"blocks":[]}),
            ));
        }
        let total = paper["pages"].as_u64().unwrap_or(0) as u32;
        let query = if op == "evidence" {
            let value = string(args, "query", 512)?;
            if value.is_empty() {
                bail!("证据检索词不能为空")
            }
            value
        } else {
            String::new()
        };
        let requested = args["section"].as_str().map(fold);
        let by_page = op == "read" && requested.is_none();
        let requested_page = if by_page {
            args["page"]
                .as_u64()
                .filter(|page| *page > 0 && *page <= u64::from(total))
                .ok_or_else(|| anyhow!("缺少或无法识别页码"))? as u32
        } else {
            1
        };
        let paragraph = args["paragraph"].as_u64();
        if op == "read" && args.get("paragraph").is_some() && paragraph.is_none_or(|v| v == 0) {
            bail!("段落编号无效")
        }

        let mut document = self.document(&id)?;
        let mut sections = self.sections(&paper, &document)?;
        let known = requested
            .as_ref()
            .and_then(|needle| find_section(&sections, needle));
        let (first, last) = if by_page {
            (requested_page, requested_page)
        } else if let Some(section) = known.as_ref() {
            let start = if op == "read" {
                section_cursor(args, section)?
            } else {
                section["page"].as_u64().unwrap_or(1) as u32
            };
            let end = if op == "read" {
                (start + 1).min(section["endPage"].as_u64().unwrap_or(start.into()) as u32)
            } else {
                section["endPage"].as_u64().unwrap_or(start.into()) as u32
            };
            (start, end)
        } else {
            (1, total)
        };
        let pages = document["missing"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_u64)
            .map(|page| page as u32)
            .filter(|page| *page >= first && *page <= last)
            .take(2)
            .collect::<Vec<_>>();
        self.ensure(&id, "evidence", &pages)?;
        document = self.document(&id)?;
        sections = self.sections(&paper, &document)?;
        self.active("evidence", std::slice::from_ref(&id))?;
        let overall = coverage(&document, 1, total);
        let empty_state = if overall["missing"].as_array().is_some_and(|v| !v.is_empty()) {
            "unrecognized"
        } else if overall["unavailable"]
            .as_array()
            .is_some_and(|v| !v.is_empty())
        {
            "unavailable"
        } else {
            "missing"
        };

        if op == "sections" {
            let public = sections
                .iter()
                .map(|section| {
                    let mut value = section.clone();
                    value.as_object_mut().unwrap().remove("startElement");
                    value.as_object_mut().unwrap().remove("endElement");
                    value["id"] = json!(id);
                    value["key"] = paper["key"].clone();
                    value["hash"] = paper["hash"].clone();
                    value["version"] = paper["version"].clone();
                    value["url"] = json!(link(
                        &paper,
                        value["page"].as_u64().unwrap_or(1) as u32,
                        None
                    ));
                    value
                })
                .collect::<Vec<_>>();
            return Ok(merge(
                &base,
                merge(
                    &overall,
                    json!({"sections":public,"state":if public.is_empty(){empty_state}else{"ready"}}),
                ),
            ));
        }

        let section = requested
            .as_ref()
            .and_then(|needle| find_section(&sections, needle));
        if requested.is_some() && section.is_none() {
            return Ok(merge(
                &base,
                merge(
                    &overall,
                    json!({"query":query,"hits":[],"paragraphs":[],"blocks":[],"section":[],"state":empty_state}),
                ),
            ));
        }

        if op == "read" {
            let page = if let Some(section) = section.as_ref() {
                section_cursor(args, section)?
            } else {
                requested_page
            };
            let end = section
                .as_ref()
                .map(|value| {
                    (page + 1).min(value["endPage"].as_u64().unwrap_or(page.into()) as u32)
                })
                .unwrap_or(page);
            let mut paragraphs =
                paragraphs(&paper, &document, &sections, section.as_ref(), page, end);
            for (index, value) in paragraphs.iter_mut().enumerate() {
                value["number"] = json!(index + 1);
            }
            if let Some(number) = paragraph {
                paragraphs.retain(|value| value["number"] == number);
            }
            let status = coverage(
                &document,
                section
                    .as_ref()
                    .map_or(page, |v| v["page"].as_u64().unwrap_or(page.into()) as u32),
                section.as_ref().map_or(page, |v| {
                    v["endPage"].as_u64().unwrap_or(page.into()) as u32
                }),
            );
            let window = document["pages"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|value| {
                    value["page"]
                        .as_u64()
                        .is_some_and(|value| value >= u64::from(page) && value <= u64::from(end))
                })
                .collect::<Vec<_>>();
            let blocks = if section.is_some() || paragraph.is_some() {
                json!([])
            } else {
                window
                    .first()
                    .map(|v| v["blocks"].clone())
                    .unwrap_or_else(|| json!([]))
            };
            let section_path = section
                .as_ref()
                .map(|v| v["path"].clone())
                .or_else(|| paragraphs.first().map(|v| v["section"].clone()))
                .unwrap_or_else(|| json!([]));
            let read_state = if !paragraphs.is_empty()
                || (!window.is_empty() && section.is_none() && paragraph.is_none())
            {
                "ready"
            } else {
                coverage_state(&status)
            };
            let mut result = json!({"page":page,"section":section_path,"url":link(&paper,page,None),"ocr":window.iter().any(|v|v["ocr"]==true),"blocks":blocks,"paragraphs":paragraphs,"state":read_state,"pending":status["missing"].as_array().is_some_and(|v|!v.is_empty())});
            if section
                .as_ref()
                .is_some_and(|value| end < value["endPage"].as_u64().unwrap_or(0) as u32)
            {
                result["continuation"] = json!((end + 1).to_string());
            }
            return Ok(merge(&base, merge(&status, result)));
        }

        if let Some(section) = section.as_ref() {
            let first = section["page"].as_u64().unwrap_or(1) as u32;
            let last = section["endPage"].as_u64().unwrap_or(first.into()) as u32;
            let mut hits = paragraphs(&paper, &document, &sections, Some(section), first, last)
                .into_iter()
                .filter(|value| fold(value["text"].as_str().unwrap_or("")).contains(&fold(&query)))
                .take(21)
                .collect::<Vec<_>>();
            let truncated = hits.len() > 20;
            hits.truncate(20);
            let status = coverage(&document, first, last);
            let state = if hits.is_empty() {
                coverage_state(&status)
            } else {
                "ready"
            };
            return Ok(merge(
                &base,
                merge(
                    &status,
                    json!({"query":query,"hits":hits,"section":section["path"],"truncated":truncated,"state":state}),
                ),
            ));
        }

        let search = index::call(
            self.store,
            "search",
            &json!({"id":id,"query":query,"details":true}),
        )?;
        self.active("evidence", std::slice::from_ref(&id))?;
        let rows = search["items"].as_array().cloned().unwrap_or_default();
        let hits = rows
            .iter()
            .take(20)
            .map(|row| {
                let mut hit = row.clone();
                let page = hit["page"].as_u64().unwrap_or(1) as u32;
                hit["key"] = paper["key"].clone();
                hit["version"] = paper["version"].clone();
                hit["section"] = section_at(&sections, page, 0);
                hit["url"] = json!(link(&paper, page, hit["box"].as_array()));
                hit
            })
            .collect::<Vec<_>>();
        Ok(merge(
            &base,
            merge(
                &overall,
                json!({"query":query,"hits":hits,"section":[],"truncated":search["truncated"].as_bool()==Some(true)||rows.len()>20,"state":if hits.is_empty(){empty_state}else{"ready"}}),
            ),
        ))
    }

    fn document(&self, id: &str) -> Result<Value> {
        let encoded = index::call(self.store, "json", &json!({"id":id}))?;
        serde_json::from_str(encoded.as_str().ok_or_else(|| anyhow!("正文结果损坏"))?)
            .map_err(Into::into)
    }

    fn sections(&self, paper: &Value, document: &Value) -> Result<Vec<Value>> {
        let outline = index::call(self.store, "outline", &json!({"id":paper["id"]}))?;
        let source = if outline.as_array().is_some_and(|value| !value.is_empty()) {
            "outline"
        } else {
            "heading"
        };
        let mut raw = outline.as_array().cloned().unwrap_or_default();
        if raw.is_empty() {
            for page in document["pages"].as_array().into_iter().flatten() {
                for (index, element) in page["elements"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .enumerate()
                {
                    if element["kind"] == "section" {
                        raw.push(json!({"title":element["text"],"path":element["path"].as_str().unwrap_or(element["text"].as_str().unwrap_or("")),"page":page["page"],"elementIndex":index}));
                    }
                }
            }
        }
        raw.sort_by_key(|value| value["page"].as_u64().unwrap_or(u64::MAX));
        let total = paper["pages"].as_u64().unwrap_or(0);
        let mut result = vec![];
        for (index, value) in raw.iter().enumerate() {
            let page = value["page"].as_u64().unwrap_or(0);
            if page == 0 || page > total || value["title"].as_str().unwrap_or("").is_empty() {
                continue;
            }
            let path = value["path"].as_array().cloned().unwrap_or_else(|| {
                value["path"]
                    .as_str()
                    .unwrap_or(value["title"].as_str().unwrap_or(""))
                    .split(" > ")
                    .map(Value::from)
                    .collect()
            });
            let start = value["elementIndex"].as_u64().or_else(|| {
                document["pages"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|entry| entry["page"] == page)
                    .and_then(|entry| entry["elements"].as_array())
                    .and_then(|elements| {
                        elements
                            .iter()
                            .position(|element| {
                                fold(element["text"].as_str().unwrap_or(""))
                                    == fold(value["title"].as_str().unwrap_or(""))
                            })
                            .map(|v| v as u64)
                    })
            });
            let next = raw.get(index + 1);
            let end_page = next
                .map_or(total, |next| {
                    if next["elementIndex"].is_u64() {
                        next["page"].as_u64().unwrap_or(page)
                    } else {
                        next["page"].as_u64().unwrap_or(page).saturating_sub(1)
                    }
                })
                .max(page);
            result.push(json!({"title":value["title"],"path":path,"page":page,"endPage":end_page,"startElement":start,"endElement":next.and_then(|v|v["elementIndex"].as_u64()),"level":path.len(),"source":source}));
        }
        Ok(result)
    }

    fn fulltext(&mut self, args: &Value) -> Result<Value> {
        let id = string(args, "id", 128)?;
        self.active("fulltext", std::slice::from_ref(&id))?;
        let paper = self.paper(&id)?;
        let pages = paper["pages"].as_u64().unwrap_or(0) as u32;
        if pages == 0 {
            return Ok(
                json!({"paper":metadata(&paper),"id":id,"state":"unavailable","incomplete":true,"markdown":"","pages":[],"missing":[]}),
            );
        }
        self.ensure(&id, "fulltext", &(1..=pages).collect::<Vec<_>>())?;
        let encoded = index::call(self.store, "json", &json!({"id":id}))?;
        let mut value: Value =
            serde_json::from_str(encoded.as_str().ok_or_else(|| anyhow!("正文结果损坏"))?)?;
        value["paper"] = metadata(&paper);
        value["indexedPages"] = json!(
            (pages as usize)
                .saturating_sub(value["missing"].as_array().map_or(0, Vec::len))
                .saturating_sub(value["unavailable"].as_array().map_or(0, Vec::len))
        );
        value["state"] = json!(
            if value["missing"].as_array().is_some_and(|v| !v.is_empty()) {
                "unrecognized"
            } else if value["unavailable"]
                .as_array()
                .is_some_and(|v| !v.is_empty())
            {
                "unavailable"
            } else {
                "ready"
            }
        );
        Ok(value)
    }

    fn cite(&mut self, args: &Value, exported: bool) -> Result<Value> {
        let ids = strings(args.get("ids"), "文献")?;
        if ids.is_empty() || unique(&ids).len() != ids.len() {
            bail!("请先选择文献")
        }
        let grant = self.active("", &ids)?;
        let style =
            args["style"]
                .as_str()
                .unwrap_or(if grant.permissions.iter().any(|p| p == "bib") {
                    "bibtex"
                } else {
                    "key"
                });
        if exported || matches!(style, "bibtex" | "biblatex") {
            self.active("bib", &ids)?;
            return Ok(
                json!({"bib":self.store.call("bib",&json!({"ids":ids,"format":style}),"agent")?}),
            );
        }
        self.active("metadata", &ids)?;
        let items = ids
            .iter()
            .map(|id| {
                let paper = self.paper(id)?;
                Ok(if style == "key" {
                    json!({"id":id,"key":paper["key"]})
                } else {
                    json!({"id":id,"key":paper["key"],"text":citation(&paper,style)?})
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(json!({"items":items}))
    }

    fn change(&mut self, args: &Value, apply: bool) -> Result<Value> {
        let kind = args["kind"].as_str().unwrap_or("year");
        let operation = string(args, "operationID", 200)?;
        let items = args["items"]
            .as_array()
            .filter(|v| !v.is_empty() && v.len() <= 100)
            .ok_or_else(|| anyhow!("变更清单需包含 1 至 100 项"))?
            .clone();
        let grant = self.active(kind, &[])?;
        self.check_scope(kind, &items, &grant)?;
        let digest = stable_digest(&json!({"kind":kind,"project":grant.project,"items":items}))?;
        if apply
            && let Some((prior, response)) = self
                .store
                .db
                .query_row(
                    "SELECT digest,response FROM agent_operations WHERE operation_id=?",
                    [&operation],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )
                .optional()?
        {
            if prior != digest {
                bail!("操作编号已用于不同内容")
            }
            let response: Value = serde_json::from_str(&response)?;
            if kind == "import" {
                self.check_imported_ids(&response["items"], &grant)?;
            }
            return Ok(json!({
                "operationID": response["operationID"],
                "kind": response["kind"],
                "project": response["project"],
                "items": response["items"],
            }));
        }
        // Parsing PDFs can be slow. Do it before taking SQLite's write lock;
        // the transaction below only rechecks current library state and writes.
        let prepared_imports = if kind == "import" {
            Some(self.prepare_imports(&items, &grant)?)
        } else {
            None
        };
        let imported_before = self.imported.clone();
        if apply {
            self.store.db.execute_batch("BEGIN IMMEDIATE")?
        }
        let result = (|| {
            self.active(kind, &[])?;
            let results = match kind {
                "year" => self.years(&operation, &items, apply, &grant)?,
                "import" => self.imports(prepared_imports.as_ref().unwrap(), apply, &grant)?,
                "merge" => self.merges(&operation, &items, apply, &grant)?,
                _ => bail!("缺少变更类型"),
            };
            let response = json!({"operationID":operation,"kind":kind,"project":grant.project,"items":results});
            if apply {
                self.store.db.execute("INSERT INTO agent_operations(operation_id,kind,digest,response,created) VALUES(?,?,?,?,?)",params![operation,kind,digest,json!({"operationID":operation,"kind":kind,"project":grant.project,"items":results,"request":items,"client":grant.client,"processID":self.options.process_id}).to_string(),(self.options.now)() as f64/1000.0])?;
                self.active(kind, &[])?;
                self.store.db.execute_batch("COMMIT")?
            }
            Ok(response)
        })();
        if result.is_err() && apply {
            let _ = self.store.db.execute_batch("ROLLBACK");
            for id in self.imported.difference(&imported_before) {
                let _ = fs::remove_file(self.store.root.join("files").join(format!("{id}.pdf")));
            }
            self.imported = imported_before;
        }
        result
    }

    fn years(
        &mut self,
        operation: &str,
        items: &[Value],
        apply: bool,
        grant: &Grant,
    ) -> Result<Vec<Value>> {
        let mut out = vec![];
        for item in items {
            let id = string(item, "id", 128)?;
            self.active("year", std::slice::from_ref(&id))?;
            let mut paper = self.paper(&id)?;
            let before = paper["year"].as_str().unwrap_or("").to_string();
            let version = item["version"]
                .as_u64()
                .ok_or_else(|| anyhow!("预期版本无效"))?;
            let mut status = if paper["version"].as_u64() != Some(version) {
                "conflict"
            } else if !before.is_empty() {
                "protected"
            } else {
                "ready"
            };
            let year = item["year"].as_str().unwrap_or("").to_string();
            let source = item["source"].as_str().unwrap_or("").trim().to_string();
            if year.len() != 4
                || !year.bytes().all(|value| value.is_ascii_digit())
                || source.is_empty()
                || source.len() > 1000
            {
                bail!("年份变更无效")
            }
            if apply && status == "ready" {
                paper["year"] = json!(year);
                let saved = self.store.call(
                    "save",
                    &json!({"paper":paper}),
                    &format!("agent:{}", grant.client),
                )?;
                self.store.db.execute("INSERT INTO agent_changes(operation_id,id,before_year,after_year,before_version,after_version,source,client,created) VALUES(?,?,?,?,?,?,?,?,?)",params![operation,id,before,year,version,saved["version"].as_u64(),source,grant.client,(self.options.now)() as f64/1000.0])?;
                status = "applied"
            }
            out.push(json!({"id":id,"status":status,"version":version,"year":item["year"],"source":item["source"]}))
        }
        Ok(out)
    }

    fn prepare_imports(&self, items: &[Value], grant: &Grant) -> Result<Vec<PreparedImport>> {
        let mut used = HashSet::new();
        items
            .iter()
            .map(|item| {
                let source = PathBuf::from(
                    item["source"]
                        .as_str()
                        .ok_or_else(|| anyhow!("收录路径无效"))?,
                );
                if !used.insert(source.clone())
                    || !grant.sources.contains(&source)
                    || item.as_object().is_none_or(|value| {
                        value.keys().any(|key| key != "source" && key != "hash")
                    })
                {
                    bail!("收录来源未授权或摘要无效")
                }
                let requested_hash = item["hash"].as_str().map(str::to_ascii_lowercase);
                let file = match inspect_source(&self.store.root, &source) {
                    Ok((bytes, hash)) => {
                        let description = index::describe(
                            &bytes,
                            source
                                .file_name()
                                .and_then(|value| value.to_str())
                                .unwrap_or("Paper.pdf"),
                        )?;
                        Some((bytes, hash, description))
                    }
                    Err(_) => None,
                };
                let metadata = fs::metadata(&source).ok();
                Ok(PreparedImport {
                    source,
                    requested_hash,
                    length: metadata.as_ref().map(fs::Metadata::len),
                    modified: metadata.and_then(|value| value.modified().ok()),
                    file,
                })
            })
            .collect()
    }

    fn imports(
        &mut self,
        items: &[PreparedImport],
        apply: bool,
        grant: &Grant,
    ) -> Result<Vec<Value>> {
        let mut out = vec![];
        let mut hashes = HashSet::new();
        let mut keys = HashSet::new();
        for item in items {
            let source = &item.source;
            let Some((bytes, hash, description)) = item.file.as_ref() else {
                out.push(json!({"source":source,"status":"unavailable"}));
                continue;
            };
            let mut entry = json!({"source":source,"hash":hash,"status":"ready"});
            let current = fs::metadata(source).ok();
            if (apply
                && (current.as_ref().map(fs::Metadata::len) != item.length
                    || current.and_then(|value| value.modified().ok()) != item.modified))
                || grant.hashes.get(source) != Some(hash)
                || item
                    .requested_hash
                    .as_ref()
                    .is_some_and(|value| value != hash)
            {
                entry["status"] = json!("conflict")
            } else if !hashes.insert(hash.clone())
                || self
                    .store
                    .db
                    .query_row("SELECT 1 FROM papers WHERE hash=?", [hash], |_| Ok(()))
                    .optional()?
                    .is_some()
            {
                entry["status"] = json!("duplicate")
            } else {
                let meta = description["metadata"]
                    .as_object()
                    .ok_or_else(|| anyhow!("PDF 书目数据无效"))?;
                let key = self.store.citation_key(
                    meta,
                    meta.get("title").and_then(Value::as_str).unwrap_or(""),
                    hash,
                    &keys,
                )?;
                keys.insert(key.clone());
                entry["key"] = json!(key);
                entry["pages"] = description["pages"].clone();
                entry["fields"] = metadata(&description["metadata"]);
                entry["fieldSources"] = description["fieldSources"].clone();
                if apply {
                    let report=self.store.call("importPDF",&json!({"name":source.file_name().and_then(|v|v.to_str()).unwrap_or("Paper.pdf"),"bytes":base64::engine::general_purpose::STANDARD.encode(bytes),"pages":description["pages"],"project":grant.project,"metadata":description["metadata"]}),&format!("agent:{}",grant.client))?;
                    entry["status"] = json!(if report["added"] == 0 {
                        "duplicate"
                    } else {
                        "added"
                    });
                    if let Some(id) = report["id"].as_str() {
                        self.imported.insert(id.into());
                        entry["id"] = json!(id);
                        entry["key"] = report["paper"]["key"].clone();
                        entry["version"] = report["paper"]["version"].clone();
                    }
                }
            }
            out.push(entry)
        }
        Ok(out)
    }

    fn merges(
        &mut self,
        operation: &str,
        items: &[Value],
        apply: bool,
        grant: &Grant,
    ) -> Result<Vec<Value>> {
        let mut out = vec![];
        let mut used = HashSet::new();
        for item in items {
            let target = string(item, "target", 128)?;
            let source = string(item, "source", 128)?;
            if !used.insert(target.clone())
                || !used.insert(source.clone())
                || !grant.merges.contains(&(target.clone(), source.clone()))
                || item.as_object().is_none_or(|value| value.len() != 4)
            {
                bail!("合并方向未授权、文献重复或预期版本无效")
            };
            let mut primary = self.paper(&target)?;
            let original = self.paper(&source)?;
            let tv = item["targetVersion"].as_u64();
            let sv = item["sourceVersion"].as_u64();
            let mut status = if primary["version"].as_u64() != tv
                || original["version"].as_u64() != sv
                || self
                    .store
                    .db
                    .query_row(
                        "SELECT 1 FROM paper_merges WHERE source_id IN (?,?) OR target_id=?",
                        params![source, target, source],
                        |_| Ok(()),
                    )
                    .optional()?
                    .is_some()
                || self
                    .store
                    .db
                    .query_row(
                        "SELECT 1 FROM drafts WHERE id IN (?,?)",
                        params![source, target],
                        |_| Ok(()),
                    )
                    .optional()?
                    .is_some()
            {
                "conflict"
            } else if !valid_doi(primary["doi"].as_str().unwrap_or(""))
                || primary["doi"].as_str().unwrap_or("").to_ascii_lowercase()
                    != original["doi"].as_str().unwrap_or("").to_lowercase()
            {
                "candidate"
            } else {
                "ready"
            };
            let fields = ["title", "doi", "authors", "year", "journal"]
                .into_iter()
                .filter(|field| primary[*field] != original[*field])
                .map(|field| {
                    let before = primary[field].as_str().unwrap_or("");
                    let incoming = original[field].as_str().unwrap_or("");
                    let action = if before.is_empty()
                        && !incoming.is_empty()
                        && matches!(field, "authors" | "year" | "journal")
                    {
                        "fill"
                    } else {
                        "keep"
                    };
                    json!({"field":field,"before":before,"source":incoming,"action":action})
                })
                .collect::<Vec<_>>();
            let attachments = [&primary, &original].map(|paper| {
                json!({
                    "id":paper["id"],"hash":paper["hash"],"pages":paper["pages"],
                    "marks":paper["marks"].as_array().map_or(0, Vec::len),
                })
            });
            let mut result = json!({
                "target":target,"source":source,"targetVersion":tv,"sourceVersion":sv,
                "sourceKey":original["key"],"targetKey":primary["key"],
                "attachments":attachments,"fields":fields,
                "currentTargetVersion":primary["version"],"currentSourceVersion":original["version"],
                "status":status
            });
            if apply && status == "ready" {
                for (field, value) in merge_fills(&result) {
                    primary[field] = value.clone()
                }
                let actor = format!("agent:{}", grant.client);
                let a = self.store.call("save", &json!({"paper":primary}), &actor)?;
                self.active("merge", &[])?;
                let b = self
                    .store
                    .call("save", &json!({"paper":original}), &actor)?;
                self.store.db.execute("INSERT INTO paper_merges(source_id,target_id,source_key,target_key,operation_id) VALUES(?,?,?,?,?)",params![source,target,result["sourceKey"].as_str(),result["targetKey"].as_str(),operation])?;
                result["afterTargetVersion"] = a["version"].clone();
                result["afterSourceVersion"] = b["version"].clone();
                status = "merged";
                result["status"] = json!(status)
            }
            out.push(result)
        }
        Ok(out)
    }

    fn check_scope(&mut self, kind: &str, items: &[Value], grant: &Grant) -> Result<()> {
        match kind {
            "year" => {
                let ids = items
                    .iter()
                    .map(|v| string(v, "id", 128))
                    .collect::<Result<Vec<_>>>()?;
                let _ = self.active("year", &ids)?;
            }
            "import" => {
                if items.iter().any(|v| {
                    !grant
                        .sources
                        .contains(&PathBuf::from(v["source"].as_str().unwrap_or("")))
                }) {
                    bail!("查看历史收录需授权原文件")
                }
            }
            "merge" => {
                if items.iter().any(|v| {
                    !grant.merges.contains(&(
                        v["target"].as_str().unwrap_or("").into(),
                        v["source"].as_str().unwrap_or("").into(),
                    ))
                }) {
                    bail!("查看合并记录需授权原方向")
                }
            }
            _ => bail!("缺少变更类型"),
        };
        Ok(())
    }

    fn check_imported_ids(&self, items: &Value, grant: &Grant) -> Result<()> {
        if items.as_array().is_some_and(|items| {
            items.iter().any(|item| {
                item["id"].as_str().is_some_and(|id| {
                    !self.imported.contains(id) && !grant.ids.iter().any(|value| value == id)
                })
            })
        }) {
            bail!("查看历史收录需授权已收录的文献")
        }
        Ok(())
    }

    fn history(&mut self, args: &Value, undo: bool) -> Result<Value> {
        let operation = string(args, "operationID", 200)?;
        let (kind, response, created): (String, String, f64) = self
            .store
            .db
            .query_row(
                "SELECT kind,response,created FROM agent_operations WHERE operation_id=?",
                [&operation],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .context("操作编号不可用")?;
        let mut record: Value = serde_json::from_str(&response)?;
        let grant = self.active(&kind, &[])?;
        if record["project"] != grant.project {
            bail!("操作编号不可用")
        }
        let items = record["request"]
            .as_array()
            .cloned()
            .ok_or_else(|| anyhow!("审计记录损坏"))?;
        self.check_scope(&kind, &items, &grant)?;
        if kind == "import" {
            self.check_imported_ids(&record["items"], &grant)?;
        }
        if !undo {
            let output = record["items"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(|mut item| {
                    let key = reversal_key(&kind, &item);
                    if let Some(value) = record["reversed"]
                        .get(&key)
                        .or_else(|| record["reversed"].get("at").map(|_| &record["reversed"]))
                    {
                        item["undo"] = value.clone();
                    }
                    item
                })
                .collect::<Vec<_>>();
            return Ok(
                json!({"operationID":operation,"kind":kind,"project":grant.project,"items":output,"created":created,"client":record["client"]}),
            );
        }
        self.store.db.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| {
            let mut output = vec![];
            let mut trashed = vec![];
            for item in record["items"].as_array().cloned().unwrap_or_default() {
                self.check_grant(&kind, &[], &trashed)?;
                let key = reversal_key(&kind, &item);
                let already_reversed = record["reversed"].get("at").is_some()
                    || record["reversed"].get(&key).is_some();
                let status = if already_reversed {
                    "already-undone"
                } else {
                    self.reverse(&kind, &item, &operation, &grant)?
                };
                if status == "undone" {
                    if kind == "import" {
                        trashed.push(string(&item, "id", 128)?);
                    }
                    if !record["reversed"].is_object() || record["reversed"].get("at").is_some() {
                        record["reversed"] = json!({});
                    }
                    record["reversed"][&key] = json!({
                        "at": (self.options.now)() as f64 / 1000.0,
                        "client": grant.client,
                    });
                }
                let mut value = item.clone();
                value["status"] = json!(status);
                if let Some(undo) = record["reversed"]
                    .get(&key)
                    .or_else(|| record["reversed"].get("at").map(|_| &record["reversed"]))
                {
                    value["undo"] = undo.clone();
                }
                output.push(value)
            }
            if self.store.db.execute(
                "UPDATE agent_operations SET response=? WHERE operation_id=? AND response=?",
                params![record.to_string(), operation, response],
            )? != 1
            {
                bail!("操作记录已变化，请重试")
            }
            self.check_grant(&kind, &[], &trashed)?;
            self.store.db.execute_batch("COMMIT")?;
            Ok(
                json!({"operationID":operation,"kind":kind,"project":grant.project,"items":output,"created":created,"client":record["client"]}),
            )
        })();
        if result.is_err() {
            let _ = self.store.db.execute_batch("ROLLBACK");
        }
        result
    }

    fn reverse(
        &mut self,
        kind: &str,
        item: &Value,
        operation: &str,
        grant: &Grant,
    ) -> Result<&'static str> {
        if kind == "year" {
            let row=self.store.db.query_row("SELECT before_year,after_year,after_version,undone FROM agent_changes WHERE operation_id=? AND id=?",params![operation,item["id"].as_str()],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,u64>(2)?,r.get::<_,u64>(3)?))).optional()?;
            let Some((before, after, version, undone)) = row else {
                return Ok("skipped");
            };
            if undone != 0 {
                return Ok("already-undone");
            }
            let mut paper = self.paper(item["id"].as_str().unwrap_or(""))?;
            if paper["version"].as_u64() != Some(version) || paper["year"] != after {
                return Ok("conflict");
            }
            paper["year"] = json!(before);
            let saved = self.store.call(
                "save",
                &json!({"paper":paper}),
                &format!("agent:{}", grant.client),
            )?;
            self.store.db.execute(
                "UPDATE agent_changes SET undone=1,undo_version=? WHERE operation_id=? AND id=?",
                params![saved["version"].as_u64(), operation, item["id"].as_str()],
            )?;
            return Ok("undone");
        }
        if kind == "import" && item["status"] == "added" {
            let mut paper = self.paper(item["id"].as_str().unwrap_or(""))?;
            if paper["version"] != item["version"] {
                return Ok("conflict");
            }
            paper["trashed"] = json!(true);
            self.store.call(
                "save",
                &json!({"paper":paper}),
                &format!("agent:{}", grant.client),
            )?;
            return Ok("undone");
        }
        if kind == "merge" && item["status"] == "merged" {
            let mut target = self.paper(item["target"].as_str().unwrap_or(""))?;
            let source = self.paper(item["source"].as_str().unwrap_or(""))?;
            if target["version"] != item["afterTargetVersion"]
                || source["version"] != item["afterSourceVersion"]
            {
                return Ok("conflict");
            }
            if self.store.db.execute(
                "DELETE FROM paper_merges WHERE source_id=? AND target_id=? AND operation_id=?",
                params![item["source"].as_str(), item["target"].as_str(), operation],
            )? == 0
            {
                return Ok("conflict");
            }
            for (field, value) in merge_fills(item) {
                if target[field] == *value {
                    target[field] = json!("")
                }
            }
            let actor = format!("agent:{}", grant.client);
            self.store.call("save", &json!({"paper":target}), &actor)?;
            self.active("merge", &[])?;
            self.store.call("save", &json!({"paper":source}), &actor)?;
            return Ok("undone");
        }
        Ok("skipped")
    }
}

fn merge_fills(item: &Value) -> impl Iterator<Item = (&str, &Value)> {
    item["fields"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|f| {
            let key = f["field"].as_str()?;
            (f["action"] == "fill"
                && f["before"] == ""
                && matches!(key, "authors" | "year" | "journal")
                && f["source"].as_str().is_some_and(|s| !s.is_empty()))
            .then_some((key, &f["source"]))
        })
}

fn merge(left: &Value, right: Value) -> Value {
    let mut output = left.as_object().cloned().unwrap_or_default();
    if let Value::Object(values) = right {
        output.extend(values);
    }
    Value::Object(output)
}

fn fold(value: &str) -> String {
    value.trim().to_lowercase()
}

fn coverage(document: &Value, first: u32, last: u32) -> Value {
    let selected = |field: &str| {
        document[field]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_u64)
            .filter(|page| *page >= u64::from(first) && *page <= u64::from(last))
            .collect::<Vec<_>>()
    };
    let missing = selected("missing");
    let unavailable = selected("unavailable");
    let span = last.saturating_sub(first).saturating_add(1) as usize;
    json!({
        "indexedPages": span.saturating_sub(missing.len() + unavailable.len()),
        "incomplete": !missing.is_empty() || !unavailable.is_empty(),
        "missing":missing,
        "unavailable":unavailable,
    })
}

fn coverage_state(value: &Value) -> &'static str {
    if value["missing"]
        .as_array()
        .is_some_and(|items| !items.is_empty())
    {
        "unrecognized"
    } else if value["unavailable"]
        .as_array()
        .is_some_and(|items| !items.is_empty())
    {
        "unavailable"
    } else {
        "missing"
    }
}

fn find_section(sections: &[Value], requested: &str) -> Option<Value> {
    sections
        .iter()
        .find(|section| {
            fold(section["title"].as_str().unwrap_or("")) == requested
                || fold(
                    &section["path"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(" > "),
                ) == requested
        })
        .cloned()
}

fn section_cursor(args: &Value, section: &Value) -> Result<u32> {
    let first = section["page"].as_u64().unwrap_or(1) as u32;
    let last = section["endPage"].as_u64().unwrap_or(first.into()) as u32;
    let page = match args.get("cursor") {
        None | Some(Value::Null) => first,
        Some(value) => value
            .as_u64()
            .or_else(|| value.as_str().and_then(|value| value.parse().ok()))
            .ok_or_else(|| anyhow!("章节游标无效"))? as u32,
    };
    if page < first || page > last {
        bail!("章节游标无效")
    }
    Ok(page)
}

fn section_at(sections: &[Value], page: u32, index: usize) -> Value {
    sections
        .iter()
        .rfind(|section| {
            let start_page = section["page"].as_u64().unwrap_or(0) as u32;
            start_page < page
                || (start_page == page
                    && section["startElement"].as_u64().unwrap_or(0) as usize <= index)
        })
        .map(|section| section["path"].clone())
        .unwrap_or_else(|| json!([]))
}

fn paragraphs(
    paper: &Value,
    document: &Value,
    sections: &[Value],
    section: Option<&Value>,
    first: u32,
    last: u32,
) -> Vec<Value> {
    let mut output = vec![];
    for page in document["pages"].as_array().into_iter().flatten() {
        let number = page["page"].as_u64().unwrap_or(0) as u32;
        if number < first || number > last {
            continue;
        }
        let elements = page["elements"].as_array().cloned().unwrap_or_default();
        let start = section
            .filter(|value| value["page"].as_u64() == Some(u64::from(number)))
            .and_then(|value| value["startElement"].as_u64())
            .map_or(0, |value| value as usize + 1);
        let end = section
            .filter(|value| value["endPage"].as_u64() == Some(u64::from(number)))
            .and_then(|value| value["endElement"].as_u64())
            .map_or(elements.len(), |value| value as usize)
            .min(elements.len());
        for (index, element) in elements.iter().enumerate().take(end).skip(start) {
            if section.is_some() && element["kind"] == "section" {
                break;
            }
            if element["kind"] != "paragraph" {
                continue;
            }
            let boxes = element["boxes"].clone();
            let path = section
                .map(|value| value["path"].clone())
                .unwrap_or_else(|| section_at(sections, number, index));
            output.push(json!({
                "id":paper["id"],"key":paper["key"],"hash":paper["hash"],"version":paper["version"],
                "page":number,"section":path,"text":element["text"],"boxes":boxes,
                "url":link(paper,number,boxes.as_array().and_then(|value|value.first()).and_then(Value::as_array)),
            }));
        }
    }
    output
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn reversal_key(kind: &str, item: &Value) -> String {
    match kind {
        "year" => item["id"].as_str().unwrap_or("").to_owned(),
        "import" | "merge" => item["source"].as_str().unwrap_or("").to_owned(),
        _ => String::new(),
    }
}

fn unique_paths(values: &[PathBuf]) -> HashSet<&PathBuf> {
    values.iter().collect()
}

fn valid_source_path(source: &Path) -> bool {
    let value = source.as_os_str().to_string_lossy();
    source.is_absolute()
        && value.len() <= 4096
        && !value.contains('\0')
        && source
            .extension()
            .and_then(|value| value.to_str())
            .is_some_and(|value| value.eq_ignore_ascii_case("pdf"))
}

fn valid_doi(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("10.") else {
        return false;
    };
    let Some((registrant, suffix)) = rest.split_once('/') else {
        return false;
    };
    (4..=9).contains(&registrant.len())
        && registrant.bytes().all(|value| value.is_ascii_digit())
        && !suffix.is_empty()
        && !suffix.chars().any(char::is_whitespace)
}
#[cfg(not(windows))]
fn parent_process_id() -> u32 {
    std::process::id()
}
#[cfg(windows)]
fn parent_process_id() -> u32 {
    use std::mem::size_of;
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
            TH32CS_SNAPPROCESS,
        },
    };
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return std::process::id();
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut found = Process32FirstW(snapshot, &mut entry) != 0;
        while found {
            if entry.th32ProcessID == std::process::id() {
                let parent = entry.th32ParentProcessID;
                CloseHandle(snapshot);
                return parent;
            }
            found = Process32NextW(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
    }
    std::process::id()
}
fn string(value: &Value, key: &str, limit: usize) -> Result<String> {
    let value = value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("{key}无效"))?
        .trim();
    if value.is_empty() || value.len() > limit || value.contains('\0') {
        bail!("{key}无效")
    }
    Ok(value.into())
}
fn strings(value: Option<&Value>, name: &str) -> Result<Vec<String>> {
    let Some(value) = value else {
        return Ok(vec![]);
    };
    value
        .as_array()
        .ok_or_else(|| anyhow!("{name}无效"))?
        .iter()
        .map(|v| {
            v.as_str()
                .map(str::to_string)
                .ok_or_else(|| anyhow!("{name}无效"))
        })
        .collect()
}
fn unique(values: &[String]) -> HashSet<&String> {
    values.iter().collect()
}
fn metadata(paper: &Value) -> Value {
    let mut out = Map::new();
    for key in META {
        if let Some(value) = paper.get(key) {
            out.insert((*key).into(), value.clone());
        }
    }
    Value::Object(out)
}
fn link(paper: &Value, page: u32, area: Option<&Vec<Value>>) -> String {
    format!(
        "refshelf://open/{}/{}/{}{}",
        paper["id"].as_str().unwrap_or(""),
        paper["hash"].as_str().unwrap_or(""),
        page,
        area.map(|b| format!(
            "?{}",
            b.iter().map(Value::to_string).collect::<Vec<_>>().join(",")
        ))
        .unwrap_or_default()
    )
}
fn citation(p: &Value, style: &str) -> Result<String> {
    let authors = p["authors"].as_str().unwrap_or("");
    let year = p["year"].as_str().unwrap_or("");
    Ok(match style {
        "author-year" => {
            let names = authors
                .split([';', '；', '\n'])
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .collect::<Vec<_>>();
            let lead = names.first().map_or("", |name| {
                name.split_once(',')
                    .map(|value| value.0)
                    .or_else(|| name.split_whitespace().next_back())
                    .unwrap_or("")
            });
            [
                if names.len() > 1 && !lead.is_empty() {
                    format!("{lead} et al.")
                } else {
                    lead.to_owned()
                },
                year.to_owned(),
            ]
            .into_iter()
            .filter(|value| !value.is_empty())
            .collect::<Vec<_>>()
            .join(", ")
        }
        "reference" => [
            authors.to_owned(),
            if year.is_empty() {
                String::new()
            } else {
                format!("({year})")
            },
            p["title"].as_str().unwrap_or("").to_owned(),
            p["journal"].as_str().unwrap_or("").to_owned(),
            p["doi"]
                .as_str()
                .filter(|value| !value.is_empty())
                .map(|value| format!("https://doi.org/{value}"))
                .unwrap_or_default(),
        ]
        .into_iter()
        .filter(|v| !v.is_empty())
        .collect::<Vec<String>>()
        .join(". "),
        "latex" => format!("\\cite{{{}}}", p["key"].as_str().unwrap_or("")),
        _ => bail!("不支持的引用格式"),
    })
}

fn stable_digest(value: &Value) -> Result<String> {
    fn stable(v: &Value) -> Value {
        match v {
            Value::Object(m) => {
                let mut keys = m.keys().collect::<Vec<_>>();
                keys.sort();
                Value::Object(
                    keys.into_iter()
                        .map(|k| (k.clone(), stable(&m[k])))
                        .collect(),
                )
            }
            Value::Array(a) => Value::Array(a.iter().map(stable).collect()),
            _ => v.clone(),
        }
    }
    Ok(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&stable(value))?)
    ))
}
fn inspect_source(root: &Path, source: &Path) -> Result<(Vec<u8>, String)> {
    if !source.is_absolute()
        || source
            .extension()
            .and_then(|v| v.to_str())
            .is_none_or(|v| !v.eq_ignore_ascii_case("pdf"))
    {
        bail!("收录文件不可用")
    }
    let canonical = source.canonicalize()?;
    if canonical.starts_with(root.canonicalize().unwrap_or_else(|_| root.to_path_buf())) {
        bail!("不能收录当前文献库内的文件")
    }
    let meta = fs::symlink_metadata(source)?;
    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > 190 * 1024 * 1024 {
        bail!("收录文件不可用")
    }
    let bytes = fs::read(canonical)?;
    if !bytes.starts_with(b"%PDF-") {
        bail!("收录文件不可用")
    }
    let hash = format!("{:x}", Sha256::digest(&bytes));
    Ok((bytes, hash))
}
