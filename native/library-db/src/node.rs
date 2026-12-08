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
    pub fn new(path: String) -> Result<Self> {
        let path = (path != ":memory:").then(|| Path::new(&path));
        Ok(Self {
            library: Some(Library::open(path).map_err(failure)?),
        })
    }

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
    pub fn changes(&self) -> Result<f64> {
        Ok(self.open_library()?.changes() as f64)
    }

    #[napi]
    pub fn backup(&mut self) -> Result<()> {
        self.library
            .as_mut()
            .ok_or_else(|| Error::from_reason("SQLite connection is closed"))?
            .backup_if_due()
            .map_err(failure)
    }

    #[napi]
    pub fn close(&mut self) {
        self.library.take();
    }
}
