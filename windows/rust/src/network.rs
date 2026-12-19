use anyhow::{Context, Result, bail, ensure};
use std::{
    fs,
    net::{IpAddr, ToSocketAddrs},
    path::PathBuf,
    process::Command,
};
use url::Url;

pub fn safe_url(raw: &str) -> Result<Url> {
    let url = Url::parse(raw)?;
    ensure!(
        raw.len() <= 4096
            && url.scheme() == "https"
            && url.port().is_none()
            && url.password().is_none()
            && url.username().is_empty(),
        "来源地址无效"
    );
    let host = url.domain().context("来源需使用公开域名")?;
    ensure!(
        host.contains('.')
            && !host.ends_with('.')
            && ![
                ".local",
                ".localhost",
                ".internal",
                ".home",
                ".lan",
                ".localdomain",
                ".invalid"
            ]
            .iter()
            .any(|s| host.ends_with(s)),
        "来源需使用公开域名"
    );
    Ok(url)
}

fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let [a, b, c, _] = v.octets();
            !(v.is_private()
                || v.is_loopback()
                || v.is_link_local()
                || v.is_documentation()
                || a == 0
                || a >= 224
                || (a == 100 && (64..=127).contains(&b))
                || (a == 198 && matches!(b, 18 | 19))
                || (a == 192 && ((b == 0 && c == 0) || (b == 88 && c == 99))))
        }
        IpAddr::V6(v) => {
            let [a, b, ..] = v.segments();
            (0x2000..0x4000).contains(&a)
                && a != 0x2002
                && !(a == 0x2001 && (b < 0x200 || b == 0xdb8))
        }
    }
}

fn metadata_type(url: &Url) -> Result<&'static str> {
    match (url.domain(), url.path()) {
        (Some("api.crossref.org"), p) if p.starts_with("/works/10.") => Ok("application/json"),
        (Some("export.arxiv.org"), "/api/query") => Ok("application/atom+xml"),
        (Some("eutils.ncbi.nlm.nih.gov"), "/entrez/eutils/esummary.fcgi") => Ok("application/json"),
        _ => bail!("不支持的书目来源"),
    }
}

pub(crate) fn curl() -> Result<Command> {
    #[cfg(not(all(not(windows), debug_assertions)))]
    let mut cmd = Command::new(
        PathBuf::from(std::env::var_os("SystemRoot").context("找不到系统网络组件")?)
            .join("System32/curl.exe"),
    );
    #[cfg(all(not(windows), debug_assertions))]
    let mut cmd = Command::new(PathBuf::from("/usr/bin/curl"));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.args([
        "-q",
        "--silent",
        "--show-error",
        "--globoff",
        "--noproxy",
        "*",
        "--proto",
        "=https",
    ]);
    Ok(cmd)
}

// Pin the resolved address on every hop. Never let curl follow a redirect itself.
pub fn fetch(raw: &str, metadata: bool) -> Result<Vec<u8>> {
    let mut url = safe_url(raw)?;
    let limit = if metadata {
        2 * 1024 * 1024
    } else {
        100 * 1024 * 1024
    };
    let temp = tempfile::tempdir()?;
    let output = temp.path().join("response");
    for _ in 0..5 {
        let accept = if metadata {
            metadata_type(&url)?
        } else {
            "application/pdf"
        };
        let host = url.domain().context("来源无效")?;
        let addresses = (host, 443)
            .to_socket_addrs()?
            .map(|s| s.ip())
            .collect::<Vec<_>>();
        ensure!(
            !addresses.is_empty() && addresses.iter().copied().all(public),
            "仅支持公开网络地址"
        );
        let ip = match addresses
            .iter()
            .find(|a| a.is_ipv4())
            .unwrap_or(&addresses[0])
        {
            IpAddr::V4(v) => v.to_string(),
            IpAddr::V6(v) => format!("[{v}]"),
        };
        let response = curl()?
            .args([
                "--max-time",
                "30",
                "--max-filesize",
                &limit.to_string(),
                "--resolve",
                &format!("{host}:443:{ip}"),
                "--header",
                &format!("Accept: {accept}"),
                "--user-agent",
                "RefShelf/1.0",
                "--output",
            ])
            .arg(&output)
            .args([
                "--write-out",
                "%{response_code}\n%{content_type}\n%{redirect_url}",
                "--url",
                url.as_str(),
            ])
            .output()?;
        ensure!(response.status.success(), "下载失败，请检查网络或文件大小");
        let info = String::from_utf8(response.stdout)?;
        let mut lines = info.splitn(3, '\n');
        let status = lines.next().unwrap_or_default();
        let mime = lines
            .next()
            .unwrap_or_default()
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if matches!(status, "301" | "302" | "303" | "307" | "308") {
            let next = safe_url(lines.next().context("跳转地址无效")?)?;
            ensure!(
                !metadata || next.domain() == url.domain(),
                "书目来源不允许跨站跳转"
            );
            url = next;
            continue;
        }
        ensure!(
            status == "200" && fs::metadata(&output)?.len() <= limit,
            "来源未返回有效文件 (HTTP {status})"
        );
        let bytes = fs::read(&output)?;
        ensure!(
            metadata
                || (matches!(
                    mime.as_str(),
                    "" | "application/pdf" | "application/octet-stream"
                ) && bytes.starts_with(b"%PDF-")),
            "下载结果不是 PDF"
        );
        return Ok(bytes);
    }
    bail!("来源跳转过多")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_public_https_and_selected_metadata_providers() {
        for raw in [
            "http://example.org",
            "https://alice@example.org",
            "https://localhost.",
            "https://[::1]/",
            "https://a.local",
            "https://127.1/",
            "https://10.0.0.7/",
        ] {
            assert!(safe_url(raw).is_err())
        }
        for raw in [
            "192.168.0.1",
            "127.0.0.1",
            "169.254.169.254",
            "100.64.0.1",
            "::ffff:127.0.0.1",
            "fe80::1",
            "2001:db8::3",
        ] {
            assert!(!public(raw.parse().unwrap()))
        }
        assert!(
            metadata_type(&safe_url("https://api.crossref.org/works/10.1111%2Fexample").unwrap())
                .is_ok()
        );
        assert!(
            metadata_type(&safe_url("https://api.crossref.org.example.org/works/10.12").unwrap())
                .is_err()
        );
    }
}
