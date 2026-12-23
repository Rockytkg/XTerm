use super::{Kind, Preview, BLOCK};
use std::sync::Arc;

#[derive(serde::Serialize)]
pub(crate) struct Page {
    count: usize,
    pub(super) text: String,
}

// 两页使用同一切分规则，优先在附近换行符处切分；超长单行按 UTF-8 边界切分。
fn boundary(bytes: &[u8], offset: usize) -> usize {
    if offset >= bytes.len() {
        return offset;
    }
    if let Some(i) = memchr::memchr(b'\n', &bytes[offset..bytes.len().min(offset + 1024)]) {
        return offset + i + 1;
    }
    let mut i = offset;
    while i < bytes.len().min(offset + 3) && bytes[i] & 0xc0 == 0x80 {
        i += 1
    }
    i
}

pub(super) async fn load(p: Arc<Preview>, index: usize) -> Result<Page, String> {
    if p.kind != Kind::Text {
        return Err("Invalid preview kind".into());
    }
    let count = p.size.div_ceil(BLOCK).max(1) as usize;
    if index >= count {
        return Err("Invalid page".into());
    }
    let start = index as u64 * BLOCK;
    let data = p.read(start, (start + BLOCK + 1024).min(p.size)).await?;
    let first = if index == 0 { 0 } else { boundary(&data, 0) };
    let last = boundary(&data, data.len().min(BLOCK as usize));
    Ok(Page {
        count,
        text: String::from_utf8_lossy(&data[first..last]).into_owned(),
    })
}

// 每次最多扫描 8 页。只回传命中的页码，前端可以在批次之间取消或改变方向。
pub(super) async fn find(
    p: Arc<Preview>,
    query: &str,
    index: usize,
    backward: bool,
    count: usize,
) -> Result<Option<usize>, String> {
    if query.is_empty() || query.len() > 4096 || count > 8 {
        return Err("Invalid search".into());
    }
    let query = query.to_lowercase();
    for offset in 0..count {
        if p.cancel.is_cancelled() {
            return Err("Preview closed".into());
        }
        let i = if backward {
            index.checked_sub(offset)
        } else {
            index.checked_add(offset)
        }
        .ok_or("Invalid page")?;
        let page = load(p.clone(), i).await?;
        if page.text.to_lowercase().contains(&query) {
            return Ok(Some(i));
        }
        tokio::task::yield_now().await;
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn split_utf8_and_lines() {
        assert_eq!(boundary("中a".as_bytes(), 1), 3);
        assert_eq!(boundary(b"abcdef\nx", 3), 7);
    }
}
