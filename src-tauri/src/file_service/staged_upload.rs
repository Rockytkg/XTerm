use std::path::PathBuf;

/// 同目录 `.part` 暂存文件的所有权守卫：未标记提交即析构时尽力删除暂存文件。
pub(crate) struct StagedUpload {
    pub(crate) path: PathBuf,
    committed: bool,
}

impl StagedUpload {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self {
            path,
            committed: false,
        }
    }

    pub(crate) fn mark_committed(&mut self) {
        self.committed = true;
    }
}

impl Drop for StagedUpload {
    fn drop(&mut self) {
        if !self.committed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}
