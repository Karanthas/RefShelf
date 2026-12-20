use super::{Agent, Grant, fold, link};
use anyhow::{Result, anyhow, bail};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant, SystemTime},
};
use uuid::Uuid;

const DISABLED: &str = "research_disabled · 请在设置中开启跨论文查证，或使用单篇查证。";
const UNAVAILABLE: &str = "research_unavailable · 研究进程不可用，请使用单篇查证。";
const AUTHORIZATION: &str = "authorization_required · 请重新授权项目的题录和原文。";
const STALE: &str = "stale_evidence · 原文或位置已变化，请重新检索。";
const INVALID_CURSOR: &str = "invalid_cursor · 请用原检索词重新查询。";
const INVALID_REQUEST: &str = "invalid_request · 请核对研究操作和参数。";

#[derive(Clone)]
struct Anchor {
    id: String,
    hash: String,
    page: i64,
    ordinal: i64,
    fingerprint: String,
    terms: Vec<String>,
}

struct Results {
    hits: Vec<Anchor>,
    limit: usize,
    in_scope: usize,
    matched: usize,
    gaps: Vec<Value>,
    offset: usize,
}

impl Results {
    fn coverage(&self) -> Value {
        let count = |state: &str| self.gaps.iter().filter(|gap| gap["state"] == state).count();
        json!({
            "inScope":self.in_scope, "complete":self.in_scope - self.gaps.len(),
            "partial":count("partial"), "unindexed":count("unindexed"),
            "noPdf":count("noPdf"), "matchedPapers":self.matched
        })
    }
}

#[derive(PartialEq)]
struct PdfStamp {
    identity: (u64, u64),
    len: u64,
    modified: SystemTime,
    hash: String,
}

enum PdfGap {
    Missing,
    Changed,
}

impl PdfGap {
    fn report(&self, id: &str, key: &str) -> Value {
        match self {
            Self::Missing => json!({"id":id,"key":key,"state":"noPdf"}),
            Self::Changed => {
                json!({"id":id,"key":key,"state":"unindexed","reason":"attachment_changed"})
            }
        }
    }
}

#[derive(Default)]
pub(super) struct ResearchSession {
    generation: Option<String>,
    evidence: HashMap<String, Anchor>,
    cursors: HashMap<String, Results>,
    verified: HashMap<String, PdfStamp>,
}

pub fn run_worker() -> Result<()> {
    let rows: Vec<[usize; 2]> = serde_json::from_reader(std::io::stdin())?;
    let mut best = BTreeMap::<usize, usize>::new();
    for (index, [paper, mask]) in rows.iter().copied().enumerate() {
        if mask == 0 || mask > 255 {
            bail!(INVALID_REQUEST)
        }
        if best
            .get(&paper)
            .is_some_and(|prior| rows[*prior][1].count_ones() >= mask.count_ones())
        {
            continue;
        }
        best.insert(paper, index);
    }
    let mut order = best.into_values().collect::<Vec<_>>();
    order.sort_by_key(|index| (std::cmp::Reverse(rows[*index][1].count_ones()), *index));
    serde_json::to_writer(std::io::stdout(), &order)?;
    Ok(())
}

impl Agent<'_> {
    pub(super) fn research_request(&mut self, args: &Value) -> Result<Value> {
        let grant = self.research_grant(None)?;
        let generation = self.research.generation.clone();
        let result = if args["op"] == "research.inspect" {
            self.inspect(args)
        } else {
            self.research_search(args, &grant)
        };
        let output = match result {
            Ok(value) => value,
            Err(error) => {
                self.research_grant(generation.as_deref())?;
                let message = error.to_string();
                if [
                    DISABLED,
                    AUTHORIZATION,
                    STALE,
                    INVALID_CURSOR,
                    INVALID_REQUEST,
                ]
                .contains(&message.as_str())
                {
                    return Err(error);
                }
                bail!(UNAVAILABLE)
            }
        };
        self.research_grant(generation.as_deref())?;
        Ok(output)
    }

    fn research_generation(&self) -> Result<Option<String>> {
        let base = self
            .research_base
            .as_ref()
            .ok_or_else(|| anyhow!(DISABLED))?;
        let value =
            crate::system::preferences(base).map_err(|_| anyhow!(DISABLED))?["researchGeneration"]
                .as_str()
                .filter(|value| !value.is_empty())
                .map(str::to_owned);
        Ok(value)
    }

    fn research_grant(&mut self, expected: Option<&str>) -> Result<Grant> {
        let Some(generation) = self.research_generation()? else {
            self.research = ResearchSession::default();
            bail!(DISABLED)
        };
        if self.research.generation.as_deref() != Some(&generation) {
            self.research = ResearchSession {
                generation: Some(generation.clone()),
                ..Default::default()
            };
        }
        if expected.is_some_and(|value| value != generation) {
            bail!(DISABLED)
        }
        let grant = self
            .check_grant("metadata", &[], &[])
            .map_err(|_| anyhow!(AUTHORIZATION))?;
        if !grant
            .permissions
            .iter()
            .any(|permission| permission == "evidence")
        {
            self.research = ResearchSession::default();
            bail!(AUTHORIZATION)
        }
        Ok(grant)
    }

    fn research_search(&mut self, args: &Value, grant: &Grant) -> Result<Value> {
        let keys = args.as_object().ok_or_else(|| anyhow!(INVALID_REQUEST))?;
        let mut result = if let Some(cursor) = args.get("cursor") {
            if keys.len() != 2 {
                bail!(INVALID_CURSOR)
            }
            self.research
                .cursors
                .remove(cursor.as_str().ok_or_else(|| anyhow!(INVALID_CURSOR))?)
                .ok_or_else(|| anyhow!(INVALID_CURSOR))?
        } else {
            if keys
                .keys()
                .any(|key| !["op", "terms", "ids", "limit"].contains(&key.as_str()))
            {
                bail!(INVALID_REQUEST)
            }
            let raw = args["terms"]
                .as_array()
                .ok_or_else(|| anyhow!(INVALID_REQUEST))?;
            if !(1..=8).contains(&raw.len()) {
                bail!(INVALID_REQUEST)
            }
            let mut terms = Vec::new();
            let mut needles = Vec::new();
            for value in raw {
                let term = value
                    .as_str()
                    .filter(|text| text.len() <= 512)
                    .ok_or_else(|| anyhow!(INVALID_REQUEST))?
                    .trim();
                if term.is_empty() || term.contains('\0') {
                    bail!(INVALID_REQUEST)
                }
                let needle = fold(term);
                if !needles.contains(&needle) {
                    needles.push(needle);
                    terms.push(term.to_owned());
                }
            }
            let limit = args.get("limit").map_or(Ok(5), |value| {
                value
                    .as_u64()
                    .filter(|value| (1..=20).contains(value))
                    .map(|v| v as usize)
                    .ok_or_else(|| anyhow!(INVALID_REQUEST))
            })?;
            let mut ids = grant.ids.clone();
            if let Some(scope) = args.get("ids") {
                ids = scope
                    .as_array()
                    .filter(|values| !values.is_empty())
                    .ok_or_else(|| anyhow!(AUTHORIZATION))?
                    .iter()
                    .map(|value| {
                        value
                            .as_str()
                            .map(str::to_owned)
                            .ok_or_else(|| anyhow!(AUTHORIZATION))
                    })
                    .collect::<Result<Vec<_>>>()?;
                if ids.iter().any(|id| !grant.ids.contains(id))
                    || ids.iter().collect::<HashSet<_>>().len() != ids.len()
                {
                    bail!(AUTHORIZATION)
                }
            }
            if ids.is_empty() {
                bail!(AUTHORIZATION)
            }
            ids.sort();
            self.candidates(&ids, &terms, &needles, limit)?
        };
        let mut items = Vec::new();
        while result.offset < result.hits.len() && items.len() < result.limit {
            let hit = &result.hits[result.offset];
            result.offset += 1;
            if let Some(gap) = self.pdf_gap(&hit.id, &hit.hash, false)? {
                // The attachment may have changed since ranking or a previous page.
                let paper = self.paper(&hit.id)?;
                let report = gap.report(
                    &hit.id,
                    paper["key"].as_str().ok_or_else(|| anyhow!(STALE))?,
                );
                if let Some(partial) = result.gaps.iter_mut().find(|g| g["id"] == hit.id) {
                    *partial = report;
                } else {
                    result.gaps.push(report);
                }
                result.matched -= 1;
                continue;
            }
            let token = format!("ev_{}", Uuid::new_v4());
            items.push(self.describe(hit, &token, false)?);
            self.research.evidence.insert(token, hit.clone());
        }
        let mut output = json!({
            "items":items,
            "coverage":result.coverage(),
            "gaps":result.gaps,
            "incomplete":!result.gaps.is_empty(),
            "truncated":result.offset < result.hits.len()
        });
        if result.offset < result.hits.len() {
            let cursor = format!("cursor_{}", Uuid::new_v4());
            self.research.cursors.insert(cursor.clone(), result);
            output["nextCursor"] = json!(cursor);
        }
        Ok(output)
    }

    fn pdf_gap(&mut self, id: &str, hash: &str, force: bool) -> Result<Option<PdfGap>> {
        let (file, identity, meta) = match self.store.open_pdf(id) {
            Ok(pdf) => pdf,
            Err(error)
                if error
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
            {
                self.research.verified.remove(id);
                return Ok(Some(PdfGap::Missing));
            }
            Err(error) => return Err(error),
        };
        let stamp = meta
            .modified()
            .ok()
            .filter(|_| identity.0 != 0 && identity.1 != 0 && !hash.is_empty())
            .map(|modified| PdfStamp {
                identity,
                len: meta.len(),
                modified,
                hash: hash.to_owned(),
            });
        if !force && stamp.is_some() && self.research.verified.get(id) == stamp.as_ref() {
            return Ok(None);
        }
        self.research.verified.remove(id);
        if !crate::store::matches_hash(&file, meta.len() as usize, hash)? {
            return Ok(Some(PdfGap::Changed));
        }
        if let Some(stamp) = stamp {
            self.research.verified.insert(id.to_owned(), stamp);
        }
        Ok(None)
    }

    fn candidates(
        &mut self,
        ids: &[String],
        terms: &[String],
        needles: &[String],
        limit: usize,
    ) -> Result<Results> {
        let store = self.store;
        let generation = self.research.generation.clone();
        let has_index: bool = store.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('win_pages') WHERE name='parser')
                AND EXISTS(SELECT 1 FROM sqlite_schema WHERE name='win_blocks')",
            [],
            |row| row.get(0),
        )?;
        let mut gaps = Vec::new();
        let mut hits = Vec::new();
        let mut ranks = Vec::new();
        let mut checked = Instant::now();
        for batch in ids.chunks(32) {
            self.research_grant(generation.as_deref())?;
            let mut readable = Vec::new();
            for id in batch {
                let (key, hash, pages): (String, String, i64) = store.db.query_row(
                    "SELECT key,hash,pages FROM papers WHERE id=? AND trashed=0",
                    [id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )?;
                let gap = if pages == 0 {
                    Some(PdfGap::Missing)
                } else {
                    self.pdf_gap(id, &hash, false)?
                };
                if let Some(gap) = gap {
                    gaps.push(gap.report(id, &key));
                    continue;
                }
                let (done, usable): (i64, bool) = if has_index {
                    store.db.query_row(
                        "SELECT count(*) FILTER(WHERE status='done'),
                                coalesce(max(EXISTS(SELECT 1 FROM win_blocks b
                                  WHERE b.id=p.id AND b.page=p.page AND trim(b.text)<>'')),0)
                             FROM win_pages p WHERE p.id=? AND hash=? AND parser>=?
                              AND page BETWEEN 1 AND ? AND status IN ('done','partial')",
                        params![id, hash, crate::index::VERSION, pages],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )?
                } else {
                    (0, false)
                };
                let state = if usable {
                    readable.push(id);
                    if done == pages {
                        continue;
                    }
                    "partial"
                } else {
                    "unindexed"
                };
                gaps.push(json!({"id":id,"key":key,"state":state}));
            }
            if readable.is_empty() {
                continue;
            }
            // Stream only authorized blocks. Keep the earliest candidate for each score per paper.
            let mut statement = store.db.prepare(
                "SELECT b.id,p.hash,b.page,b.ordinal,b.text,b.box,b.ocr,b.corrected,b.confidence
                 FROM win_blocks b JOIN win_pages p USING(id,page)
                 JOIN papers a ON a.id=p.id AND a.hash=p.hash AND a.trashed=0
                 WHERE b.id IN (SELECT value FROM json_each(?)) AND p.parser>=?
                    AND p.status IN ('done','partial') AND b.page BETWEEN 1 AND a.pages
                 ORDER BY b.id,b.page,b.ordinal",
            )?;
            let mut rows = statement.query(params![
                serde_json::to_string(&readable)?,
                crate::index::VERSION
            ])?;
            let mut seen = HashSet::new();
            while let Some(row) = rows.next()? {
                if checked.elapsed() >= Duration::from_millis(150) {
                    self.research_grant(generation.as_deref())?;
                    checked = Instant::now();
                }
                let text: String = row.get(4)?;
                let body = text.to_lowercase();
                let mut mask = 0usize;
                for (i, term) in needles.iter().enumerate() {
                    if body.contains(term) {
                        mask |= 1 << i;
                    }
                }
                if mask == 0 {
                    continue;
                }
                let id: String = row.get(0)?;
                let slot = ids.binary_search(&id).map_err(|_| anyhow!(AUTHORIZATION))?;
                if !seen.insert((slot, mask.count_ones())) {
                    continue;
                }
                let area: Value = serde_json::from_str(&row.get::<_, String>(5)?)?;
                hits.push(Anchor {
                    id,
                    hash: row.get(1)?,
                    page: row.get(2)?,
                    ordinal: row.get(3)?,
                    fingerprint: fingerprint(&text, &area, row.get(6)?, row.get(7)?, row.get(8)?),
                    terms: terms
                        .iter()
                        .enumerate()
                        .filter(|(i, _)| mask & (1 << i) != 0)
                        .map(|(_, term)| term.clone())
                        .collect(),
                });
                ranks.push([slot, mask]);
            }
        }
        self.research_grant(generation.as_deref())?;
        let order = self.rank(&ranks)?;
        if order.len() != hits.iter().map(|hit| &hit.id).collect::<HashSet<_>>().len()
            || order.iter().any(|index| *index >= hits.len())
            || order.len()
                != order
                    .iter()
                    .map(|index| &hits[*index].id)
                    .collect::<HashSet<_>>()
                    .len()
        {
            bail!(UNAVAILABLE)
        }
        let matched = order.len();
        Ok(Results {
            hits: order.into_iter().map(|index| hits[index].clone()).collect(),
            limit,
            in_scope: ids.len(),
            matched,
            gaps,
            offset: 0,
        })
    }

    fn rank(&mut self, rows: &[[usize; 2]]) -> Result<Vec<usize>> {
        let executable = self
            .research_executable
            .as_ref()
            .ok_or_else(|| anyhow!(UNAVAILABLE))?;
        let mut command = Command::new(executable);
        command
            .arg("--research-worker")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        let mut child = command.env_clear().spawn()?;
        let stdin = child.stdin.take().ok_or_else(|| anyhow!(UNAVAILABLE))?;
        let stdout = child.stdout.take().ok_or_else(|| anyhow!(UNAVAILABLE))?;
        // Keep both pipe operations inside the timeout, including a worker that never reads stdin.
        thread::scope(|scope| {
            let io = scope.spawn(move || -> Result<Vec<usize>> {
                serde_json::to_writer(stdin, rows)?;
                Ok(serde_json::from_reader(stdout)?)
            });
            let started = Instant::now();
            let generation = self.research.generation.clone();
            loop {
                match child.try_wait() {
                    Ok(Some(status)) if status.success() => {
                        return io.join().map_err(|_| anyhow!(UNAVAILABLE))?;
                    }
                    Ok(Some(_)) => bail!(UNAVAILABLE),
                    Ok(None)
                        if started.elapsed() < Duration::from_secs(15)
                            && self.research_grant(generation.as_deref()).is_ok() =>
                    {
                        thread::sleep(Duration::from_millis(25))
                    }
                    _ => {
                        let _ = child.kill();
                        let _ = child.wait();
                        bail!(UNAVAILABLE)
                    }
                }
            }
        })
    }

    fn inspect(&mut self, args: &Value) -> Result<Value> {
        if args.as_object().is_none_or(|value| value.len() != 2) {
            bail!(INVALID_REQUEST)
        }
        let token = args["evidenceId"]
            .as_str()
            .ok_or_else(|| anyhow!(INVALID_REQUEST))?;
        let hit = self
            .research
            .evidence
            .get(token)
            .cloned()
            .ok_or_else(|| anyhow!(STALE))?;
        if self.pdf_gap(&hit.id, &hit.hash, true)?.is_some() {
            bail!(STALE)
        }
        self.describe(&hit, token, true)
    }

    fn describe(&self, hit: &Anchor, token: &str, inspect: bool) -> Result<Value> {
        let paper = self.paper(&hit.id)?;
        if paper["trashed"] != false || paper["hash"] != hit.hash {
            bail!(STALE)
        }
        let mut statement = self.store.db.prepare("SELECT b.ordinal,b.text,b.box,b.ocr,b.corrected,b.confidence FROM win_blocks b JOIN win_pages p USING(id,page) WHERE b.id=? AND p.hash=? AND b.page=? AND p.parser>=? AND p.status IN ('done','partial') AND b.ordinal BETWEEN ? AND ? ORDER BY b.ordinal")?;
        let rows = statement
            .query_map(
                params![
                    hit.id,
                    hit.hash,
                    hit.page,
                    crate::index::VERSION,
                    hit.ordinal - 1,
                    hit.ordinal + 1
                ],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, Option<f64>>(5)?,
                    ))
                },
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let row = rows
            .iter()
            .find(|row| row.0 == hit.ordinal)
            .ok_or_else(|| anyhow!(STALE))?;
        let box_value: Value = serde_json::from_str(&row.2)?;
        if fingerprint(&row.1, &box_value, row.3, row.4, row.5) != hit.fingerprint {
            bail!(STALE)
        }
        let target = if row.4 != 0 || row.5.unwrap_or(if row.3 != 0 { 0.0 } else { 1.0 }) >= 0.8 {
            box_value.as_array()
        } else {
            None
        };
        let mut result = json!({"evidenceId":token,"id":hit.id,"key":paper["key"],"title":paper["title"],"hash":hit.hash,"page":hit.page,"section":cached_section(self.store,hit)?,"ocr":row.3!=0,"corrected":row.4!=0,"box":target,"url":link(&paper,hit.page as u32,target)});
        if inspect {
            result["before"] = json!(
                rows.iter()
                    .filter(|row| row.0 == hit.ordinal - 1)
                    .map(|row| row.1.clone())
                    .collect::<Vec<_>>()
            );
            result["text"] = json!(row.1);
            result["after"] = json!(
                rows.iter()
                    .filter(|row| row.0 == hit.ordinal + 1)
                    .map(|row| row.1.clone())
                    .collect::<Vec<_>>()
            );
            result["contextUnit"] = json!("block");
        } else {
            let mut start = 0;
            if row.1.chars().nth(500).is_some() {
                let body = row.1.to_lowercase();
                let term = fold(&hit.terms[0]);
                if let Some(at) = body.find(&term) {
                    let margin = 120.min(500usize.saturating_sub(term.chars().count()));
                    start = body[..at].chars().count().saturating_sub(margin);
                }
            }
            let excerpt = row.1.chars().skip(start).take(500).collect::<String>();
            result["text"] = json!(excerpt);
            result["excerptTruncated"] = json!(excerpt != row.1);
            result["matchedTerms"] = json!(hit.terms);
        }
        Ok(result)
    }
}

fn cached_section(store: &crate::Store, hit: &Anchor) -> Result<Value> {
    let raw = store
        .db
        .query_row(
            "SELECT value FROM store_settings WHERE key=?",
            [format!("outline:{}", hit.hash)],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let items = raw
        .and_then(|value| serde_json::from_str::<Vec<Value>>(&value).ok())
        .unwrap_or_default();
    let mut section = items
        .iter()
        .filter(|item| {
            item["page"]
                .as_i64()
                .is_some_and(|page| page > 0 && page < hit.page)
        })
        .max_by_key(|item| item["page"].as_i64());
    let mut headings = items
        .iter()
        .filter(|item| item["page"] == hit.page)
        .peekable();
    if headings.peek().is_some() {
        let mut statement = store.db.prepare(
            "SELECT ordinal,text FROM win_blocks WHERE id=? AND page=? ORDER BY ordinal",
        )?;
        let mut positions = HashMap::<String, Vec<i64>>::new();
        let mut rows = statement.query(params![hit.id, hit.page])?;
        while let Some(row) = rows.next()? {
            positions
                .entry(fold(&row.get::<_, String>(1)?))
                .or_default()
                .push(row.get(0)?);
        }
        let mut previous = -1;
        for item in headings {
            let title = fold(item["title"].as_str().unwrap_or_default());
            let Some(matches) = positions.get(&title) else {
                return Ok(json!([]));
            };
            let start = match item["elementIndex"].as_i64() {
                Some(index) if matches.contains(&index) => index,
                _ if matches.len() == 1 => matches[0],
                _ => return Ok(json!([])),
            };
            if title.is_empty() || start <= previous {
                return Ok(json!([]));
            }
            previous = start;
            if start <= hit.ordinal {
                section = Some(item);
            }
        }
    }
    Ok(match section.map(|item| &item["path"]) {
        Some(Value::Array(path)) => Value::Array(path.clone()),
        Some(Value::String(path)) => Value::Array(path.split(" > ").map(Value::from).collect()),
        _ => json!([]),
    })
}

fn fingerprint(
    text: &str,
    box_value: &Value,
    ocr: i64,
    corrected: i64,
    confidence: Option<f64>,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(
        serde_json::to_vec(&json!([text, box_value, ocr, corrected, confidence]))
            .unwrap_or_default(),
    );
    format!("{:x}", hasher.finalize())
}
