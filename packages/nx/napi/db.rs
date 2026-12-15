use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::External;

use crate::native::db;
use crate::native::db::connection::NxDbConnection;

#[napi]
pub fn connect_to_nx_db(
    cache_dir: PathBuf,
    db_name: Option<String>,
) -> anyhow::Result<External<Arc<Mutex<NxDbConnection>>>> {
    Ok(External::new(db::connect_to_nx_db(cache_dir, db_name)?))
}

#[napi]
pub fn close_db_connection(
    #[napi(ts_arg_type = "ExternalObject<NxDbConnection>")] connection: &External<
        Arc<Mutex<NxDbConnection>>,
    >,
) -> anyhow::Result<()> {
    db::close_db_connection(connection)
}
