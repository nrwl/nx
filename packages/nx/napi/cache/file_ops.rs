use crate::native::cache::file_ops;

#[napi]
pub fn remove(src: String) -> anyhow::Result<()> {
    file_ops::remove(src)
}

#[napi]
pub fn copy(src: String, dest: String) -> anyhow::Result<i64> {
    file_ops::copy(src, dest)
}
