use crate::Store;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use uuid::Uuid;

// The reader has one open document. Verify its bytes off the UI thread once.
struct Ticket {
    token: String,
    bytes: Vec<u8>,
    last: Instant,
}
#[derive(Default, Clone)]
pub struct Attachment(Arc<Mutex<Option<Ticket>>>);

impl Attachment {
    pub fn issue(&self, store: &Store, id: &str, hash: &str) -> Result<Value> {
        let paper = store.paper(id)?;
        ensure!(
            paper["hash"] == hash && !hash.is_empty() && paper["trashed"] == false,
            "原文版本已变化"
        );
        let bytes = store.pdf(id)?;
        let token = Uuid::new_v4().to_string();
        let reply = json!({"length":bytes.len(),"token":token});
        *self.0.lock().unwrap() = Some(Ticket {
            token,
            bytes,
            last: Instant::now(),
        });
        Ok(reply)
    }
    pub fn read(&self, path: &str) -> Option<Vec<u8>> {
        let mut parts = path.split('/');
        let token = parts.next()?;
        let start = parts.next()?.parse::<usize>().ok()?;
        let end = parts.next()?.parse::<usize>().ok()?;
        if parts.next().is_some() || end <= start || end - start > 1024 * 1024 {
            return None;
        }
        let mut guard = self.0.lock().ok()?;
        let ticket = guard.as_mut()?;
        if ticket.last.elapsed() > Duration::from_secs(1800) || token != ticket.token {
            return None;
        }
        ticket.last = Instant::now();
        Some(ticket.bytes.get(start..end)?.to_vec())
    }
    pub fn clear(&self, token: Option<&str>) -> Result<()> {
        let mut lock = self.0.lock().ok().context("原文读取已结束")?;
        if token.is_none()
            || lock
                .as_ref()
                .is_some_and(|file| Some(file.token.as_str()) == token)
        {
            *lock = None
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounds_and_revocation() {
        let file = Attachment::default();
        *file.0.lock().unwrap() = Some(Ticket {
            token: "ticket".into(),
            bytes: b"abcd".to_vec(),
            last: Instant::now(),
        });
        assert_eq!(file.read("ticket/1/3").unwrap(), b"bc");
        assert!(file.read("ticket/1/8").is_none() && file.read("other/0/1").is_none());
        file.clear(None).unwrap();
        assert!(file.read("ticket/0/1").is_none());
    }
}
