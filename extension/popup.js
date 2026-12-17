"use strict";

const FIELD_LIMITS = Object.freeze({
  title: 1600, authors: 3000, year: 4, journal: 600,
  doi: 400, arxiv: 128, pmid: 16, url: 4096, pdfURL: 4096
});

function cleanText(value, limit) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, limit);
}

function safePublicURL(value) {
  try {
    let url = new URL(String(value || ""));
    if (url.hostname === "scholar.google.com" && url.pathname === "/scholar_url" && url.searchParams.get("url")) {
      url = new URL(url.searchParams.get("url"));
    }
    if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return "";
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (!host || host === "localhost" || host === "[::1]" || host.endsWith(".local") || host.endsWith(".internal")) return "";
    if (/^(?:127|10|0)\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return "";
    const private172 = host.match(/^172\.(\d{1,3})\./);
    if (private172 && Number(private172[1]) >= 16 && Number(private172[1]) <= 31) return "";
    if (/^\[?(?:fc|fd|fe80):/i.test(host)) return "";
    const secret = /^(?:utm_.+|gclid|fbclid|mc_.+|ref_|referrer|source|session|sid|token|access_token|api_?key|auth|authorization|code|cookie|credential|key|password|signature|policy|expires|key-pair-id|x-amz-.+|x-goog-.+)$/i;
    for (const name of Array.from(url.searchParams.keys())) if (secret.test(name)) url.searchParams.delete(name);
    url.hash = "";
    return url.href.length <= FIELD_LIMITS.url ? url.href : "";
  } catch (_) { return ""; }
}

function normalizeCandidate(input) {
  const row = {};
  for (const [name, limit] of Object.entries(FIELD_LIMITS)) {
    if (input[name] == null) continue;
    const value = name === "url" || name === "pdfURL" ? safePublicURL(input[name]) : cleanText(input[name], limit);
    if (value && new TextEncoder().encode(value).length <= limit) row[name] = value;
  }
  if (!row.title || !row.url) return null;
  if (row.year && !/^\d{4}$/.test(row.year)) delete row.year;
  return row;
}

function buildImportURL(input) {
  const row = normalizeCandidate(input);
  if (!row) return "";
  const query = Object.keys(FIELD_LIMITS)
    .filter((name) => row[name])
    .map((name) => `${encodeURIComponent(name)}=${encodeURIComponent(row[name])}`)
    .join("&");
  const href = `refshelf://import?${query}`;
  return new TextEncoder().encode(href).length <= 24576 ? href : "";
}

// This function is serialized by chrome.scripting and therefore deliberately has no outer dependencies.
function extractPage() {
  const limits = { title: 1600, authors: 3000, year: 4, journal: 600, doi: 400, arxiv: 128, pmid: 16, url: 4096, pdfURL: 4096 };
  const text = (value, limit) => String(value || "").replace(/\s+/g, " ").trim().slice(0, limit);
  const safeURL = (value) => {
    if (!value || !String(value).trim()) return "";
    try {
      let url = new URL(String(value || ""), location.href);
      if (url.hostname === "scholar.google.com" && url.pathname === "/scholar_url" && url.searchParams.get("url")) url = new URL(url.searchParams.get("url"));
      if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return "";
      const host = url.hostname.toLowerCase().replace(/\.$/, "");
      if (!host || host === "localhost" || host === "[::1]" || host.endsWith(".local") || host.endsWith(".internal")) return "";
      if (/^(?:127|10|0)\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return "";
      const private172 = host.match(/^172\.(\d{1,3})\./);
      if (private172 && +private172[1] >= 16 && +private172[1] <= 31) return "";
      if (/^\[?(?:fc|fd|fe80):/i.test(host)) return "";
      const secret = /^(?:utm_.+|gclid|fbclid|mc_.+|ref_|referrer|source|session|sid|token|access_token|api_?key|auth|authorization|code|cookie|credential|key|password|signature|policy|expires|key-pair-id|x-amz-.+|x-goog-.+)$/i;
      for (const name of Array.from(url.searchParams.keys())) if (secret.test(name)) url.searchParams.delete(name);
      url.hash = "";
      return url.href.length <= limits.url ? url.href : "";
    } catch (_) { return ""; }
  };
  const metaAll = (...names) => {
    const wanted = new Set(names.map((name) => name.toLowerCase()));
    return Array.from(document.querySelectorAll("meta[name], meta[property]"))
      .filter((node) => wanted.has(String(node.getAttribute("name") || node.getAttribute("property")).toLowerCase()))
      .map((node) => text(node.content, 3000)).filter(Boolean);
  };
  const meta = (...names) => metaAll(...names)[0] || "";
  const year = (value) => (String(value || "").match(/(?:18|19|20|21)\d{2}/) || [""])[0];
  const identifier = (value, kind) => {
    const raw = text(value, 4096);
    if (kind === "doi") return (raw.match(/10\.\d{4,9}\/[^\s?#]+/i)?.[0] || "").replace(/[.,;:]+$/, "");
    if (kind === "pmid") return raw.match(/^(?:PMID\s*:\s*|https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/)?([1-9]\d{0,11})\/?$/i)?.[1] || "";
    return raw.match(/^(?:arXiv\s*:\s*|https?:\/\/arxiv\.org\/(?:abs|pdf)\/)?((?:\d{4}\.\d{4,5}|[a-z][a-z0-9.+-]*(?:\.[a-z][a-z0-9.+-]*)?\/\d{7})(?:v\d+)?)(?:\.pdf)?$/i)?.[1] || "";
  };
  const finalize = (candidate) => {
    const row = {};
    for (const [name, limit] of Object.entries(limits)) {
      const value = name === "url" || name === "pdfURL" ? safeURL(candidate[name]) : text(candidate[name], limit);
      if (value) row[name] = value;
    }
    if (!row.title || !row.url) return null;
    if (row.year && !/^\d{4}$/.test(row.year)) delete row.year;
    return row;
  };

  if (/^(?:scholar\.)?google\./i.test(location.hostname) && location.pathname.startsWith("/scholar")) {
    const candidates = Array.from(document.querySelectorAll(".gs_r.gs_or, .gs_r[data-cid]")).slice(0, 30).map((item) => {
      const link = item.querySelector(".gs_rt a[href]");
      const byline = text(item.querySelector(".gs_a")?.textContent, 3000);
      const pieces = byline.split(/\s+-\s+/);
      const pdf = item.querySelector(".gs_or_ggsm a[href]")?.href || "";
      return finalize({
        title: link?.textContent, authors: text(pieces[0], limits.authors).replace(/\s*,\s*/g, "; "),
        year: year(byline), journal: text(pieces.slice(1).join(" · "), limits.journal),
        doi: identifier(link?.href, "doi"), url: link?.href, pdfURL: pdf
      });
    }).filter(Boolean);
    return { kind: "scholar", candidates };
  }

  const pageURL = safeURL(location.href);
  if (/^(?:www\.)?arxiv\.org$/i.test(location.hostname) && /^\/abs\//.test(location.pathname)) {
    const arxiv = identifier(location.pathname.slice(5), "arxiv") || identifier(meta("citation_arxiv_id"), "arxiv");
    const candidate = finalize({
      title: meta("citation_title") || document.querySelector("h1.title")?.textContent?.replace(/^Title:\s*/i, ""),
      authors: metaAll("citation_author").join("; ") || Array.from(document.querySelectorAll(".authors a")).map((a) => text(a.textContent, 300)).join("; "),
      year: year(meta("citation_date", "dc.date") || document.querySelector(".dateline")?.textContent),
      journal: meta("citation_journal_title"), doi: identifier(meta("citation_doi"), "doi"), arxiv,
      url: pageURL, pdfURL: arxiv ? `https://arxiv.org/pdf/${arxiv}` : ""
    });
    return { kind: "page", candidates: candidate ? [candidate] : [] };
  }

  let article = null;
  for (const script of Array.from(document.querySelectorAll('script[type="application/ld+json"]'))) {
    if (!script.textContent || script.textContent.length > 262144) continue;
    try {
      const root = JSON.parse(script.textContent);
      const queue = Array.isArray(root) ? [...root] : [root];
      while (queue.length) {
        const item = queue.shift();
        if (!item || typeof item !== "object") continue;
        const types = Array.isArray(item["@type"]) ? item["@type"] : [item["@type"]];
        if (types.some((type) => /^(?:ScholarlyArticle|MedicalScholarlyArticle)$/i.test(type || ""))) { article = item; break; }
        if (Array.isArray(item["@graph"])) queue.push(...item["@graph"]);
      }
    } catch (_) { /* Invalid structured data is ignored. */ }
    if (article) break;
  }
  const authors = (value) => (Array.isArray(value) ? value : value ? [value] : []).map((author) =>
    text(typeof author === "string" ? author : author?.name || [author?.familyName, author?.givenName].filter(Boolean).join(", "), 500)
  ).filter(Boolean).join("; ");
  const publication = typeof article?.isPartOf === "object" ? article.isPartOf.name : "";
  const ids = [article?.identifier].flat().map(item => item?.value || item);
  const candidate = finalize({
    title: meta("citation_title", "dc.title", "dcterms.title") || article?.headline || article?.name,
    authors: metaAll("citation_author", "dc.creator", "dcterms.creator").join("; ") || authors(article?.author),
    year: year(meta("citation_publication_date", "citation_date", "dc.date", "dcterms.date") || article?.datePublished),
    journal: meta("citation_journal_title", "dc.source", "dcterms.ispartof") || publication,
    doi: identifier(meta("citation_doi", "dc.identifier", "dcterms.identifier") || ids.join(" "), "doi"),
    arxiv: identifier(meta("citation_arxiv_id"), "arxiv") || ids.map(id => identifier(id, "arxiv")).find(Boolean),
    pmid: identifier(meta("citation_pmid"), "pmid") || ids.filter(id => /^(pmid:|https?:\/\/pubmed\.)/i.test(id)).map(id => identifier(id, "pmid")).find(Boolean),
    url: pageURL, pdfURL: meta("citation_pdf_url") || article?.encoding?.contentUrl
  });
  return { kind: "page", candidates: candidate ? [candidate] : [] };
}

function render(result) {
  const status = document.getElementById("status");
  const results = document.getElementById("results");
  const action = document.getElementById("import");
  const candidates = (result?.candidates || []).map(normalizeCandidate).filter(Boolean);
  results.replaceChildren();
  action.hidden = true;
  action.removeAttribute("href");
  if (!candidates.length) {
    status.textContent = "当前页面没有可用的公开论文题录。";
    return;
  }
  status.textContent = result.kind === "scholar" ? "选择一条搜索结果" : "已找到当前论文";
  candidates.forEach((candidate, index) => {
    const label = document.createElement("label");
    label.className = "paper";
    const radio = document.createElement("input");
    radio.type = "radio"; radio.name = "paper"; radio.value = String(index);
    const detail = document.createElement("span");
    const title = document.createElement("strong"); title.textContent = candidate.title;
    const meta = document.createElement("small"); meta.textContent = [candidate.authors, candidate.year, candidate.journal].filter(Boolean).join(" · ");
    detail.append(title, meta); label.append(radio, detail); results.append(label);
    radio.addEventListener("change", () => {
      const href = buildImportURL(candidate);
      if (href) { action.href = href; action.hidden = false; }
      else { action.hidden = true; action.removeAttribute("href"); status.textContent = "这条题录过长，无法安全交接。"; }
    });
  });
  if (candidates.length === 1) results.querySelector("input").click();
}

async function initialize() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error("missing active tab");
    const [execution] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: extractPage });
    render(execution?.result);
  } catch (_) {
    document.getElementById("status").textContent = "无法读取此页面。请打开公开论文页面后重试。";
  }
}

if (typeof chrome !== "undefined" && chrome.scripting && typeof document !== "undefined") initialize();
