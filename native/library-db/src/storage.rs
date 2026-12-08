use crate::text::canonical_playlist;
use rusqlite::{
    fallible_iterator::FallibleIterator,
    functions::FunctionFlags,
    types::{Value as SqlValue, ValueRef},
    Batch, Connection, ErrorCode, OpenFlags, Statement,
};
use serde_json::{json, Value};
use soso_compute_core::{
    library_migrations, taste_age_weight, taste_history_score, LIBRARY_SCHEMA,
};
use std::{
    ffi::OsString,
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tempfile::{Builder, NamedTempFile};

const BACKUP_INTERVAL: Duration = Duration::from_secs(60);

pub struct Library {
    connection: Connection,
    path: Option<PathBuf>,
    recovered: bool,
    backed_up: Option<Instant>,
}

impl Library {
    pub fn open(path: Option<&Path>) -> io::Result<Self> {
        let mut recovered = false;
        let mut existing = false;
        let connection = match path {
            None => Connection::open_in_memory().map_err(sql_error)?,
            Some(path) => {
                let backup = suffix(path, ".bak");
                let primary_exists = path.try_exists()?;
                if primary_exists || backup.try_exists()? {
                    existing = true;
                    match open_checked(path, OpenFlags::SQLITE_OPEN_READ_WRITE) {
                        Ok(connection) => connection,
                        Err(error)
                            if matches!(
                                error.kind(),
                                io::ErrorKind::InvalidData | io::ErrorKind::NotFound
                            ) && backup.try_exists()? =>
                        {
                            drop(open_checked(&backup, OpenFlags::SQLITE_OPEN_READ_ONLY)?);
                            restore_backup(path, &backup, primary_exists)?;
                            recovered = true;
                            open_checked(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?
                        }
                        Err(error) => return Err(error),
                    }
                } else {
                    Connection::open_with_flags(
                        path,
                        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
                    )
                    .map_err(sql_error)?
                }
            }
        };
        let mut database = Self {
            connection,
            path: path.map(Path::to_owned),
            recovered,
            backed_up: recovered.then(Instant::now),
        };
        database
            .connection
            .busy_timeout(Duration::from_secs(3))
            .map_err(sql_error)?;
        database
            .connection
            .pragma_update(None, "synchronous", "FULL")
            .map_err(sql_error)?;
        // The previous stable schema remains recoverable even if a migration later fails.
        if existing && !recovered {
            database.backup_if_due()?;
        }
        register_functions(&database.connection).map_err(sql_error)?;
        migrate(&database.connection).map_err(sql_error)?;
        database.backup_if_due()?;
        Ok(database)
    }

    pub fn recovered(&self) -> bool {
        self.recovered
    }

    pub fn changes(&self) -> u64 {
        self.connection.changes()
    }

    pub fn backup_if_due(&mut self) -> io::Result<()> {
        let Some(path) = self.path.as_deref() else {
            return Ok(());
        };
        if !self.connection.is_autocommit()
            || self
                .backed_up
                .is_some_and(|last| last.elapsed() < BACKUP_INTERVAL)
        {
            return Ok(());
        }
        let directory = directory(path);
        let backup = NamedTempFile::new_in(directory)?;
        {
            let mut destination = Connection::open(backup.path()).map_err(sql_error)?;
            let copy = rusqlite::backup::Backup::new(&self.connection, &mut destination)
                .map_err(sql_error)?;
            copy.run_to_completion(128, Duration::ZERO, None)
                .map_err(sql_error)?;
        }
        backup.as_file().sync_all()?;
        backup
            .persist(suffix(path, ".bak"))
            .map_err(|error| error.error)?;
        sync_directory(directory)?;
        self.backed_up = Some(Instant::now());
        Ok(())
    }

    pub fn run(&self, sql: &str, params: &Value) -> io::Result<()> {
        let mut batch = Batch::new(&self.connection, sql);
        while let Some(mut statement) = batch.next().map_err(sql_error)? {
            bind(&mut statement, params)?;
            let mut rows = statement.raw_query();
            while rows.next().map_err(sql_error)?.is_some() {}
        }
        Ok(())
    }

    pub fn exec(&self, sql: &str, params: &Value, single: bool) -> io::Result<Value> {
        let mut result = Vec::new();
        let mut batch = Batch::new(&self.connection, sql);
        while let Some(mut statement) = batch.next().map_err(sql_error)? {
            bind(&mut statement, params)?;
            let columns = statement
                .column_names()
                .map(str::to_owned)
                .collect::<Vec<_>>();
            let count = columns.len();
            let mut cursor = statement.raw_query();
            let mut values = Vec::new();
            while let Some(row) = cursor.next().map_err(sql_error)? {
                let cells = (0..count)
                    .map(|i| row.get_ref(i).map(cell_to_json).map_err(sql_error))
                    .collect::<io::Result<Vec<_>>>()?;
                values.push(cells);
            }
            if !values.is_empty() {
                result.push(json!({ "columns": columns, "values": values }));
            }
            if single {
                break;
            }
        }
        Ok(Value::Array(result))
    }
}

fn bind(statement: &mut Statement<'_>, params: &Value) -> io::Result<()> {
    if let Some(positional) = params.as_array() {
        for (index, value) in positional.iter().enumerate() {
            statement
                .raw_bind_parameter(index + 1, parameter(value)?)
                .map_err(sql_error)?;
        }
    } else if let Some(named) = params.as_object() {
        for (name, value) in named {
            if let Some(index) = statement.parameter_index(name).map_err(sql_error)? {
                statement
                    .raw_bind_parameter(index, parameter(value)?)
                    .map_err(sql_error)?;
            }
        }
    } else if !params.is_null() {
        return Err(io::Error::other("Invalid SQLite parameters"));
    }
    Ok(())
}

fn parameter(value: &Value) -> io::Result<SqlValue> {
    Ok(match value {
        Value::Null => SqlValue::Null,
        Value::Bool(value) => SqlValue::Integer(i64::from(*value)),
        Value::Number(number) => match (number.as_i64(), number.as_f64()) {
            (Some(value), _) => SqlValue::Integer(value),
            (None, Some(value)) => SqlValue::Real(value),
            _ => return Err(io::Error::other("Invalid SQLite number")),
        },
        Value::String(value) => SqlValue::Text(value.clone()),
        Value::Array(values) => SqlValue::Blob(
            values
                .iter()
                .map(|byte| {
                    byte.as_u64()
                        .and_then(|byte| u8::try_from(byte).ok())
                        .ok_or_else(|| io::Error::other("Invalid SQLite blob"))
                })
                .collect::<io::Result<_>>()?,
        ),
        Value::Object(object) if object.len() == 1 => {
            match object.get("infinity").and_then(Value::as_i64) {
                Some(1) => SqlValue::Real(f64::INFINITY),
                Some(-1) => SqlValue::Real(f64::NEG_INFINITY),
                _ => return Err(io::Error::other("Invalid SQLite value")),
            }
        }
        _ => return Err(io::Error::other("Invalid SQLite value")),
    })
}

fn cell_to_json(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(value) => json!(value),
        ValueRef::Real(value) if value.is_infinite() => {
            json!({ "infinity": if value.is_sign_positive() { 1 } else { -1 } })
        }
        ValueRef::Real(value) => json!(value),
        ValueRef::Text(value) => json!(String::from_utf8_lossy(value)),
        ValueRef::Blob(value) => json!(value),
    }
}

fn open_checked(path: &Path, flags: OpenFlags) -> io::Result<Connection> {
    let mut file = File::open(path)?;
    let mut header = [0; 16];
    if file.metadata()?.len() >= 100 {
        file.read_exact(&mut header)?;
    }
    if &header != b"SQLite format 3\0" {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid SQLite header or truncated database",
        ));
    }
    drop(file);
    let connection = Connection::open_with_flags(path, flags).map_err(sql_error)?;
    let check = connection
        .query_one("PRAGMA quick_check(1)", [], |row| row.get::<_, String>(0))
        .map_err(sql_error)?;
    if check == "ok" {
        Ok(connection)
    } else {
        Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "SQLite integrity check failed",
        ))
    }
}

fn restore_backup(path: &Path, backup: &Path, preserve: bool) -> io::Result<()> {
    let parent = directory(path);
    let mut replacement = NamedTempFile::new_in(parent)?;
    io::copy(&mut File::open(backup)?, replacement.as_file_mut())?;
    replacement.as_file().sync_all()?;

    let mut sidecars = Vec::new();
    if preserve {
        let filename = path.file_name().unwrap_or_default().to_string_lossy();
        let mut damaged = Builder::new()
            .prefix(&format!("{filename}.corrupt."))
            .tempfile_in(parent)?;
        io::copy(&mut File::open(path)?, damaged.as_file_mut())?;
        damaged.as_file().sync_all()?;
        let (_, preserved) = damaged.keep().map_err(|error| error.error)?;
        for extension in ["-journal", "-wal", "-shm"] {
            let sidecar = suffix(path, extension);
            if sidecar.try_exists()? {
                sidecars.push((sidecar, suffix(&preserved, extension)));
            }
        }
    }
    for (index, (file, preserved)) in sidecars.iter().enumerate() {
        if let Err(error) = fs::rename(file, preserved) {
            restore_sidecars(&sidecars[..index]);
            return Err(error);
        }
    }
    if let Err(error) = replacement.persist(path) {
        restore_sidecars(&sidecars);
        return Err(error.error);
    }
    sync_directory(parent)
}

fn restore_sidecars(moved: &[(PathBuf, PathBuf)]) {
    for (original, preserved) in moved.iter().rev() {
        if let Err(error) = fs::rename(preserved, original) {
            eprintln!("[SQLite] Unable to put a preserved library journal back: {error}");
        }
    }
}

fn directory(path: &Path) -> &Path {
    path.parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

fn suffix(path: &Path, ending: &str) -> PathBuf {
    let mut name = OsString::from(path.as_os_str());
    name.push(ending);
    PathBuf::from(name)
}

fn sync_directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn sql_error(error: rusqlite::Error) -> io::Error {
    match error.sqlite_error_code() {
        Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase) => {
            io::Error::new(io::ErrorKind::InvalidData, error)
        }
        _ => io::Error::other(error),
    }
}

fn migrate(connection: &Connection) -> rusqlite::Result<()> {
    connection.pragma_update(None, "foreign_keys", true)?;
    let transaction = connection.unchecked_transaction()?;
    transaction.execute_batch(LIBRARY_SCHEMA)?;
    let version = transaction.pragma_query_value(None, "user_version", |row| row.get(0))?;
    let has_album = transaction.query_one(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('liked_tracks') WHERE name = 'album_id')",
        [],
        |row| row.get(0),
    )?;
    let has_cover = transaction.query_one(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('playlists') WHERE name = 'cover_url')",
        [],
        |row| row.get(0),
    )?;
    for statement in library_migrations(version, has_album, has_cover) {
        transaction.execute_batch(statement)?;
    }
    transaction.commit()
}

fn sql_text(value: ValueRef<'_>) -> String {
    match value {
        ValueRef::Null => String::new(),
        ValueRef::Text(value) => String::from_utf8_lossy(value).into_owned(),
        ValueRef::Integer(value) => value.to_string(),
        ValueRef::Real(value) => value.to_string(),
        ValueRef::Blob(value) => value
            .iter()
            .map(u8::to_string)
            .collect::<Vec<_>>()
            .join(","),
    }
}

fn sql_number(value: ValueRef<'_>) -> f64 {
    match value {
        ValueRef::Null => 0.0,
        ValueRef::Real(value) => value,
        ValueRef::Integer(value) => value as f64,
        _ => f64::NAN,
    }
}

fn register_functions(connection: &Connection) -> rusqlite::Result<()> {
    let flags = FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC;
    connection.create_scalar_function("soso_fold", 1, flags, move |ctx| {
        Ok(sql_text(ctx.get_raw(0)).to_lowercase())
    })?;
    connection.create_scalar_function("soso_playlist_fold", 1, flags, move |ctx| {
        Ok(canonical_playlist(&sql_text(ctx.get_raw(0))).to_lowercase())
    })?;
    connection.create_scalar_function("soso_taste_weight", 1, flags, move |ctx| {
        Ok(taste_age_weight(sql_number(ctx.get_raw(0))))
    })?;
    connection.create_scalar_function("soso_taste_score", 4, flags, move |ctx| {
        Ok(taste_history_score(
            sql_number(ctx.get_raw(0)),
            sql_number(ctx.get_raw(1)),
            sql_number(ctx.get_raw(2)),
            sql_number(ctx.get_raw(3)),
        ))
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_through_the_live_connection_and_restores_the_previous_good_file() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("soso_music.sqlite");
        let library = Library::open(Some(&path)).unwrap();
        library
            .run(
                "INSERT INTO playlists(id, name) VALUES (?, ?)",
                &json!(["p1", "Избранное"]),
            )
            .unwrap();
        let row = library
            .exec(
                "SELECT name FROM playlists WHERE id = :id",
                &json!({":id": "p1"}),
                false,
            )
            .unwrap();
        assert_eq!(row[0]["values"], json!([["Избранное"]]));
        drop(library);
        let library = Library::open(Some(&path)).unwrap();
        assert!(!library.recovered);
        assert_eq!(
            library
                .exec("SELECT id FROM playlists", &Value::Null, false)
                .unwrap()[0]["values"],
            json!([["p1"]])
        );
        drop(library);
        fs::write(&path, b"corrupt original").unwrap();
        let library = Library::open(Some(&path)).unwrap();
        assert!(library.recovered);
        assert_eq!(
            library
                .exec("SELECT name FROM playlists", &Value::Null, false)
                .unwrap()[0]["values"],
            json!([["Избранное"]])
        );
        let damaged = fs::read_dir(folder.path())
            .unwrap()
            .filter_map(Result::ok)
            .find(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("soso_music.sqlite.corrupt.")
            })
            .unwrap();
        assert_eq!(fs::read(damaged.path()).unwrap(), b"corrupt original");
    }

    #[test]
    fn a_corrupt_library_without_backup_is_kept_for_recovery() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("soso_music.sqlite");
        fs::write(&path, b"damaged").unwrap();
        assert!(Library::open(Some(&path)).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"damaged");
        assert!(!suffix(&path, ".bak").exists());
    }
}
