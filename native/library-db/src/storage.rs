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
const SNAPSHOTS: [&str; 4] = [".bak", ".bak.1", ".bak.2", ".pre-import"];

#[path = "journal.rs"]
mod journal;
#[path = "writes.rs"]
mod writes;
pub use writes::LibraryMutation;
#[path = "backup.rs"]
mod backup;
#[path = "library_taste.rs"]
mod library_taste;
#[path = "reads.rs"]
mod reads;
#[path = "taste_policy.rs"]
mod taste_policy;

pub struct Library {
    connection: Connection,
    path: Option<PathBuf>,
    recovered: bool,
    backed_up: Option<Instant>,
    saved_changes: u64,
}

impl Library {
    fn apply(&self, statement: &Value) -> io::Result<()> {
        let sql = statement["sql"]
            .as_str()
            .ok_or_else(|| io::Error::other("Missing library statement"))?;
        self.run(sql, &statement["params"])
    }

    fn apply_plan(&self, plan: &Value) -> io::Result<()> {
        let statements = plan
            .as_array()
            .ok_or_else(|| io::Error::other("Invalid library transaction"))?;
        for statement in statements {
            self.apply(statement)?;
        }
        Ok(())
    }

    pub fn open_read_only(path: &Path) -> io::Result<Self> {
        let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(sql_error)?;
        connection
            .busy_timeout(Duration::from_secs(3))
            .map_err(sql_error)?;
        register_functions(&connection).map_err(sql_error)?;
        Ok(Self {
            connection,
            path: None,
            recovered: false,
            backed_up: None,
            saved_changes: 0,
        })
    }

    pub fn open(path: Option<&Path>) -> io::Result<Self> {
        let mut recovered = false;
        let mut existing = false;
        let connection = match path {
            None => Connection::open_in_memory().map_err(sql_error)?,
            Some(path) => {
                let primary_exists = path.try_exists()?;
                if primary_exists || Self::has_backup(path)? {
                    existing = true;
                    match open_checked(path, OpenFlags::SQLITE_OPEN_READ_WRITE) {
                        Ok(connection) => connection,
                        Err(error)
                            if matches!(
                                error.kind(),
                                io::ErrorKind::InvalidData | io::ErrorKind::NotFound
                            ) =>
                        {
                            let backup = recovery_source(path)?.ok_or(error)?;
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
            saved_changes: 0,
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

    #[cfg(feature = "node-test")]
    pub(crate) fn migrate_fixture(&self) -> io::Result<()> {
        migrate(&self.connection).map_err(sql_error)
    }

    pub fn changes(&self) -> u64 {
        self.connection.changes()
    }

    pub fn backup_if_due(&mut self) -> io::Result<()> {
        if !self.connection.is_autocommit()
            || self
                .backed_up
                .is_some_and(|last| last.elapsed() < BACKUP_INTERVAL)
        {
            return Ok(());
        }
        self.backup_now()
    }

    // The desktop host is the sole writer. A clean exit must include even the
    // last few seconds of history, without rewriting an unchanged database.
    pub fn flush_backup(&mut self) -> io::Result<()> {
        if !self.connection.is_autocommit() {
            return Err(io::Error::other("Uncommitted library transaction"));
        }
        if self.saved_changes == self.connection.total_changes() {
            return Ok(());
        }
        self.backup_now()
    }

    pub fn has_backup(path: &Path) -> io::Result<bool> {
        for extension in SNAPSHOTS {
            if suffix(path, extension).try_exists()? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn snapshot(&self, path: &Path) -> io::Result<NamedTempFile> {
        let backup = NamedTempFile::new_in(directory(path))?;
        {
            let mut destination = Connection::open(backup.path()).map_err(sql_error)?;
            let copy = rusqlite::backup::Backup::new(&self.connection, &mut destination)
                .map_err(sql_error)?;
            copy.run_to_completion(128, Duration::ZERO, None)
                .map_err(sql_error)?;
        }
        backup.as_file().sync_all()?;
        drop(open_checked(
            backup.path(),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?);
        Ok(backup)
    }

    fn before_import(&self) -> io::Result<()> {
        if let Some(path) = self.path.as_deref() {
            self.snapshot(path)?
                .persist(suffix(path, ".pre-import"))
                .map_err(|error| error.error)?;
            sync_directory(directory(path))?;
        }
        Ok(())
    }

    fn backup_now(&mut self) -> io::Result<()> {
        let Some(path) = self.path.as_deref() else {
            return Ok(());
        };
        let backup = self.snapshot(path)?;
        let latest = suffix(path, ".bak");
        if !same_snapshot(backup.path(), &latest)? {
            // Renames stay in the profile. All intermediate generations are recoverable
            // even if the process exits between two moves.
            if valid_snapshot(&latest)? {
                let previous = suffix(path, ".bak.1");
                if valid_snapshot(&previous)? {
                    fs::rename(&previous, suffix(path, ".bak.2"))?;
                }
                fs::rename(&latest, previous)?;
            }
            backup.persist(latest).map_err(|error| error.error)?;
            sync_directory(directory(path))?;
        }
        self.backed_up = Some(Instant::now());
        self.saved_changes = self.connection.total_changes();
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

fn same_snapshot(new: &Path, old: &Path) -> io::Result<bool> {
    if !old.try_exists()? || new.metadata()?.len() != old.metadata()?.len() {
        return Ok(false);
    }
    let mut left = File::open(new)?;
    let mut right = File::open(old)?;
    let (mut a, mut b) = ([0; 16384], [0; 16384]);
    loop {
        let n = left.read(&mut a)?;
        if n == 0 {
            return Ok(true);
        }
        right.read_exact(&mut b[..n])?;
        if a[..n] != b[..n] {
            return Ok(false);
        }
    }
}

fn valid_snapshot(path: &Path) -> io::Result<bool> {
    match open_checked(path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(_) => Ok(true),
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::InvalidData
            ) =>
        {
            Ok(false)
        }
        Err(e) => Err(e),
    }
}

fn recovery_source(path: &Path) -> io::Result<Option<PathBuf>> {
    let mut candidates = Vec::new();
    for extension in SNAPSHOTS {
        let file = suffix(path, extension);
        if file.try_exists()? {
            candidates.push((file.metadata()?.modified()?, file));
        }
    }
    candidates.sort_by_key(|(time, _)| std::cmp::Reverse(*time));
    for (_, file) in candidates {
        if valid_snapshot(&file)? {
            return Ok(Some(file));
        }
    }
    Ok(None)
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
    let has_dislike_details = transaction.query_one(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('disliked_tracks') WHERE name = 'details')",
        [],
        |row| row.get(0),
    )?;
    let has_counted = transaction.query_one(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('playback_sessions') WHERE name = 'counted')",
        [],
        |row| row.get(0),
    )?;
    let has_taste_neutral = transaction.query_one(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('playback_sessions') WHERE name = 'taste_neutral')",
        [],
        |row| row.get(0),
    )?;
    for statement in library_migrations(
        version,
        has_album,
        has_cover,
        has_dislike_details,
        has_counted,
        has_taste_neutral,
    ) {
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

    fn playlist_count(library: &Library) -> u32 {
        library
            .connection
            .query_one("SELECT COUNT(*) FROM playlists", [], |row| row.get(0))
            .unwrap()
    }

    #[test]
    fn older_generations_survive_restarts_and_double_corruption() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("library.sqlite");
        let mut library = Library::open(Some(&path)).unwrap();
        for id in 1..=4 {
            library
                .run(
                    "INSERT INTO playlists(id,name) VALUES (?, 'test')",
                    &json!([id]),
                )
                .unwrap();
            library.flush_backup().unwrap();
        }
        drop(library);
        for _ in 0..3 {
            drop(Library::open(Some(&path)).unwrap());
        }
        for (index, ending) in SNAPSHOTS[..3].iter().enumerate() {
            assert_eq!(
                playlist_count(&Library::open_read_only(&suffix(&path, ending)).unwrap()),
                4 - index as u32
            );
        }
        fs::write(&path, "broken").unwrap();
        fs::write(suffix(&path, ".bak"), "broken").unwrap();
        let restored = Library::open(Some(&path)).unwrap();
        assert!(restored.recovered());
        assert_eq!(playlist_count(&restored), 3);
    }

    #[test]
    fn import_requires_a_durable_separate_snapshot() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("library.sqlite");
        let mut library = Library::open(Some(&path)).unwrap();
        library
            .run(
                "INSERT INTO playlists(id,name) VALUES ('old','old')",
                &Value::Null,
            )
            .unwrap();
        let data = json!({"playlists":[{"id":"new","name":"new"}]});
        let snapshot = suffix(&path, ".pre-import");
        fs::create_dir(&snapshot).unwrap();
        assert_eq!(library.import_backup(&data).value["success"], false);
        assert_eq!(playlist_count(&library), 1);
        fs::remove_dir(&snapshot).unwrap();
        assert_eq!(library.import_backup(&data).value["success"], true);
        library.flush_backup().unwrap();
        assert_eq!(playlist_count(&library), 2);
        assert_eq!(
            playlist_count(&Library::open_read_only(&snapshot).unwrap()),
            1
        );
    }

    #[test]
    fn full_database_does_not_replace_committed_data() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("library.sqlite");
        let mut library = Library::open(Some(&path)).unwrap();
        library
            .run(
                "INSERT INTO playlists(id,name) VALUES ('old','old')",
                &Value::Null,
            )
            .unwrap();
        library.flush_backup().unwrap();
        let previous = fs::read(suffix(&path, ".bak")).unwrap();
        library
            .connection
            .execute_batch("PRAGMA max_page_count=1; BEGIN; DELETE FROM playlists;")
            .unwrap();
        let error = library
            .connection
            .execute_batch("INSERT INTO playlists(id,name) VALUES ('new',zeroblob(4000000))")
            .unwrap_err();
        assert_eq!(error.sqlite_error_code(), Some(ErrorCode::DiskFull));
        drop(library);
        assert_eq!(fs::read(suffix(&path, ".bak")).unwrap(), previous);
        assert_eq!(playlist_count(&Library::open(Some(&path)).unwrap()), 1);
    }

    #[test]
    fn abrupt_exit_during_write_recovers_committed_rows() {
        const CHILD: &str = "SOSO_SQLITE_CRASH_TEST";
        if let Some(folder) = std::env::var_os(CHILD) {
            let path = PathBuf::from(folder).join("crash.sqlite");
            let library = Library::open(Some(&path)).unwrap();
            library
                .connection
                .execute_batch(
                    "INSERT INTO playlists(id,name) VALUES ('saved','saved');
                 PRAGMA cache_size=2; BEGIN; DELETE FROM playlists;
                 INSERT INTO playlists(id,name) VALUES ('pending',zeroblob(300000));",
                )
                .unwrap();
            std::process::exit(42);
        }
        let folder = tempfile::tempdir().unwrap();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "storage::tests::abrupt_exit_during_write_recovers_committed_rows",
            ])
            .env(CHILD, folder.path())
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(42));
        let path = folder.path().join("crash.sqlite");
        let library = Library::open(Some(&path)).unwrap();
        assert_eq!(
            library
                .exec("SELECT id FROM playlists", &Value::Null, true)
                .unwrap()[0]["values"],
            json!([["saved"]])
        );
    }

    #[test]
    fn legacy_sessions_and_recent_changes_survive_exit_and_backup_recovery() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("soso_music.sqlite");
        let legacy = Connection::open(&path).unwrap();
        legacy.execute_batch(LIBRARY_SCHEMA).unwrap();
        legacy.execute_batch(
            "ALTER TABLE playback_sessions DROP COLUMN counted;
             ALTER TABLE playback_sessions DROP COLUMN taste_neutral;
             INSERT INTO playback_sessions(session_id,track_id,played_seconds) VALUES('old','yt_old',42);
             INSERT INTO track_scrobbles(track_id,title,artist) VALUES('yt_old','Old','Band');
             INSERT INTO liked_tracks(deezer_id,title,artist) VALUES('yt_old','Old','Band');
             INSERT INTO listening_history(track_id,title,artist) VALUES('yt_old','Old','Band');"
        ).unwrap();
        drop(legacy);
        let mut library = Library::open(Some(&path)).unwrap();
        let checkpoint = json!({"id":"new","data":{"track_id":"yt_new","seconds":36,
            "track":{"title":"New","artist":"Band","duration":120}}});
        assert!(library.playback_checkpoint(&checkpoint).unwrap());
        library
            .record_listening_history(&json!({"id":"yt_new","data":{
            "title":"New","artist":"Band","duration":120}}))
            .unwrap();
        library
            .run(
                "INSERT INTO playlists(id,name) VALUES ('p','Songs')",
                &Value::Null,
            )
            .unwrap();
        library.backup_if_due().unwrap();
        library.flush_backup().unwrap();
        let saved_at = library.backed_up;
        library.flush_backup().unwrap();
        assert_eq!(library.backed_up, saved_at);
        drop(library);
        fs::write(&path, b"damaged").unwrap();
        for recovered in [true, false] {
            let library = Library::open(Some(&path)).unwrap();
            assert_eq!(library.recovered(), recovered);
            assert!(!library.playback_checkpoint(&checkpoint).unwrap());
            let read = |command| library.read_local(command, &[], &[]).unwrap().unwrap();
            assert_eq!(read("db:getLikedTracks")[0]["deezer_id"], "yt_old");
            assert_eq!(read("db:getPlaylists")[0]["id"], "p");
            assert_eq!(read("db:getListeningHistory").as_array().unwrap().len(), 2);
            let stats = read("db:getStats");
            assert_eq!(stats["totalPlays"].as_f64(), Some(2.0));
            assert_eq!(stats["measuredSeconds"].as_f64(), Some(78.0));
            assert_eq!(
                library
                    .exec(
                        "SELECT SUM(played_seconds) FROM listening_daily_time",
                        &Value::Null,
                        true
                    )
                    .unwrap()[0]["values"],
                json!([[78.0]])
            );
        }
    }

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
