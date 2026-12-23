use super::{AppState, Kind, Mutex, Preview, BLOCK, PROCESSING};
use calamine::{Data, Reader, Xlsx};
use std::{io::Cursor, sync::Arc};
use tokio_util::sync::CancellationToken;

const LARGE: &str = "tooLarge";
const MAX_INPUT: usize = 32 * 1024 * 1024;

#[derive(Default, serde::Serialize, Clone)]
pub(crate) struct Sheet {
    name: String,
    rows: u32,
    cols: u32,
    #[serde(skip)]
    start: usize,
}

// 按行序保存非空单元格。所有文本共享一块缓冲区，空行和远端列不占索引空间。
struct Cell {
    row: u32,
    col: u32,
    end: u32,
}

#[derive(Default)]
pub(super) struct Grid {
    sheets: Vec<Sheet>,
    cells: Vec<Cell>,
    text: String,
    hits: Mutex<(String, Vec<usize>)>,
}

impl Grid {
    fn sheet(&mut self, name: String) {
        self.sheets.push(Sheet {
            name,
            start: self.cells.len(),
            ..Default::default()
        });
    }

    fn push(&mut self, row: u32, col: u32, value: &str) -> Result<(), String> {
        if row >= 1_048_576
            || col >= 16_384
            || self.text.len() + value.len() > MAX_INPUT
            || value.len() > BLOCK as usize
        {
            return Err(LARGE.into());
        }
        let sheet = self.sheets.last_mut().unwrap();
        sheet.rows = sheet.rows.max(row + 1);
        sheet.cols = sheet.cols.max(col + 1);
        if value.is_empty() {
            return Ok(());
        }
        if self.cells.len() >= 1_000_000 {
            return Err(LARGE.into());
        }
        if self.cells[sheet.start..]
            .last()
            .is_some_and(|c| (c.row, c.col) >= (row, col))
        {
            return Err("Invalid cell order".into());
        }
        self.text.push_str(value);
        self.cells.push(Cell {
            row,
            col,
            end: self.text.len() as u32,
        });
        Ok(())
    }

    fn value(&self, i: usize) -> &str {
        let start = if i == 0 { 0 } else { self.cells[i - 1].end };
        &self.text[start as usize..self.cells[i].end as usize]
    }

    fn window(
        &self,
        sheet: usize,
        row: u32,
        col: u32,
        rows: u32,
        cols: u32,
    ) -> Result<Vec<(u32, u32, String)>, String> {
        let start = self.sheets.get(sheet).ok_or("Invalid sheet")?.start;
        if rows == 0 || cols == 0 || rows > 1024 || cols > 1024 || rows * cols > 32768 {
            return Err("Invalid window".into());
        }
        let end = self
            .sheets
            .get(sheet + 1)
            .map_or(self.cells.len(), |s| s.start);
        let cells = &self.cells[start..end];
        let mut out = Vec::new();
        for r in row..row.saturating_add(rows) {
            let mut i = cells.partition_point(|c| (c.row, c.col) < (r, col));
            while let Some(c) = cells.get(i) {
                if c.row != r || c.col >= col.saturating_add(cols) {
                    break;
                }
                let value = self.value(start + i);
                let text = if rows * cols > 1 && value.len() > 512 {
                    format!("{}…", &value[..value.floor_char_boundary(512)])
                } else {
                    value.to_owned()
                };
                out.push((r, c.col, text));
                i += 1;
            }
        }
        Ok(out)
    }

    fn find(
        &self,
        query: String,
        index: i32,
        cancel: &CancellationToken,
    ) -> Result<Option<Hit>, String> {
        if query.is_empty() || query.len() > 4096 {
            return Err("Invalid search".into());
        }
        let query = query.to_lowercase();
        let mut cache = self.hits.lock();
        if cache.0 != query {
            let mut hits = Vec::new();
            for i in 0..self.cells.len() {
                if cancel.is_cancelled() {
                    return Err("Preview closed".into());
                }
                if self.value(i).to_lowercase().contains(&query) {
                    hits.push(i)
                }
            }
            *cache = (query, hits);
        }
        let total = cache.1.len();
        if total == 0 {
            return Ok(None);
        }
        let pos = index.rem_euclid(total as i32) as usize;
        let i = cache.1[pos];
        let cell = &self.cells[i];
        let sheet = self.sheets.partition_point(|s| s.start <= i) - 1;
        Ok(Some(Hit {
            sheet,
            row: cell.row,
            col: cell.col,
            current: pos + 1,
            total,
        }))
    }
}

#[derive(serde::Serialize)]
pub(crate) struct Hit {
    sheet: usize,
    row: u32,
    col: u32,
    current: usize,
    total: usize,
}

// 输入块可能切在引号、换行或多字节字符中间，仅暂存一个字段。
async fn csv(p: &Preview) -> Result<Grid, String> {
    use csv_core::ReadFieldResult::*;
    let mut grid = Grid::default();
    grid.sheet(String::new());
    let mut reader = csv_core::ReaderBuilder::new()
        .delimiter(if p.kind == Kind::Tsv { b'\t' } else { b',' })
        .build();
    let mut field = vec![0; BLOCK as usize + 1];
    let (mut row, mut col, mut used, mut pos) = (0, 0, 0, 0);
    let mut data = bytes::Bytes::new();
    let mut offset = 0;
    loop {
        if offset == data.len() && pos < p.size {
            data = p.chunk(pos, p.size).await.map_err(|e| e.to_string())?;
            pos += data.len() as u64;
            offset = 0;
        }
        let (status, read, written) = reader.read_field(&data[offset..], &mut field[used..]);
        offset += read;
        used += written;
        match status {
            InputEmpty => continue,
            OutputFull => return Err(LARGE.into()),
            End => return Ok(grid),
            Field { record_end } => {
                let value = std::str::from_utf8(&field[..used]).map_err(|e| e.to_string())?;
                grid.push(row, col, value)?;
                used = 0;
                if record_end {
                    row += 1;
                    col = 0;
                } else {
                    col += 1;
                }
            }
        }
    }
}

fn xlsx(data: Vec<u8>, cancel: &CancellationToken) -> Result<Grid, String> {
    let mut grid = Grid::default();
    let archive = zip::ZipArchive::new(Cursor::new(&data)).map_err(|e| e.to_string())?;
    if archive.len() > 4096
        || archive
            .decompressed_size()
            .is_none_or(|n| n > 96 * 1024 * 1024)
    {
        return Err(LARGE.into());
    }
    drop(archive);
    let mut book = Xlsx::new(Cursor::new(data)).map_err(|e| e.to_string())?;
    for name in book.sheet_names() {
        if name.len() > 256 {
            return Err(LARGE.into());
        }
        let mut cells = book
            .worksheet_cells_reader(&name)
            .map_err(|e| e.to_string())?;
        grid.sheet(name);
        while let Some(cell) = cells.next_cell().map_err(|e| e.to_string())? {
            if cancel.is_cancelled() {
                return Err("Preview closed".into());
            }
            let (r, c) = cell.get_position();
            grid.push(r, c, &Data::from(cell.get_value().clone()).to_string())?;
        }
    }
    if grid.sheets.is_empty() {
        grid.sheet(String::new())
    }
    Ok(grid)
}

#[tauri::command]
pub(crate) async fn preview_sheets(
    state: tauri::State<'_, AppState>,
    id: String,
) -> Result<Vec<Sheet>, String> {
    let p = state.previews.get(&id)?;
    if !matches!(p.kind, Kind::Csv | Kind::Tsv | Kind::Xlsx) || p.size > MAX_INPUT as u64 {
        return Err(LARGE.into());
    }
    let grid = p
        .grid
        .get_or_try_init(|| async {
            let permit = PROCESSING.acquire().await.map_err(|e| e.to_string())?;
            if p.kind != Kind::Xlsx {
                let result = csv(&p).await;
                p.reader.lock().await.blocks.clear();
                return result;
            }
            let bytes = p.read(0, p.size).await?;
            p.reader.lock().await.blocks.clear();
            let source = p.clone();
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                xlsx(bytes, &source.cancel)
            })
            .await
            .map_err(|e| e.to_string())?
        })
        .await?;
    Ok(grid.sheets.clone())
}

fn grid(p: &Arc<Preview>) -> Result<&Grid, String> {
    p.grid.get().ok_or_else(|| "Grid not ready".into())
}

#[tauri::command]
pub(crate) async fn preview_window(
    state: tauri::State<'_, AppState>,
    id: String,
    sheet: usize,
    row: u32,
    col: u32,
    rows: u32,
    cols: u32,
) -> Result<Vec<(u32, u32, String)>, String> {
    grid(&state.previews.get(&id)?)?.window(sheet, row, col, rows, cols)
}

#[tauri::command]
pub(crate) async fn preview_cell_find(
    state: tauri::State<'_, AppState>,
    id: String,
    query: String,
    index: i32,
) -> Result<Option<Hit>, String> {
    let p = state.previews.get(&id)?;
    let permit = PROCESSING.acquire().await.map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        grid(&p)?.find(query, index, &p.cancel)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn window_crosses_old_page_boundary() {
        let p = super::super::tests::fixture("中文,001,\"a,b\"\n".repeat(202).into_bytes()).await;
        let grid = csv(&p).await.unwrap();
        assert_eq!(
            grid.window(0, 199, 1, 2, 2).unwrap(),
            [
                (199, 1, "001".into()),
                (199, 2, "a,b".into()),
                (200, 1, "001".into()),
                (200, 2, "a,b".into())
            ]
        );
        assert!(grid.window(0, 0, 0, 1024, 1024).is_err());
    }
    #[tokio::test]
    async fn csv_field_spans_blocks_and_ends_at_eof() {
        let data = format!("{},\"中\n文\",001", "x".repeat(BLOCK as usize - 3));
        let p = super::super::tests::fixture(data.into_bytes()).await;
        let grid = csv(&p).await.unwrap();
        assert_eq!(
            grid.window(0, 0, 1, 1, 2).unwrap(),
            [(0, 1, "中\n文".into()), (0, 2, "001".into())]
        );
    }

    #[test]
    fn sparse_xlsx_keeps_original_coordinates() {
        use std::io::Write;
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (path, xml) in [
            (
                "xl/_rels/workbook.xml.rels",
                r#"<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>"#,
            ),
            (
                "xl/workbook.xml",
                r#"<workbook><sheets><sheet name="数据" r:id="r1"/></sheets></workbook>"#,
            ),
            (
                "xl/worksheets/sheet1.xml",
                r#"<worksheet><sheetData><row r="1048576"><c r="XFD1048576"><v>42</v></c></row></sheetData></worksheet>"#,
            ),
        ] {
            zip.start_file(path, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(xml.as_bytes()).unwrap();
        }
        let grid = xlsx(
            zip.finish().unwrap().into_inner(),
            &CancellationToken::new(),
        )
        .unwrap();
        let sheet = &grid.sheets[0];
        assert_eq!(
            (sheet.name.as_str(), sheet.rows, sheet.cols),
            ("数据", 1048576, 16384)
        );
        assert_eq!(grid.cells.len(), 1);
        assert_eq!(grid.value(0), "42");
    }

    #[test]
    fn sparse_coordinates_and_search_wrap() {
        let mut g = Grid::default();
        g.sheet("first".into());
        g.push(0, 0, "abc").unwrap();
        g.sheet("empty".into());
        g.sheet("last".into());
        g.push(1048575, 16383, "<ABC>").unwrap();
        assert_eq!(
            g.window(2, 1048574, 16382, 2, 2).unwrap(),
            [(1048575, 16383, "<ABC>".into())]
        );
        assert!(g.window(1, 0, 0, 1, 1).unwrap().is_empty());
        let hit = g
            .find("abc".into(), -1, &CancellationToken::new())
            .unwrap()
            .unwrap();
        assert_eq!(
            (hit.sheet, hit.row, hit.col, hit.total),
            (2, 1048575, 16383, 2)
        );
    }
}
