use crate::storage::Library;
use napi::{Error, Result};
use napi_derive::napi;
use serde_json::Value;
use std::{io, path::Path};

fn failure(error: io::Error) -> Error {
    Error::from_reason(error.to_string())
}

#[napi]
pub struct NativeLibrary {
    library: Option<Library>,
}

impl NativeLibrary {
    fn open_library(&self) -> Result<&Library> {
        self.library
            .as_ref()
            .ok_or_else(|| Error::from_reason("SQLite connection is closed"))
    }
}

#[napi]
impl NativeLibrary {
    #[napi(constructor)]
    pub fn new(path: String, read_only: bool) -> Result<Self> {
        #[cfg(feature = "node-test")]
        if !read_only {
            return Ok(Self {
                library: Some(
                    Library::open((path != ":memory:").then(|| Path::new(&path)))
                        .map_err(failure)?,
                ),
            });
        }
        if !read_only {
            return Err(Error::from_reason("The service binding is read-only"));
        }
        Ok(Self {
            library: Some(Library::open_read_only(Path::new(&path)).map_err(failure)?),
        })
    }

    #[napi]
    pub fn exec(&self, sql: String, params: Option<Value>, single: Option<bool>) -> Result<Value> {
        self.open_library()?
            .exec(
                &sql,
                params.as_ref().unwrap_or(&Value::Null),
                single.unwrap_or(false),
            )
            .map_err(failure)
    }

    #[napi]
    pub fn library_taste_summary(&self) -> Result<Value> {
        self.open_library()?
            .library_taste_summary()
            .map_err(failure)
    }

    #[napi]
    pub fn library_taste_candidates(&self) -> Result<Value> {
        self.open_library()?
            .library_taste_candidates()
            .map_err(failure)
    }

    #[napi]
    pub fn read_local(&self, command: String) -> Result<Value> {
        self.open_library()?
            .read_local(&command, &[], &[])
            .map_err(failure)?
            .ok_or_else(|| Error::from_reason(format!("Unexpected library read: {command}")))
    }

    #[napi]
    pub fn close(&mut self) {
        self.library.take();
    }
}

// Only the fixture build can seed databases and exercise the host's write commands.
#[cfg(feature = "node-test")]
#[napi]
impl NativeLibrary {
    #[napi(getter)]
    pub fn recovered(&self) -> Result<bool> {
        Ok(self.open_library()?.recovered())
    }

    #[napi]
    pub fn run(&self, sql: String, params: Option<Value>) -> Result<()> {
        self.open_library()?
            .run(&sql, params.as_ref().unwrap_or(&Value::Null))
            .map_err(failure)
    }

    #[napi]
    pub fn migrate(&self) -> Result<()> {
        self.open_library()?.migrate_fixture().map_err(failure)
    }

    #[napi]
    pub fn backup(&mut self) -> Result<()> {
        self.library
            .as_mut()
            .ok_or_else(|| Error::from_reason("SQLite connection is closed"))?
            .flush_backup()
            .map_err(failure)
    }

    #[napi]
    pub fn query(&self, command: String, args: Vec<Value>) -> Result<Value> {
        let db = self.open_library()?;
        if command == "db:exportData" {
            return db.export_backup().map_err(failure);
        }
        db.read_local(&command, &args, &[])
            .map_err(failure)?
            .ok_or_else(|| Error::from_reason(format!("Unexpected read: {command}")))
    }

    #[napi]
    pub fn mutate(&self, command: String, args: Vec<Value>) -> Result<Value> {
        let db = self.open_library()?;
        let first = args.first().unwrap_or(&Value::Null);
        let change = match command.as_str() {
            "db:importData" => db.import_backup(first),
            "tastePolicy:setExcluded" => db.set_taste_excluded(first).map_err(failure)?,
            name if name.starts_with("library:") => {
                db.write_provider_data(name, first).map_err(failure)?
            }
            _ => db
                .write_local(&command, &args)
                .map_err(failure)?
                .ok_or_else(|| Error::from_reason(format!("Unexpected write: {command}")))?,
        };
        Ok(
            serde_json::json!({"value":change.value,"changed":change.changed,"tasteChanged":change.taste_changed}),
        )
    }
}
