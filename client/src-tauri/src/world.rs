//! People of interest and the world they live in: `characters.json`,
//! `world.json` and the `photos/` folder in the app data folder. The id of
//! this device's character is kept in the config. Card thumbnails are kept in
//! `photos/thumbs/`.

use crate::config;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::http::{header, Request, Response as HttpResponse, StatusCode};
use tauri::ipc::Response;
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

pub const STAT_COUNT: usize = 8;

/// Independent values for each named stat pair.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct StatPair {
    #[serde(deserialize_with = "present")]
    pub left: Option<i64>,
    #[serde(deserialize_with = "present")]
    pub right: Option<i64>,
}
pub type Stats = [StatPair; STAT_COUNT];

/// Reads an optional value whose key must be there: null is none, and a
/// missing key is an error. Serde reads a missing `Option` key as none unless
/// the field has its own `deserialize_with`.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> std::result::Result<Option<T>, D::Error> {
    Option::deserialize(d)
}

/// One job in a character's resume. Dates are `YYYY`, `YYYY-MM` or
/// `YYYY-MM-DD`. A partial start counts from the first day of its period,
/// and a partial end to the last day of its period. Against the birth and
/// death dates a partial date conflicts only when its whole period is
/// outside the life.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    /// A uuid v4. A job sent with an empty or missing id gets a new one when
    /// it is saved.
    #[serde(default)]
    pub id: String,
    pub job: String,
    pub employer: String,
    pub start_date: String,
    /// None while the job goes on.
    #[serde(deserialize_with = "present")]
    pub end_date: Option<String>,
    pub description: String,
}

/// Everything about a character that the edit form sets. Dates are
/// `YYYY-MM-DD`. An empty place is unknown.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CharacterFields {
    pub name: String,
    #[serde(deserialize_with = "present")]
    pub birth_date: Option<String>,
    pub birth_city: String,
    // Files saved before states and resumes existed lack these keys.
    #[serde(default)]
    pub birth_state: String,
    pub birth_country: String,
    #[serde(deserialize_with = "present")]
    pub death_date: Option<String>,
    pub death_city: String,
    #[serde(default)]
    pub death_state: String,
    pub death_country: String,
    pub stats: Stats,
    pub description: String,
    #[serde(default)]
    pub resume: Vec<Job>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Character {
    pub id: String,
    #[serde(flatten)]
    pub fields: CharacterFields,
    /// The file name in `photos/`, or none.
    #[serde(deserialize_with = "present")]
    pub photo: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct CharactersFile {
    characters: Vec<Character>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct StatName {
    pub left: String,
    pub right: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct World {
    pub game_date: String,
    pub stat_names: [StatName; STAT_COUNT],
}

impl Default for World {
    fn default() -> Self {
        World {
            game_date: "1962-02-10".to_string(),
            stat_names: [
                ("Scientific", "Religious"),
                ("Rehabilitative", "Punitive"),
                ("Progressive", "Conservative"),
                ("Globalist", "Isolationist"),
                ("Communist", "Capitalist"),
                ("Regulationist", "Laissez Faire"),
                ("Environmentalist", "Industrialist"),
                ("Revolutionary", "Reformist"),
            ]
            .map(|(left, right)| StatName {
                left: left.into(),
                right: right.into(),
            }),
        }
    }
}

/// The characters and which of them is this device's character.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct People {
    pub characters: Vec<Character>,
    /// None when this device has no character, or the saved id is gone.
    pub me_id: Option<String>,
}

/// Where the files live.
pub struct Paths {
    /// The app data folder.
    pub data: PathBuf,
    pub config_file: PathBuf,
}

impl Paths {
    fn characters(&self) -> PathBuf {
        self.data.join("characters.json")
    }
    fn world(&self) -> PathBuf {
        self.data.join("world.json")
    }
    fn photos(&self) -> PathBuf {
        self.data.join("photos")
    }
    fn thumb(&self, id: &str) -> Option<PathBuf> {
        is_file_name(id).then(|| self.photos().join("thumbs").join(format!("{id}.jpg")))
    }
}

type Result<T> = std::result::Result<T, String>;

// Changes read, change and write whole files, so they run one at a time.
static UPDATE: Mutex<()> = Mutex::new(());

pub(crate) fn lock() -> std::sync::MutexGuard<'static, ()> {
    UPDATE.lock().unwrap_or_else(|e| e.into_inner())
}

/// Reads a JSON object file. A missing file counts as the defaults. A file
/// that can't be read, can't be parsed, lacks a field or breaks a rule of
/// `valid` is an error and stays as it is, so its data can be recovered.
pub(crate) fn read<T: DeserializeOwned + Default>(
    file: &Path,
    valid: fn(&T) -> std::result::Result<(), String>,
) -> Result<T> {
    let text = match fs::read_to_string(file) {
        Ok(text) => text,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(T::default()),
        Err(e) => return Err(format!("Couldn't read {}: {e}.", file.display())),
    };
    let invalid = |e: String| {
        format!(
            "{} is damaged and was left as it is ({e}). Fix or move the file to go on.",
            file.display()
        )
    };
    // serde would also read a struct from an array.
    let value = match serde_json::from_str::<serde_json::Value>(&text) {
        Ok(value) if value.is_object() => {
            serde_json::from_value::<T>(value).map_err(|e| invalid(e.to_string()))?
        }
        Ok(_) => return Err(invalid("not a JSON object".to_string())),
        Err(e) => return Err(invalid(e.to_string())),
    };
    valid(&value).map_err(invalid)?;
    Ok(value)
}

/// Writes beside the file and renames over it, so a failed write keeps the
/// previous data.
pub(crate) fn write_atomic(file: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut temp = file.as_os_str().to_owned();
    temp.push(".tmp");
    let temp = PathBuf::from(temp);
    let result = fs::write(&temp, bytes).and_then(|()| fs::rename(&temp, file));
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

pub(crate) fn write<T: Serialize>(file: &Path, value: &T, what: &str) -> Result<()> {
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    write_atomic(file, text.as_bytes()).map_err(|e| format!("Couldn't save {what}: {e}."))
}

/// The rules every saved character keeps.
fn valid_characters(file: &CharactersFile) -> std::result::Result<(), String> {
    let mut ids = std::collections::HashSet::new();
    for c in &file.characters {
        if !is_file_name(&c.id) || !ids.insert(c.id.as_str()) {
            return Err(format!("the id “{}” is empty, a path or repeated", c.id));
        }
        valid_fields(&c.fields).map_err(|e| format!("character {}: {e}", c.id))?;
        if c.photo.as_deref().is_some_and(|p| !is_file_name(p)) {
            return Err(format!("character {}: the photo is not a file name", c.id));
        }
    }
    Ok(())
}

fn valid_world(world: &World) -> std::result::Result<(), String> {
    if !is_iso_date(&world.game_date) {
        return Err(format!(
            "the game date “{}” is not a real date",
            world.game_date
        ));
    }
    let empty = |n: &StatName| n.left.trim().is_empty() || n.right.trim().is_empty();
    if world.stat_names.iter().any(empty) {
        return Err("a stat name is empty".to_string());
    }
    Ok(())
}

// Callers hold UPDATE because loading may migrate the file.
fn read_characters(paths: &Paths) -> Result<Vec<Character>> {
    // Convert only the exact legacy shape before the normal strict validation.
    let file = paths.characters();
    let text = match fs::read_to_string(&file) {
        Ok(text) => text,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("Couldn't read {}: {e}.", file.display())),
    };
    let invalid = |e: String| {
        format!(
            "{} is damaged and was left as it is ({e}). Fix or move the file to go on.",
            file.display()
        )
    };
    let mut value: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| invalid(e.to_string()))?;
    if !value.is_object() {
        return Err(invalid("not a JSON object".into()));
    }
    let mut migrated = false;
    if let Some(characters) = value.get_mut("characters").and_then(|v| v.as_array_mut()) {
        for character in characters {
            if let Some(stats) = character.get_mut("stats") {
                if let Ok(legacy) =
                    serde_json::from_value::<[Option<u8>; STAT_COUNT]>(stats.clone())
                {
                    if legacy.iter().flatten().all(|v| *v <= 100) {
                        *stats = serde_json::to_value([StatPair::default(); STAT_COUNT]).unwrap();
                        migrated = true;
                    }
                }
            }
        }
    }
    let parsed: CharactersFile =
        serde_json::from_value(value.clone()).map_err(|e| invalid(e.to_string()))?;
    valid_characters(&parsed).map_err(invalid)?;
    if migrated {
        // Keep unknown fields too; only the legacy stats are changed.
        write(&file, &value, "the migrated characters")?;
    }
    Ok(parsed.characters)
}

fn write_characters(paths: &Paths, characters: Vec<Character>) -> Result<()> {
    write(
        &paths.characters(),
        &CharactersFile { characters },
        "the characters",
    )
}

fn not_found() -> String {
    "That character isn't in the list.".to_string()
}

fn is_leap(year: u32) -> bool {
    (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400)
}

/// Whether `text` is a date that exists, written `YYYY-MM-DD`.
pub fn is_iso_date(text: &str) -> bool {
    let b = text.as_bytes();
    // Bytes 4 and 7 are ASCII, so every slice below is on a char boundary.
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return false;
    }
    let num = |s: &str| {
        s.bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| s.parse::<u32>().ok())
            .flatten()
    };
    let (Some(y), Some(m), Some(d)) = (num(&text[0..4]), num(&text[5..7]), num(&text[8..10]))
    else {
        return false;
    };
    let days = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap(y) => 29,
        2 => 28,
        _ => return false,
    };
    (1..=days).contains(&d)
}

/// The first and last day, `YYYY-MM-DD`, of a job date's period: a year, a
/// month or a day. None when it is not `YYYY`, `YYYY-MM` or a real
/// `YYYY-MM-DD`.
pub fn job_period(text: &str) -> Option<(String, String)> {
    // Only ASCII text can be sliced by byte below.
    if !text.is_ascii() {
        return None;
    }
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit());
    match text.len() {
        4 if digits(text) => Some((format!("{text}-01-01"), format!("{text}-12-31"))),
        7 if digits(&text[0..4]) && text.as_bytes()[4] == b'-' && digits(&text[5..7]) => {
            // The last day of the month is the day before the next first.
            (28..=31)
                .rev()
                .map(|d| format!("{text}-{d:02}"))
                .find(|d| is_iso_date(d))
                .map(|last| (format!("{text}-01"), last))
        }
        10 if is_iso_date(text) => Some((text.to_string(), text.to_string())),
        _ => None,
    }
}

/// The rules for one job against the character's own dates. A partial date
/// conflicts with the birth or death date only when its whole period is
/// outside the life.
fn valid_job(job: &Job, f: &CharacterFields) -> std::result::Result<(), String> {
    if job.job.trim().is_empty() {
        return Err("Enter a job.".to_string());
    }
    if job.start_date.trim().is_empty() {
        return Err("Enter a start date.".to_string());
    }
    let not_real = || "Not a real date.".to_string();
    let (start, start_last) = job_period(&job.start_date).ok_or_else(not_real)?;
    let end = match &job.end_date {
        Some(end) => Some(job_period(end).ok_or_else(not_real)?),
        None => None,
    };
    if end.as_ref().is_some_and(|(_, last)| last < &start) {
        return Err("End date is before the start date.".to_string());
    }
    if f.birth_date
        .as_ref()
        .is_some_and(|birth| &start_last < birth)
    {
        return Err("Start date is before the birth date.".to_string());
    }
    if let (Some((end_first, _)), Some(death)) = (&end, &f.death_date) {
        if end_first > death {
            return Err("End date is after the death date.".to_string());
        }
    }
    Ok(())
}

/// The rules for a character's fields, on input and in the saved file.
fn valid_fields(f: &CharacterFields) -> std::result::Result<(), String> {
    if f.name.trim().is_empty() {
        return Err("Enter a name.".to_string());
    }
    let dates = [&f.birth_date, &f.death_date];
    if dates
        .iter()
        .any(|d| d.as_deref().is_some_and(|d| !is_iso_date(d)))
    {
        return Err("Not a real date.".to_string());
    }
    // ISO dates compare in date order.
    if let (Some(birth), Some(death)) = (&f.birth_date, &f.death_date) {
        if death < birth {
            return Err("Death date is before the birth date.".to_string());
        }
    }
    if f.stats.iter().any(|p| {
        [p.left, p.right]
            .into_iter()
            .flatten()
            .any(|v| !(-9007199254740991..=9007199254740991).contains(&v))
    }) {
        return Err("Use a whole number within the safe integer range.".to_string());
    }
    let mut ids = std::collections::HashSet::new();
    for job in &f.resume {
        if job.id.is_empty() || !ids.insert(job.id.as_str()) {
            return Err("A job id is empty or repeated.".to_string());
        }
        valid_job(job, f)?;
    }
    Ok(())
}

/// Tidies and checks the fields: the name, places and job texts other than
/// the description are trimmed, an empty date is none, and a job without an
/// id gets a new one.
fn checked(mut f: CharacterFields) -> Result<CharacterFields> {
    for place in [
        &mut f.name,
        &mut f.birth_city,
        &mut f.birth_state,
        &mut f.birth_country,
        &mut f.death_city,
        &mut f.death_state,
        &mut f.death_country,
    ] {
        *place = place.trim().to_string();
    }
    for date in [&mut f.birth_date, &mut f.death_date] {
        if date.as_deref().is_some_and(|d| d.trim().is_empty()) {
            *date = None;
        }
    }
    for job in &mut f.resume {
        for text in [&mut job.job, &mut job.employer, &mut job.start_date] {
            *text = text.trim().to_string();
        }
        job.end_date = job
            .end_date
            .take()
            .map(|d| d.trim().to_string())
            .filter(|d| !d.is_empty());
        if job.id.is_empty() {
            job.id = uuid::Uuid::new_v4().to_string();
        }
    }
    valid_fields(&f)?;
    Ok(f)
}

/// A plain file name, never a path.
fn is_file_name(name: &str) -> bool {
    Path::new(name).file_name() == Some(name.as_ref())
}

fn photo_path(paths: &Paths, name: &str) -> Option<PathBuf> {
    is_file_name(name).then(|| paths.photos().join(name))
}

/// Deletes a photo file. A file that is already gone is not an error.
fn remove_photo(paths: &Paths, name: &str) -> Result<()> {
    let Some(path) = photo_path(paths, name) else {
        return Ok(());
    };
    remove_file(&path, "photo")
}

/// Deletes the character's thumbnail, so the next card request makes it again.
fn remove_thumb(paths: &Paths, id: &str) -> Result<()> {
    match paths.thumb(id) {
        Some(path) => remove_file(&path, "thumbnail"),
        None => Ok(()),
    }
}

/// Deletes a file. A file that is already gone is not an error.
fn remove_file(path: &Path, what: &str) -> Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(format!(
            "Couldn't delete the {what} {}: {e}.",
            path.display()
        )),
        _ => Ok(()),
    }
}

/// The saved id of this device's character. A config that can't be read is
/// an error, so a damaged config never hides which character is yours.
fn saved_me_id(paths: &Paths) -> Result<Option<String>> {
    config::read(&paths.config_file)
        .map(|c| c.me_id)
        .map_err(|e| format!("Couldn't tell which character is yours: {e}."))
}

pub fn list(paths: &Paths) -> Result<People> {
    let _guard = lock();
    let characters = read_characters(paths)?;
    let me_id = saved_me_id(paths)?.filter(|id| characters.iter().any(|c| &c.id == id));
    Ok(People { characters, me_id })
}

pub fn create(paths: &Paths, fields: CharacterFields) -> Result<Character> {
    let fields = checked(fields)?;
    let _guard = lock();
    let mut characters = read_characters(paths)?;
    let character = Character {
        id: uuid::Uuid::new_v4().to_string(),
        fields,
        photo: None,
    };
    characters.push(character.clone());
    write_characters(paths, characters)?;
    Ok(character)
}

/// Replaces every field the form sets. The id and photo stay.
pub fn update(paths: &Paths, id: &str, fields: CharacterFields) -> Result<Character> {
    let fields = checked(fields)?;
    let _guard = lock();
    let mut characters = read_characters(paths)?;
    let character = characters
        .iter_mut()
        .find(|c| c.id == id)
        .ok_or_else(not_found)?;
    character.fields = fields;
    let updated = character.clone();
    write_characters(paths, characters)?;
    Ok(updated)
}

/// Deletes the character and its photo. This device's character can't be
/// deleted, and nothing is deleted while the config can't be read. The photo
/// is moved aside until the record is saved, so a failed save can put it
/// back and the delete can be tried again.
pub fn delete(paths: &Paths, id: &str) -> Result<()> {
    let _guard = lock();
    let mut characters = read_characters(paths)?;
    let index = characters
        .iter()
        .position(|c| c.id == id)
        .ok_or_else(not_found)?;
    if saved_me_id(paths)?.as_deref() == Some(id) {
        return Err("You can't delete your own character.".to_string());
    }
    let gone = characters.remove(index);
    let name = &gone.fields.name;
    let staged = match gone.photo.as_deref().and_then(|p| photo_path(paths, p)) {
        Some(photo) => stage(&photo).map_err(|e| {
            format!(
                "Couldn't delete the photo {}: {e}. {name} was not deleted.",
                photo.display()
            )
        })?,
        None => None,
    };
    if let Err(e) = write_characters(paths, characters) {
        if let Some((photo, aside)) = &staged {
            if let Err(u) = fs::rename(aside, photo) {
                return Err(format!(
                    "{e} The photo was left at {}: {u}.",
                    aside.display()
                ));
            }
        }
        return Err(e);
    }
    remove_thumb(paths, id).map_err(|e| format!("{name} was deleted, but: {e}"))?;
    if let Some((_, aside)) = staged {
        fs::remove_file(&aside).map_err(|e| {
            format!(
                "{name} was deleted, but the photo file {} couldn't be removed: {e}.",
                aside.display()
            )
        })?;
    }
    Ok(())
}

/// Moves a photo aside, beside it. Returns the photo and where it went, or
/// none when the photo is already gone.
fn stage(photo: &Path) -> io::Result<Option<(PathBuf, PathBuf)>> {
    let mut aside = photo.as_os_str().to_owned();
    aside.push(".deleting");
    let aside = PathBuf::from(aside);
    match fs::rename(photo, &aside) {
        Ok(()) => Ok(Some((photo.to_path_buf(), aside))),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// Makes the character this device's character. A dead character can't be
/// claimed.
pub fn set_me(paths: &Paths, id: &str) -> Result<()> {
    let _guard = lock();
    let character = read_characters(paths)?
        .into_iter()
        .find(|c| c.id == id)
        .ok_or_else(not_found)?;
    if character.fields.death_date.is_some() {
        return Err("A dead character can't be your character.".to_string());
    }
    config::update(&paths.config_file, |c| c.me_id = Some(id.to_string()))
        .map_err(|e| format!("Couldn't save your character: {e}."))
}

/// Leaves this device with no character. The character stays in the list.
pub fn clear_me(paths: &Paths) -> Result<()> {
    let _guard = lock();
    config::update(&paths.config_file, |c| c.me_id = None)
        .map_err(|e| format!("Couldn't save your character: {e}."))
}

const PHOTO_TYPES: [&str; 5] = ["png", "jpg", "jpeg", "gif", "webp"];

/// Copies the image at `source` to `photos/<id>.<ext>` and replaces the
/// character's old photo.
pub fn set_photo(paths: &Paths, id: &str, source: &Path) -> Result<Character> {
    let ext = source
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .filter(|e| PHOTO_TYPES.contains(&e.as_str()))
        .ok_or("Pick a PNG, JPEG, GIF or WebP image.")?;
    let _guard = lock();
    let mut characters = read_characters(paths)?;
    let character = characters
        .iter_mut()
        .find(|c| c.id == id)
        .ok_or_else(not_found)?;
    let bytes = fs::read(source).map_err(|e| format!("Couldn't read the image: {e}."))?;
    let name = format!("{id}.{ext}");
    let target = photo_path(paths, &name).ok_or_else(not_found)?;
    // Kept so that a failed save can put the old image back.
    let replaced = match fs::read(&target) {
        Ok(old) => Some(old),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("Couldn't read the old photo: {e}.")),
    };
    write_atomic(&target, &bytes).map_err(|e| format!("Couldn't save the photo: {e}."))?;
    let old = character.photo.replace(name.clone());
    let updated = character.clone();
    if let Err(e) = write_characters(paths, characters) {
        let undone = match &replaced {
            Some(old) => write_atomic(&target, old),
            None => fs::remove_file(&target),
        };
        return Err(match undone {
            Ok(()) => e,
            Err(u) => format!("{e} The photo file {} is now wrong: {u}.", target.display()),
        });
    }
    let changed = |e| format!("The photo was changed, but: {e}");
    remove_thumb(paths, id).map_err(changed)?;
    if let Some(old) = old.filter(|old| *old != name) {
        remove_photo(paths, &old).map_err(changed)?;
    }
    Ok(updated)
}

/// The length of the shorter side of a card thumbnail.
const THUMB_SIDE: u32 = 128;

/// Answers a `photo` URL request: `/<id>?size=card` is the JPEG thumbnail
/// and `/<id>?size=full` is the photo file. Other query values are ignored.
pub fn photo_response(paths: &Paths, request: &Request<Vec<u8>>) -> HttpResponse<Vec<u8>> {
    let respond = |status: StatusCode, content_type: &str, body: Vec<u8>| {
        HttpResponse::builder()
            .status(status)
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::CONTENT_TYPE, content_type)
            .body(body)
            .unwrap()
    };
    let missing = || respond(StatusCode::NOT_FOUND, "text/plain", Vec::new());
    let failed = |e: String| {
        eprintln!("Couldn't load a photo: {e}");
        respond(StatusCode::INTERNAL_SERVER_ERROR, "text/plain", Vec::new())
    };
    let uri = request.uri();
    let id = uri.path().strip_prefix('/').unwrap_or_default();
    let size = uri
        .query()
        .unwrap_or_default()
        .split('&')
        .find_map(|pair| pair.strip_prefix("size="));
    let card = match size {
        Some("card") => true,
        Some("full") => false,
        _ => return missing(),
    };

    // Under the lock, so a thumbnail is never made from a photo that a change
    // is replacing.
    let _guard = lock();
    let thumb = match paths.thumb(id) {
        Some(thumb) => thumb,
        None => return missing(),
    };
    if card {
        match fs::read(&thumb) {
            Ok(bytes) => return respond(StatusCode::OK, "image/jpeg", bytes),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return failed(format!("{}: {e}", thumb.display())),
        }
    }
    let characters = match read_characters(paths) {
        Ok(characters) => characters,
        Err(e) => return failed(e),
    };
    let Some(name) = characters
        .into_iter()
        .find(|c| c.id == id)
        .and_then(|c| c.photo)
    else {
        return missing();
    };
    let Some(path) = photo_path(paths, &name) else {
        return missing();
    };
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) => return failed(format!("{}: {e}", path.display())),
    };
    if !card {
        let content_type = match name.rsplit('.').next() {
            Some("png") => "image/png",
            Some("gif") => "image/gif",
            Some("webp") => "image/webp",
            _ => "image/jpeg",
        };
        return respond(StatusCode::OK, content_type, bytes);
    }
    let made = make_thumb(&bytes).map_err(|e| format!("{}: {e}", path.display()));
    let made = match made {
        Ok(made) => made,
        Err(e) => return failed(e),
    };
    if let Err(e) = write_atomic(&thumb, &made) {
        return failed(format!("{}: {e}", thumb.display()));
    }
    respond(StatusCode::OK, "image/jpeg", made)
}

/// A JPEG copy of the image whose shorter side is `THUMB_SIDE` pixels.
fn make_thumb(bytes: &[u8]) -> image::ImageResult<Vec<u8>> {
    let image = image::load_from_memory(bytes)?;
    let (w, h) = (image.width() as u64, image.height() as u64);
    let short = w.min(h);
    let scale = |side: u64| ((side * THUMB_SIDE as u64 + short / 2) / short).max(1) as u32;
    let small = image.thumbnail_exact(scale(w), scale(h));
    let mut out = io::Cursor::new(Vec::new());
    small.write_to(&mut out, image::ImageFormat::Jpeg)?;
    Ok(out.into_inner())
}

pub fn get_world(paths: &Paths) -> Result<World> {
    read(&paths.world(), valid_world)
}

/// Saves the complete World in one write. Empty stat names keep the saved name.
pub fn update_world(paths: &Paths, mut world: World) -> Result<World> {
    if world.game_date.trim().is_empty() {
        return Err("Enter a game date.".to_string());
    }
    if !is_iso_date(&world.game_date) {
        return Err("Not a real date.".to_string());
    }
    let _guard = lock();
    let saved = get_world(paths)?;
    for (new, old) in world.stat_names.iter_mut().zip(saved.stat_names) {
        for (new, old) in [(&mut new.left, old.left), (&mut new.right, old.right)] {
            *new = if new.trim().is_empty() {
                old
            } else {
                new.trim().to_string()
            };
        }
    }
    write(&paths.world(), &world, "the world")?;
    Ok(world)
}

/// Changes only the game date, so a save of another World field can't be
/// undone by it. Callers hold UPDATE.
pub(crate) fn set_game_date_locked(paths: &Paths, date: &str) -> Result<World> {
    if !is_iso_date(date) {
        return Err("Not a real date.".to_string());
    }
    let mut world = get_world(paths)?;
    world.game_date = date.to_string();
    write(&paths.world(), &world, "the world")?;
    Ok(world)
}

pub fn set_game_date(paths: &Paths, date: &str) -> Result<World> {
    let _guard = lock();
    set_game_date_locked(paths, date)
}

pub(crate) fn app_paths(app: &AppHandle) -> Result<Paths> {
    Ok(Paths {
        data: app.path().app_data_dir().map_err(|e| e.to_string())?,
        config_file: crate::config_file(app).map_err(|e| e.to_string())?,
    })
}

#[tauri::command(async)]
pub fn people_list(app: AppHandle) -> Result<People> {
    list(&app_paths(&app)?)
}

#[tauri::command(async)]
pub fn people_create(app: AppHandle, fields: CharacterFields) -> Result<Character> {
    create(&app_paths(&app)?, fields)
}

#[tauri::command(async)]
pub fn people_update(app: AppHandle, id: String, fields: CharacterFields) -> Result<Character> {
    update(&app_paths(&app)?, &id, fields)
}

#[tauri::command(async)]
pub fn people_delete(app: AppHandle, id: String) -> Result<()> {
    delete(&app_paths(&app)?, &id)
}

#[tauri::command(async)]
pub fn people_set_me(app: AppHandle, id: String) -> Result<()> {
    set_me(&app_paths(&app)?, &id)
}

#[tauri::command(async)]
pub fn people_clear_me(app: AppHandle) -> Result<()> {
    clear_me(&app_paths(&app)?)
}

/// The path that the photo picker last returned. Only this path can be read
/// for a preview before Save.
#[derive(Default)]
pub struct PickedPhoto(Mutex<Option<PathBuf>>);

impl PickedPhoto {
    fn remember(&self, path: PathBuf) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(path);
    }

    /// The bytes of the image at `source`. Refuses any path but the one that
    /// the picker last returned.
    pub fn read(&self, source: &str) -> Result<Vec<u8>> {
        let picked = self.0.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let path = picked
            .filter(|p| p.as_os_str() == source)
            .ok_or("Only the image picked last can be shown before Save.")?;
        fs::read(path).map_err(|e| format!("Couldn't read the image: {e}."))
    }
}

// Async so that the open picker doesn't block the main thread. A Cancel keeps
// the path picked before, which the form still shows.
#[tauri::command]
pub async fn people_choose_photo(
    app: AppHandle,
    window: WebviewWindow,
    picked: State<'_, PickedPhoto>,
) -> Result<Option<String>> {
    let Some(picked_file) = app
        .dialog()
        .file()
        .set_parent(&window)
        .add_filter("Images", &PHOTO_TYPES)
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let path = picked_file.into_path().map_err(|e| e.to_string())?;
    let text = path.to_string_lossy().into_owned();
    // The page gets the path as text, so a path that isn't UTF-8 is kept as
    // that text: the read then compares like with like.
    picked.remember(PathBuf::from(&text));
    Ok(Some(text))
}

#[tauri::command(async)]
pub fn people_read_picked_photo(
    picked: State<'_, PickedPhoto>,
    source: String,
) -> Result<Response> {
    Ok(Response::new(picked.read(&source)?))
}

#[tauri::command(async)]
pub fn people_set_photo(app: AppHandle, id: String, source: String) -> Result<Character> {
    set_photo(&app_paths(&app)?, &id, Path::new(&source))
}

#[tauri::command(async)]
pub fn world_get(app: AppHandle) -> Result<World> {
    get_world(&app_paths(&app)?)
}

#[tauri::command(async)]
pub fn world_set_game_date(app: AppHandle, date: String) -> Result<World> {
    set_game_date(&app_paths(&app)?, &date)
}

#[tauri::command(async)]
pub fn world_update(app: AppHandle, world: World) -> Result<World> {
    update_world(&app_paths(&app)?, world)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::TempDir;

    fn setup() -> (TempDir, Paths) {
        let temp = tempfile::tempdir().unwrap();
        let paths = Paths {
            data: temp.path().join("data"),
            config_file: temp.path().join("config").join("config.json"),
        };
        (temp, paths)
    }

    fn named(name: &str) -> CharacterFields {
        CharacterFields {
            name: name.to_string(),
            ..Default::default()
        }
    }

    // Requests a `photo` URL. Every answer must forbid caching.
    fn photo(paths: &Paths, url: &str) -> HttpResponse<Vec<u8>> {
        let request = Request::builder().uri(url).body(Vec::new()).unwrap();
        let response = photo_response(paths, &request);
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "no-store",
            "{url}"
        );
        response
    }

    fn photo_status(paths: &Paths, id: &str, size: &str) -> u16 {
        photo(paths, &format!("photo://localhost/{id}?size={size}&v=1"))
            .status()
            .as_u16()
    }

    fn full_photo(paths: &Paths, id: &str) -> Vec<u8> {
        let response = photo(paths, &format!("photo://localhost/{id}?size=full&v=1"));
        assert_eq!(response.status(), 200);
        response.into_body()
    }

    // The JPEG card thumbnail, and its width and height.
    fn card(paths: &Paths, url: &str) -> (Vec<u8>, (u32, u32)) {
        let response = photo(paths, url);
        assert_eq!(response.status(), 200, "{url}");
        assert_eq!(response.headers()[header::CONTENT_TYPE], "image/jpeg");
        let bytes = response.into_body();
        assert_eq!(
            image::guess_format(&bytes).unwrap(),
            image::ImageFormat::Jpeg
        );
        let size = image::load_from_memory(&bytes).unwrap();
        (bytes, (size.width(), size.height()))
    }

    // A PNG with an alpha channel, which JPEG can't hold.
    fn png(file: &Path, width: u32, height: u32) {
        image::RgbaImage::from_pixel(width, height, image::Rgba([200, 30, 30, 128]))
            .save(file)
            .unwrap();
    }

    fn saved_json(file: &Path) -> serde_json::Value {
        serde_json::from_str(&fs::read_to_string(file).unwrap()).unwrap()
    }

    #[test]
    fn missing_files_mean_an_empty_world_with_defaults() {
        let (_temp, paths) = setup();
        assert_eq!(
            list(&paths).unwrap(),
            People {
                characters: vec![],
                me_id: None
            }
        );
        let world = get_world(&paths).unwrap();
        assert_eq!(world.game_date, "1962-02-10");
        assert_eq!(
            world.stat_names[0],
            StatName {
                left: "Scientific".into(),
                right: "Religious".into()
            }
        );
        assert_eq!(
            world.stat_names[7],
            StatName {
                left: "Revolutionary".into(),
                right: "Reformist".into()
            }
        );
        assert!(!paths.data.exists());
    }

    #[test]
    fn a_created_character_is_saved_and_loaded_back() {
        let (_temp, paths) = setup();
        let mut stats = [StatPair::default(); STAT_COUNT];
        stats[0] = StatPair {
            left: Some(-62),
            right: Some(140),
        };
        stats[7].right = Some(0);
        let fields = CharacterFields {
            name: "  Jun Nakamura ".into(),
            birth_date: Some("1925-11-09".into()),
            birth_city: " Osaka".into(),
            birth_state: " Osaka Prefecture ".into(),
            birth_country: "Japan".into(),
            death_date: Some("1961-08-03".into()),
            death_city: "Tokyo".into(),
            death_state: "Tokyo ".into(),
            death_country: "Japan".into(),
            stats,
            description: "Reported on the Anpo protests.".into(),
            resume: vec![Job {
                id: String::new(),
                job: " Reporter ".into(),
                employer: " Asahi Shimbun".into(),
                start_date: " 1950-04 ".into(),
                end_date: Some(" ".into()),
                description: "  Politics desk.\n".into(),
            }],
        };
        let jun = create(&paths, fields).unwrap();
        assert_eq!(jun.fields.name, "Jun Nakamura");
        assert_eq!(jun.fields.birth_city, "Osaka");
        let job_id = &jun.fields.resume[0].id;
        assert!(uuid::Uuid::parse_str(job_id).is_ok(), "{job_id}");
        assert_eq!(list(&paths).unwrap().characters, vec![jun.clone()]);
        assert_eq!(
            saved_json(&paths.data.join("characters.json")),
            json!({ "characters": [{
                "id": jun.id,
                "name": "Jun Nakamura",
                "birthDate": "1925-11-09",
                "birthCity": "Osaka",
                "birthState": "Osaka Prefecture",
                "birthCountry": "Japan",
                "deathDate": "1961-08-03",
                "deathCity": "Tokyo",
                "deathState": "Tokyo",
                "deathCountry": "Japan",
                "stats": [{"left": -62, "right": 140}, {"left": null, "right": null}, {"left": null, "right": null}, {"left": null, "right": null}, {"left": null, "right": null}, {"left": null, "right": null}, {"left": null, "right": null}, {"left": null, "right": 0}],
                "description": "Reported on the Anpo protests.",
                "resume": [{
                    "id": job_id,
                    "job": "Reporter",
                    "employer": "Asahi Shimbun",
                    "startDate": "1950-04",
                    "endDate": null,
                    "description": "  Politics desk.\n"
                }],
                "photo": null
            }]})
        );
        assert!(!paths.data.join("characters.json.tmp").exists());
    }

    #[test]
    fn legacy_stats_are_cleared_without_losing_character_data() {
        let (_temp, paths) = setup();
        fs::create_dir_all(&paths.data).unwrap();
        let mut old = a_good_character();
        old["stats"] = json!([50, null, 0, 100, null, null, null, 7]);
        old["extra"] = json!({"kept": true});
        let original = json!({"characters": [old.clone()], "other": "kept"});
        fs::write(paths.characters(), original.to_string()).unwrap();
        let person = list(&paths).unwrap().characters.remove(0);
        assert_eq!(person.fields.stats, [StatPair::default(); STAT_COUNT]);
        let mut expected = original;
        expected["characters"][0]["stats"] =
            serde_json::to_value([StatPair::default(); STAT_COUNT]).unwrap();
        assert_eq!(saved_json(&paths.characters()), expected);
        let saved = fs::read(paths.characters()).unwrap();
        assert_eq!(list(&paths).unwrap().characters, vec![person]);
        assert_eq!(fs::read(paths.characters()).unwrap(), saved);
    }

    #[test]
    fn photo_read_migrates_legacy_records_without_changing_current_records() {
        let (_temp, paths) = setup();
        fs::create_dir_all(paths.photos()).unwrap();
        fs::write(paths.photos().join("a.png"), b"photo").unwrap();
        let mut legacy = a_good_character();
        legacy["stats"] = json!([50, null, 0, 100, null, null, null, 7]);
        let mut current = a_good_character();
        current["id"] = json!("b");
        current["photo"] = json!(null);
        let original = json!({"characters": [legacy, current.clone()]});
        fs::write(paths.characters(), original.to_string()).unwrap();
        assert_eq!(full_photo(&paths, "a"), b"photo");
        let saved = saved_json(&paths.characters());
        assert_eq!(
            saved["characters"][0]["stats"],
            serde_json::to_value([StatPair::default(); STAT_COUNT]).unwrap()
        );
        assert_eq!(saved["characters"][1], current);
    }

    #[test]
    fn failed_legacy_migration_preserves_the_original_and_can_retry() {
        let (_temp, paths) = setup();
        fs::create_dir_all(&paths.data).unwrap();
        let mut old = a_good_character();
        old["stats"] = json!([50, null, 0, 100, null, null, null, 7]);
        let original = json!({"characters": [old]}).to_string();
        fs::write(paths.characters(), &original).unwrap();
        let temp = paths.data.join("characters.json.tmp");
        fs::create_dir(&temp).unwrap();
        assert!(list(&paths).unwrap_err().contains("Couldn't save"));
        assert_eq!(fs::read_to_string(paths.characters()).unwrap(), original);
        fs::remove_dir(temp).unwrap();
        assert_eq!(
            list(&paths).unwrap().characters[0].fields.stats,
            [StatPair::default(); STAT_COUNT]
        );
        assert_ne!(fs::read_to_string(paths.characters()).unwrap(), original);
    }

    #[test]
    fn invalid_legacy_file_is_not_migrated() {
        let (_temp, paths) = setup();
        fs::create_dir_all(&paths.data).unwrap();
        let mut old = a_good_character();
        old["stats"] = json!([50, null, 0, 100, null, null, null, 7]);
        old["name"] = json!("");
        let original = json!({"characters": [old]}).to_string();
        fs::write(paths.characters(), &original).unwrap();
        assert!(list(&paths).is_err());
        assert_eq!(fs::read_to_string(paths.characters()).unwrap(), original);
    }

    #[test]
    fn an_update_replaces_the_fields_and_keeps_the_id_and_photo() {
        let (temp, paths) = setup();
        let ada = create(&paths, named("Ada")).unwrap();
        let image = temp.path().join("ada.png");
        fs::write(&image, "png").unwrap();
        set_photo(&paths, &ada.id, &image).unwrap();
        let mut fields = named("Ada Byron");
        fields.birth_date = Some("1915-12-10".into());
        let updated = update(&paths, &ada.id, fields.clone()).unwrap();
        assert_eq!(updated.id, ada.id);
        assert_eq!(updated.fields, fields);
        assert_eq!(updated.photo, Some(format!("{}.png", ada.id)));
        assert_eq!(list(&paths).unwrap().characters, vec![updated]);
        assert_eq!(update(&paths, "nobody", named("X")), Err(not_found()));
    }

    #[test]
    fn bad_fields_are_refused_and_nothing_is_saved() {
        let (_temp, paths) = setup();
        let date = |birth: Option<&str>, death: Option<&str>| CharacterFields {
            birth_date: birth.map(String::from),
            death_date: death.map(String::from),
            ..named("Ada")
        };
        let cases = [
            (named("   "), "Enter a name."),
            (date(Some("1904-02-30"), None), "Not a real date."),
            (date(Some("1900-02-29"), None), "Not a real date."),
            (date(None, Some("21 January 1904")), "Not a real date."),
            (date(Some("1904-1-21"), None), "Not a real date."),
            (date(Some("1904-13-01"), None), "Not a real date."),
            (
                date(Some("1930-06-14"), Some("1930-06-13")),
                "Death date is before the birth date.",
            ),
        ];
        for (fields, error) in cases {
            assert_eq!(create(&paths, fields.clone()), Err(error.to_string()));
        }
        assert!(!paths.data.join("characters.json").exists());
    }

    #[test]
    fn death_dates_after_the_game_date_are_saved() {
        let (_temp, paths) = setup();
        // The game date is 1962-02-10.
        let mut fields = CharacterFields {
            death_date: Some("1962-02-11".into()),
            ..named("Ada")
        };
        let ada = create(&paths, fields.clone()).unwrap();
        assert_eq!(ada.fields, fields);
        fields.death_date = Some("1970-05-13".into());
        assert_eq!(
            update(&paths, &ada.id, fields.clone()).unwrap().fields,
            fields
        );
        assert_eq!(list(&paths).unwrap().characters[0].fields, fields);
    }

    #[test]
    fn real_dates_and_empty_dates_are_accepted() {
        let (_temp, paths) = setup();
        let fields = CharacterFields {
            birth_date: Some("2000-02-29".into()),
            death_date: Some("".into()),
            ..named("Ada")
        };
        let ada = create(&paths, fields).unwrap();
        assert_eq!(ada.fields.birth_date.as_deref(), Some("2000-02-29"));
        assert_eq!(ada.fields.death_date, None);
        let same_day = CharacterFields {
            birth_date: Some("1961-08-03".into()),
            death_date: Some("1961-08-03".into()),
            ..named("Bo")
        };
        assert!(create(&paths, same_day).is_ok());
    }

    fn a_good_character() -> serde_json::Value {
        json!({
            "id": "a", "name": "Ada", "birthDate": "1904-01-21", "birthCity": "",
            "birthCountry": "", "deathDate": null, "deathCity": "", "deathCountry": "",
            "stats": [{"left": 50, "right": -2}, {"left": null, "right": null}, {"left": null, "right": null}, {"left": null, "right": null}, {"left": null, "right": null}, {"left": null, "right": null}, {"left": null, "right": null}, {"left": null, "right": 0}], "description": "",
            "photo": "a.png", "birthState": "", "deathState": "",
            "resume": [a_good_job()]
        })
    }

    fn a_good_job() -> serde_json::Value {
        json!({
            "id": "j1", "job": "Clerk", "employer": "", "startDate": "1925",
            "endDate": "1930-06", "description": ""
        })
    }

    // Keys that files saved before resumes existed lack.
    const NEWER_KEYS: [&str; 3] = ["birthState", "deathState", "resume"];

    // Every way a characters.json can be damaged: not JSON, the wrong shape,
    // a missing field, or a value the app never saves.
    fn damaged_characters() -> Vec<String> {
        let mut texts: Vec<String> = [
            "{ not json",
            "[]",
            "{}",
            r#"{ "character": [] }"#,
            r#"{ "characters": 3 }"#,
        ]
        .map(String::from)
        .to_vec();
        let changes: [(&str, serde_json::Value); 15] = [
            ("birthDate", json!("1é4-01-21")),
            ("deathDate", json!("19é0-01-2")),
            ("name", json!("  ")),
            ("birthDate", json!("1904-99-21")),
            ("birthDate", json!("21 January 1904")),
            ("deathDate", json!("1904-02-30")),
            ("deathDate", json!("1903-01-01")),
            (
                "stats",
                json!([101, null, null, null, null, null, null, null]),
            ),
            (
                "stats",
                json!([-1, null, null, null, null, null, null, null]),
            ),
            ("stats", json!([1, 2, 3, 4, 5, 6, 7])),
            ("stats", json!([1, 2, 3, 4, 5, 6, 7, 8, 9])),
            ("photo", json!("../keep.png")),
            ("id", json!("")),
            ("id", json!("../a")),
            ("description", serde_json::Value::Null),
        ];
        for (key, value) in changes {
            let mut c = a_good_character();
            c[key] = value;
            texts.push(json!({ "characters": [c] }).to_string());
        }
        // Every key must be there, including the ones that may be null, but
        // for the newer keys.
        for key in a_good_character().as_object().unwrap().keys() {
            if NEWER_KEYS.contains(&key.as_str()) {
                continue;
            }
            let mut c = a_good_character();
            c.as_object_mut().unwrap().remove(key);
            texts.push(json!({ "characters": [c] }).to_string());
        }
        // A job keeps the same rules, and needs every key.
        // Text that is not ASCII must not be sliced inside a character.
        let job_changes: [(&str, serde_json::Value); 13] = [
            ("startDate", json!("123é12")),
            ("endDate", json!("123é12")),
            ("startDate", json!("1é4-01-21")),
            ("endDate", json!("19é0")),
            ("id", json!("")),
            ("job", json!(" ")),
            ("startDate", json!("")),
            ("startDate", json!("1925-13")),
            ("startDate", json!("March 1925")),
            ("endDate", json!("1930-02-30")),
            ("endDate", json!("1924")),
            ("startDate", json!("1903-12")),
            ("description", serde_json::Value::Null),
        ];
        for (key, value) in job_changes {
            let mut c = a_good_character();
            c["resume"][0][key] = value;
            texts.push(json!({ "characters": [c] }).to_string());
        }
        for key in a_good_job().as_object().unwrap().keys() {
            let mut c = a_good_character();
            c["resume"][0].as_object_mut().unwrap().remove(key);
            texts.push(json!({ "characters": [c] }).to_string());
        }
        let mut twice = a_good_character();
        twice["resume"] = json!([a_good_job(), a_good_job()]);
        texts.push(json!({ "characters": [twice] }).to_string());
        texts.push(json!({ "characters": [a_good_character(), a_good_character()] }).to_string());
        texts
    }

    #[test]
    fn a_good_character_file_loads() {
        let (_temp, paths) = setup();
        fs::create_dir_all(&paths.data).unwrap();
        // Explicit null is fine for the keys that may be empty.
        let mut nulls = a_good_character();
        nulls["id"] = json!("b");
        nulls["birthDate"] = json!(null);
        nulls["photo"] = json!(null);
        let text = json!({ "characters": [a_good_character(), nulls] }).to_string();
        fs::write(paths.characters(), text).unwrap();
        let characters = list(&paths).unwrap().characters;
        assert_eq!(characters[0].fields.death_date, None);
        assert_eq!(characters[1].fields.birth_date, None);
        assert_eq!(characters[1].photo, None);
    }

    #[test]
    fn a_file_saved_before_resumes_loads_with_empty_states_and_resume() {
        let (_temp, paths) = setup();
        fs::create_dir_all(&paths.data).unwrap();
        let mut old = a_good_character();
        for key in NEWER_KEYS {
            old.as_object_mut().unwrap().remove(key);
        }
        let text = json!({ "characters": [old] }).to_string();
        fs::write(paths.characters(), &text).unwrap();
        let fields = &list(&paths).unwrap().characters[0].fields;
        assert_eq!(fields.birth_state, "");
        assert_eq!(fields.death_state, "");
        assert_eq!(fields.resume, vec![]);
        assert_eq!(fs::read_to_string(paths.characters()).unwrap(), text);
    }

    #[test]
    fn a_damaged_character_file_is_reported_and_left_as_it_is() {
        for text in damaged_characters() {
            let (temp, paths) = setup();
            let file = paths.characters();
            fs::create_dir_all(&paths.data).unwrap();
            fs::write(&file, &text).unwrap();
            let image = temp.path().join("new.png");
            fs::write(&image, "x").unwrap();
            let error = list(&paths).unwrap_err();
            assert!(
                error.contains("characters.json is damaged"),
                "{text}: {error}"
            );
            assert!(create(&paths, named("Bo")).is_err(), "{text}");
            assert!(update(&paths, "a", named("Bo")).is_err(), "{text}");
            assert!(delete(&paths, "a").is_err(), "{text}");
            assert!(set_me(&paths, "a").is_err(), "{text}");
            assert!(set_photo(&paths, "a", &image).is_err(), "{text}");
            assert_eq!(photo_status(&paths, "a", "full"), 500, "{text}");
            assert_eq!(photo_status(&paths, "a", "card"), 500, "{text}");
            assert_eq!(fs::read_to_string(&file).unwrap(), text);
            assert!(!paths.config_file.exists());
            assert!(!paths.photos().exists());
        }
    }

    #[test]
    fn a_damaged_world_file_is_reported_and_left_as_it_is() {
        let names = World::default().stat_names;
        let mut empty_name = json!(names);
        empty_name[2]["right"] = json!(" ");
        let nine_names = [&names[..], &names[..1]].concat();
        let texts = [
            "{ not json".to_string(),
            "[]".to_string(),
            "{}".to_string(),
            json!({ "gameDate": "1963-05-01" }).to_string(),
            json!({ "statNames": names }).to_string(),
            json!({ "gameDate": 3, "statNames": names }).to_string(),
            json!({ "gameDate": "1962-99-10", "statNames": names }).to_string(),
            json!({ "gameDate": "10 February 1962", "statNames": names }).to_string(),
            json!({ "gameDate": "1é6-02-10", "statNames": names }).to_string(),
            json!({ "gameDate": "1962-02-10", "statNames": names[..7] }).to_string(),
            json!({ "gameDate": "1962-02-10", "statNames": nine_names }).to_string(),
            json!({ "gameDate": "1962-02-10", "statNames": empty_name }).to_string(),
        ];
        for text in texts {
            let (_temp, paths) = setup();
            let file = paths.world();
            fs::create_dir_all(&paths.data).unwrap();
            fs::write(&file, &text).unwrap();
            let error = get_world(&paths).unwrap_err();
            assert!(error.contains("world.json is damaged"), "{text}: {error}");
            assert!(update_world(&paths, World::default()).is_err(), "{text}");
            assert_eq!(fs::read_to_string(&file).unwrap(), text);
        }
    }

    #[test]
    fn a_good_world_file_loads() {
        let (_temp, paths) = setup();
        fs::create_dir_all(&paths.data).unwrap();
        let world = World {
            game_date: "1963-05-01".into(),
            ..Default::default()
        };
        fs::write(paths.world(), serde_json::to_string(&world).unwrap()).unwrap();
        assert_eq!(get_world(&paths).unwrap(), world);
    }

    #[test]
    fn photos_are_copied_replaced_and_deleted_with_the_character() {
        let (temp, paths) = setup();
        let ada = create(&paths, named("Ada")).unwrap();
        let png = temp.path().join("Portrait.PNG");
        let jpg = temp.path().join("other.jpeg");
        fs::write(&png, "first").unwrap();
        fs::write(&jpg, "second").unwrap();

        let with_png = set_photo(&paths, &ada.id, &png).unwrap();
        let png_name = format!("{}.png", ada.id);
        assert_eq!(with_png.photo.as_deref(), Some(png_name.as_str()));
        assert_eq!(fs::read(paths.photos().join(&png_name)).unwrap(), b"first");
        assert_eq!(full_photo(&paths, &ada.id), b"first");
        assert!(png.exists());

        let with_jpg = set_photo(&paths, &ada.id, &jpg).unwrap();
        let jpg_name = format!("{}.jpeg", ada.id);
        assert_eq!(with_jpg.photo.as_deref(), Some(jpg_name.as_str()));
        assert!(!paths.photos().join(&png_name).exists());
        assert_eq!(full_photo(&paths, &ada.id), b"second");
        assert_eq!(list(&paths).unwrap().characters, vec![with_jpg]);

        delete(&paths, &ada.id).unwrap();
        assert!(!paths.photos().join(&jpg_name).exists());
        assert_eq!(list(&paths).unwrap().characters, vec![]);
    }

    #[test]
    fn a_photo_must_be_an_image_of_a_known_character() {
        let (temp, paths) = setup();
        let ada = create(&paths, named("Ada")).unwrap();
        let text = temp.path().join("notes.txt");
        let png = temp.path().join("a.png");
        fs::write(&text, "x").unwrap();
        fs::write(&png, "x").unwrap();
        assert_eq!(
            set_photo(&paths, &ada.id, &text),
            Err("Pick a PNG, JPEG, GIF or WebP image.".to_string())
        );
        assert_eq!(set_photo(&paths, "nobody", &png), Err(not_found()));
        assert!(set_photo(&paths, &ada.id, &temp.path().join("gone.png")).is_err());
        assert_eq!(photo_status(&paths, &ada.id, "full"), 404);
        assert!(!paths.photos().exists());
    }

    #[test]
    fn me_round_trips_through_the_config() {
        let (_temp, paths) = setup();
        let ada = create(&paths, named("Ada")).unwrap();
        let bo = create(&paths, named("Bo")).unwrap();
        set_me(&paths, &ada.id).unwrap();
        assert_eq!(list(&paths).unwrap().me_id.as_ref(), Some(&ada.id));
        assert_eq!(
            config::load(&paths.config_file).me_id.as_ref(),
            Some(&ada.id)
        );
        set_me(&paths, &bo.id).unwrap();
        assert_eq!(list(&paths).unwrap().me_id.as_ref(), Some(&bo.id));
        assert_eq!(set_me(&paths, "nobody"), Err(not_found()));
    }

    #[test]
    fn clearing_me_leaves_no_character_and_keeps_the_person() {
        let (_temp, paths) = setup();
        let ada = create(&paths, named("Ada")).unwrap();
        set_me(&paths, &ada.id).unwrap();
        clear_me(&paths).unwrap();
        let people = list(&paths).unwrap();
        assert_eq!(people.me_id, None);
        assert_eq!(people.characters, vec![ada.clone()]);
        assert_eq!(saved_json(&paths.config_file).get("meId"), None);
        // Clearing again changes nothing, and claiming works again.
        clear_me(&paths).unwrap();
        set_me(&paths, &ada.id).unwrap();
        assert_eq!(list(&paths).unwrap().me_id, Some(ada.id));
    }

    #[test]
    fn a_damaged_config_blocks_clearing_me_and_is_left_as_it_is() {
        let (_temp, paths) = setup();
        let ada = create(&paths, named("Ada")).unwrap();
        set_me(&paths, &ada.id).unwrap();
        let damaged = format!("{{ \"meId\": \"{}\", ", ada.id);
        fs::write(&paths.config_file, &damaged).unwrap();
        let error = clear_me(&paths).unwrap_err();
        assert!(error.starts_with("Couldn't save your character"), "{error}");
        assert_eq!(fs::read(&paths.config_file).unwrap(), damaged.as_bytes());
    }

    #[test]
    fn a_dead_character_cant_be_claimed() {
        let (_temp, paths) = setup();
        let dead = CharacterFields {
            death_date: Some("1961-08-03".into()),
            ..named("Jun")
        };
        let jun = create(&paths, dead).unwrap();
        assert!(set_me(&paths, &jun.id).is_err());
        assert_eq!(config::load(&paths.config_file).me_id, None);
    }

    #[test]
    fn my_character_cant_be_deleted_and_others_can() {
        let (_temp, paths) = setup();
        let ada = create(&paths, named("Ada")).unwrap();
        let bo = create(&paths, named("Bo")).unwrap();
        set_me(&paths, &ada.id).unwrap();
        assert_eq!(
            delete(&paths, &ada.id),
            Err("You can't delete your own character.".to_string())
        );
        delete(&paths, &bo.id).unwrap();
        assert_eq!(list(&paths).unwrap().characters, vec![ada]);
        assert_eq!(delete(&paths, &bo.id), Err(not_found()));
    }

    #[test]
    fn a_saved_me_id_of_a_gone_character_counts_as_none() {
        let (_temp, paths) = setup();
        config::update(&paths.config_file, |c| c.me_id = Some("gone".into())).unwrap();
        assert_eq!(list(&paths).unwrap().me_id, None);
    }

    #[test]
    fn the_game_date_is_checked_and_saved() {
        let (_temp, paths) = setup();
        assert_eq!(
            update_world(
                &paths,
                World {
                    game_date: " ".into(),
                    ..Default::default()
                }
            ),
            Err("Enter a game date.".to_string())
        );
        assert_eq!(
            update_world(
                &paths,
                World {
                    game_date: "1963-02-29".into(),
                    ..Default::default()
                }
            ),
            Err("Not a real date.".to_string())
        );
        assert!(!paths.world().exists());
        let world = update_world(
            &paths,
            World {
                game_date: "1963-03-01".into(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(world.game_date, "1963-03-01");
        assert_eq!(get_world(&paths).unwrap(), world);
        assert_eq!(world.stat_names, World::default().stat_names);
    }

    #[test]
    fn stat_names_are_renamed_and_empty_names_keep_the_old_name() {
        let (_temp, paths) = setup();
        let mut names = World::default().stat_names.map(|_| StatName {
            left: " ".into(),
            right: String::new(),
        });
        names[0] = StatName {
            left: " Loyal ".into(),
            right: "Ambitious".into(),
        };
        names[7].right = "Rich".into();
        let world = update_world(
            &paths,
            World {
                game_date: "1963-03-01".into(),
                stat_names: names,
            },
        )
        .unwrap();
        assert_eq!(get_world(&paths).unwrap(), world);
        assert_eq!(world.game_date, "1963-03-01");
        let saved = saved_json(&paths.world());
        assert_eq!(
            saved["statNames"][0],
            json!({ "left": "Loyal", "right": "Ambitious" })
        );
        assert_eq!(
            saved["statNames"][1],
            json!({ "left": "Rehabilitative", "right": "Punitive" })
        );
        assert_eq!(
            saved["statNames"][7],
            json!({ "left": "Revolutionary", "right": "Rich" })
        );
    }

    #[test]
    fn the_game_date_saves_before_death_dates_and_job_starts() {
        let (_temp, paths) = setup();
        update_world(&paths, World::default()).unwrap();
        create(
            &paths,
            CharacterFields {
                death_date: Some("1962-02-10".into()),
                ..named("Ada")
            },
        )
        .unwrap();
        create(
            &paths,
            CharacterFields {
                name: "Bo".into(),
                ..with_jobs(None, None, vec![job("Typist", "1961-03", Some("1961-04"))])
            },
        )
        .unwrap();
        let characters = fs::read(paths.characters()).unwrap();
        let mut proposed = World {
            game_date: "1961-02-28".into(),
            ..Default::default()
        };
        proposed.stat_names[0].left = "Changed".into();
        assert_eq!(update_world(&paths, proposed.clone()).unwrap(), proposed);
        assert_eq!(get_world(&paths).unwrap(), proposed);
        assert_eq!(fs::read(paths.characters()).unwrap(), characters);
    }

    #[test]
    fn failed_world_saves_keep_both_date_and_stat_names() {
        let (_temp, paths) = setup();
        update_world(&paths, World::default()).unwrap();
        let before = fs::read(paths.world()).unwrap();
        let mut proposed = World {
            game_date: "1963-01-01".into(),
            ..Default::default()
        };
        proposed.stat_names[0].left = "Changed".into();
        block(&paths.data.join("world.json.tmp"));
        assert!(update_world(&paths, proposed)
            .unwrap_err()
            .starts_with("Couldn't save the world"));
        assert_eq!(fs::read(paths.world()).unwrap(), before);
    }

    // A non-empty folder where a file should be can't be removed or replaced
    // as a file, even by the owner.
    fn block(path: &Path) {
        fs::create_dir_all(path.join("inside")).unwrap();
    }

    #[test]
    fn a_damaged_config_blocks_delete_and_the_list() {
        let (temp, paths) = setup();
        let ada = create(&paths, named("Ada")).unwrap();
        let image = temp.path().join("ada.png");
        fs::write(&image, "png").unwrap();
        set_photo(&paths, &ada.id, &image).unwrap();
        set_me(&paths, &ada.id).unwrap();
        fs::write(&paths.config_file, "{ not json").unwrap();

        let error = delete(&paths, &ada.id).unwrap_err();
        assert!(
            error.starts_with("Couldn't tell which character is yours"),
            "{error}"
        );
        assert!(list(&paths)
            .unwrap_err()
            .starts_with("Couldn't tell which character is yours"));
        assert_eq!(read_characters(&paths).unwrap().len(), 1);
        assert_eq!(full_photo(&paths, &ada.id), b"png");
        assert_eq!(
            fs::read_to_string(&paths.config_file).unwrap(),
            "{ not json"
        );
    }

    #[test]
    fn a_photo_that_cant_be_moved_aside_keeps_the_character() {
        let (temp, paths) = setup();
        let ada = create(&paths, named("Ada")).unwrap();
        let image = temp.path().join("ada.png");
        fs::write(&image, "png").unwrap();
        set_photo(&paths, &ada.id, &image).unwrap();
        let aside = paths.photos().join(format!("{}.png.deleting", ada.id));
        block(&aside);

        let error = delete(&paths, &ada.id).unwrap_err();
        assert!(error.starts_with("Couldn't delete the photo"), "{error}");
        assert!(error.ends_with("Ada was not deleted."), "{error}");
        assert_eq!(list(&paths).unwrap().characters.len(), 1);
        assert_eq!(full_photo(&paths, &ada.id), b"png");

        // Once the way is clear, the delete can be tried again.
        fs::remove_dir_all(&aside).unwrap();
        delete(&paths, &ada.id).unwrap();
        assert_eq!(list(&paths).unwrap().characters, vec![]);
        assert_eq!(fs::read_dir(paths.photos()).unwrap().count(), 0);
    }

    #[test]
    fn a_failed_delete_save_keeps_the_record_and_the_photo() {
        let (temp, paths) = setup();
        let ada = create(&paths, named("Ada")).unwrap();
        let image = temp.path().join("ada.png");
        fs::write(&image, "png").unwrap();
        set_photo(&paths, &ada.id, &image).unwrap();
        let before = fs::read_to_string(paths.characters()).unwrap();
        block(&paths.data.join("characters.json.tmp"));

        assert!(delete(&paths, &ada.id).is_err());
        assert_eq!(fs::read_to_string(paths.characters()).unwrap(), before);
        assert_eq!(full_photo(&paths, &ada.id), b"png");
        let aside = paths.photos().join(format!("{}.png.deleting", ada.id));
        assert!(!aside.exists());
    }

    #[test]
    fn a_photo_left_after_a_delete_is_reported() {
        let (temp, paths) = setup();
        let ada = create(&paths, named("Ada")).unwrap();
        let image = temp.path().join("ada.png");
        fs::write(&image, "png").unwrap();
        set_photo(&paths, &ada.id, &image).unwrap();
        // A folder moves aside like a file but can't be removed as one.
        let photo = paths.photos().join(format!("{}.png", ada.id));
        fs::remove_file(&photo).unwrap();
        block(&photo);

        let error = delete(&paths, &ada.id).unwrap_err();
        assert!(
            error.starts_with("Ada was deleted, but the photo file"),
            "{error}"
        );
        assert_eq!(list(&paths).unwrap().characters, vec![]);
    }

    #[test]
    fn a_failed_photo_save_keeps_the_old_image() {
        let (temp, paths) = setup();
        let ada = create(&paths, named("Ada")).unwrap();
        let first = temp.path().join("first.png");
        let second = temp.path().join("second.png");
        fs::write(&first, "first").unwrap();
        fs::write(&second, "second").unwrap();
        set_photo(&paths, &ada.id, &first).unwrap();
        let before = fs::read_to_string(paths.characters()).unwrap();
        block(&paths.data.join("characters.json.tmp"));

        assert!(set_photo(&paths, &ada.id, &second).is_err());
        assert_eq!(full_photo(&paths, &ada.id), b"first");
        assert_eq!(fs::read_to_string(paths.characters()).unwrap(), before);
    }

    #[test]
    fn a_failed_first_photo_save_leaves_no_photo() {
        let (temp, paths) = setup();
        let ada = create(&paths, named("Ada")).unwrap();
        let image = temp.path().join("ada.webp");
        fs::write(&image, "webp").unwrap();
        block(&paths.data.join("characters.json.tmp"));
        assert!(set_photo(&paths, &ada.id, &image).is_err());
        assert!(!paths.photos().join(format!("{}.webp", ada.id)).exists());
        assert_eq!(list(&paths).unwrap().characters[0].photo, None);
    }

    #[test]
    fn an_old_photo_that_cant_be_deleted_is_reported() {
        let (temp, paths) = setup();
        let ada = create(&paths, named("Ada")).unwrap();
        let png = temp.path().join("a.png");
        let gif = temp.path().join("a.gif");
        fs::write(&png, "png").unwrap();
        fs::write(&gif, "gif").unwrap();
        set_photo(&paths, &ada.id, &png).unwrap();
        let old = paths.photos().join(format!("{}.png", ada.id));
        fs::remove_file(&old).unwrap();
        block(&old);

        let error = set_photo(&paths, &ada.id, &gif).unwrap_err();
        assert!(
            error.starts_with("The photo was changed, but: Couldn't delete the photo"),
            "{error}"
        );
        assert_eq!(full_photo(&paths, &ada.id), b"gif");
    }

    fn job(name: &str, start: &str, end: Option<&str>) -> Job {
        Job {
            job: name.into(),
            start_date: start.into(),
            end_date: end.map(String::from),
            ..Default::default()
        }
    }

    fn with_jobs(birth: Option<&str>, death: Option<&str>, jobs: Vec<Job>) -> CharacterFields {
        CharacterFields {
            birth_date: birth.map(String::from),
            death_date: death.map(String::from),
            resume: jobs,
            ..named("Ada")
        }
    }

    #[test]
    fn bad_jobs_are_refused_and_nothing_is_saved() {
        let (_temp, paths) = setup();
        let one = |j: Job| with_jobs(None, None, vec![j]);
        let cases = [
            (one(job("  ", "1950", None)), "Enter a job."),
            (one(job("Clerk", " ", None)), "Enter a start date."),
            (one(job("Clerk", "1950-02-30", None)), "Not a real date."),
            (one(job("Clerk", "1950-13", None)), "Not a real date."),
            (one(job("Clerk", "1950-3", None)), "Not a real date."),
            (one(job("Clerk", "March 1950", None)), "Not a real date."),
            (one(job("Clerk", "1950", Some("195"))), "Not a real date."),
            (
                one(job("Clerk", "1950-06", Some("1950-05-31"))),
                "End date is before the start date.",
            ),
            (
                with_jobs(Some("1950-05-01"), None, vec![job("Clerk", "1949", None)]),
                "Start date is before the birth date.",
            ),
            (
                with_jobs(
                    Some("1950-05-01"),
                    None,
                    vec![job("Clerk", "1950-04", None)],
                ),
                "Start date is before the birth date.",
            ),
            (
                with_jobs(
                    Some("1950-05-01"),
                    None,
                    vec![job("Clerk", "1950-04-30", None)],
                ),
                "Start date is before the birth date.",
            ),
            (
                with_jobs(
                    None,
                    Some("1961-08-03"),
                    vec![job("Clerk", "1950", Some("1961-09"))],
                ),
                "End date is after the death date.",
            ),
            (
                with_jobs(
                    None,
                    Some("1961-08-03"),
                    vec![job("Clerk", "1950", Some("1962"))],
                ),
                "End date is after the death date.",
            ),
            (
                with_jobs(
                    None,
                    Some("1961-08-03"),
                    vec![job("Clerk", "1950", Some("1961-08-04"))],
                ),
                "End date is after the death date.",
            ),
            (
                with_jobs(
                    None,
                    None,
                    vec![
                        Job {
                            id: "same".into(),
                            ..job("Clerk", "1950", None)
                        },
                        Job {
                            id: "same".into(),
                            ..job("Typist", "1951", None)
                        },
                    ],
                ),
                "A job id is empty or repeated.",
            ),
        ];
        for (fields, error) in cases {
            assert_eq!(create(&paths, fields.clone()), Err(error.to_string()));
        }
        assert!(!paths.characters().exists());
    }

    #[test]
    fn partial_job_dates_cover_their_whole_period() {
        let (_temp, paths) = setup();
        let good = [
            with_jobs(None, None, vec![job("Clerk", "1950", Some("1950"))]),
            with_jobs(None, None, vec![job("Clerk", "1950-12", Some("1950"))]),
            with_jobs(None, None, vec![job("Clerk", "1950", Some("1950-01-01"))]),
            with_jobs(
                None,
                None,
                vec![job("Clerk", "1960-02", Some("1960-02-29"))],
            ),
            with_jobs(Some("1950-01-01"), None, vec![job("Clerk", "1950", None)]),
            with_jobs(
                Some("1950-05-01"),
                None,
                vec![job("Clerk", "1950-05", None)],
            ),
            with_jobs(
                None,
                Some("1961-08-31"),
                vec![job("Clerk", "1950", Some("1961-08"))],
            ),
            // A partial date conflicts only when its whole period is outside
            // the life.
            with_jobs(Some("1904-01-21"), None, vec![job("Clerk", "1904", None)]),
            with_jobs(
                Some("1904-01-21"),
                None,
                vec![job("Clerk", "1904-01", None)],
            ),
            with_jobs(
                None,
                Some("1961-08-03"),
                vec![job("Clerk", "1950", Some("1961"))],
            ),
            with_jobs(
                None,
                Some("1961-08-03"),
                vec![job("Clerk", "1950", Some("1961-08"))],
            ),
            // An open job on a dead character ends at the death.
            with_jobs(None, Some("1961-08-03"), vec![job("Clerk", "1950", None)]),
            with_jobs(None, None, vec![job("Clerk", "1962-02-10", None)]),
        ];
        for fields in good {
            assert!(create(&paths, fields.clone()).is_ok(), "{fields:?}");
        }
        let leap = with_jobs(None, None, vec![job("Clerk", "1950", Some("1900-02-29"))]);
        assert_eq!(create(&paths, leap), Err("Not a real date.".into()));
    }

    #[test]
    fn saved_job_ids_are_kept_and_new_jobs_get_ids() {
        let (_temp, paths) = setup();
        let ada = create(
            &paths,
            with_jobs(None, None, vec![job("Clerk", "1950", None)]),
        )
        .unwrap();
        let kept = ada.fields.resume[0].clone();
        let mut fields = ada.fields.clone();
        fields.resume.push(job("Typist", "1955", None));
        let updated = update(&paths, &ada.id, fields).unwrap();
        assert_eq!(updated.fields.resume[0], kept);
        let new_id = &updated.fields.resume[1].id;
        assert!(uuid::Uuid::parse_str(new_id).is_ok(), "{new_id}");
        assert_ne!(new_id, &kept.id);
        assert_eq!(list(&paths).unwrap().characters, vec![updated]);
    }

    #[test]
    fn jobs_starting_after_the_game_date_are_saved() {
        let (_temp, paths) = setup();
        // The game date is 1962-02-10.
        let late = |start: &str| with_jobs(None, None, vec![job("Clerk", start, None)]);
        for start in ["1962-02-11", "1962-03", "1963"] {
            assert!(create(&paths, late(start)).is_ok(), "{start}");
        }
        let ada = create(&paths, late("1962")).unwrap();
        let updated = update(&paths, &ada.id, late("1962-02-11")).unwrap();
        assert_eq!(updated.fields.resume[0].start_date, "1962-02-11");
        assert_eq!(list(&paths).unwrap().characters.len(), 4);
    }

    #[test]
    fn a_picked_photo_reads_only_the_path_the_picker_returned_last() {
        let temp = tempfile::tempdir().unwrap();
        let first = temp.path().join("first.png");
        let second = temp.path().join("second.png");
        fs::write(&first, b"first").unwrap();
        fs::write(&second, b"second").unwrap();
        let picked = PickedPhoto::default();
        let text = |p: &Path| p.to_str().unwrap().to_string();
        // Nothing picked yet.
        assert_eq!(
            picked.read(&text(&first)),
            Err("Only the image picked last can be shown before Save.".to_string())
        );
        picked.remember(first.clone());
        assert_eq!(picked.read(&text(&first)).unwrap(), b"first");
        // A path the picker didn't return, even one that exists.
        assert!(picked.read(&text(&second)).is_err());
        picked.remember(second.clone());
        assert_eq!(picked.read(&text(&second)).unwrap(), b"second");
        // Only the last pick counts.
        assert!(picked.read(&text(&first)).is_err());
    }

    #[test]
    fn a_card_thumbnail_is_made_on_the_first_request_and_kept() {
        let (temp, paths) = setup();
        let ada = create(&paths, named("Ada")).unwrap();
        let image = temp.path().join("ada.png");
        png(&image, 300, 200);
        set_photo(&paths, &ada.id, &image).unwrap();
        let thumb = paths
            .photos()
            .join("thumbs")
            .join(format!("{}.jpg", ada.id));
        assert!(!thumb.exists());

        let url = format!("photo://localhost/{}?size=card&v=1", ada.id);
        let (bytes, size) = card(&paths, &url);
        assert_eq!(size, (192, 128));
        assert_eq!(fs::read(&thumb).unwrap(), bytes);

        // Later requests, in the Windows form too, send the saved file.
        fs::write(&thumb, b"saved").unwrap();
        let windows = format!("http://photo.localhost/{}?size=card&v=2", ada.id);
        assert_eq!(photo(&paths, &windows).into_body(), b"saved");
    }

    #[test]
    fn a_replaced_photo_gets_a_new_thumbnail() {
        let (temp, paths) = setup();
        let ada = create(&paths, named("Ada")).unwrap();
        let wide = temp.path().join("wide.png");
        let tall = temp.path().join("tall.png");
        png(&wide, 300, 200);
        png(&tall, 200, 300);
        let url = format!("photo://localhost/{}?size=card", ada.id);

        set_photo(&paths, &ada.id, &wide).unwrap();
        assert_eq!(card(&paths, &url).1, (192, 128));
        // The same file name, so only the thumbnail delete makes it new.
        set_photo(&paths, &ada.id, &tall).unwrap();
        assert_eq!(card(&paths, &url).1, (128, 192));
    }

    #[test]
    fn a_deleted_character_loses_its_thumbnail() {
        let (temp, paths) = setup();
        let ada = create(&paths, named("Ada")).unwrap();
        let image = temp.path().join("ada.png");
        png(&image, 128, 128);
        set_photo(&paths, &ada.id, &image).unwrap();
        let url = format!("photo://localhost/{}?size=card", ada.id);
        assert_eq!(card(&paths, &url).1, (128, 128));

        delete(&paths, &ada.id).unwrap();
        assert_eq!(
            fs::read_dir(paths.photos().join("thumbs")).unwrap().count(),
            0
        );
        assert_eq!(photo_status(&paths, &ada.id, "card"), 404);
    }

    #[test]
    fn the_full_size_is_the_photo_file() {
        let (temp, paths) = setup();
        for (file, content_type) in [("a.webp", "image/webp"), ("b.JPG", "image/jpeg")] {
            let character = create(&paths, named("Ada")).unwrap();
            let image = temp.path().join(file);
            fs::write(&image, file).unwrap();
            set_photo(&paths, &character.id, &image).unwrap();
            for url in [
                format!("photo://localhost/{}?size=full&v=3", character.id),
                format!("http://photo.localhost/{}?v=3&size=full", character.id),
            ] {
                let response = photo(&paths, &url);
                assert_eq!(response.status(), 200, "{url}");
                assert_eq!(response.headers()[header::CONTENT_TYPE], content_type);
                assert_eq!(response.into_body(), file.as_bytes());
            }
        }
    }

    #[test]
    fn unknown_ids_missing_photos_and_bad_sizes_are_not_found() {
        let (temp, paths) = setup();
        let ada = create(&paths, named("Ada")).unwrap();
        let bo = create(&paths, named("Bo")).unwrap();
        let image = temp.path().join("bo.png");
        png(&image, 10, 10);
        set_photo(&paths, &bo.id, &image).unwrap();
        for url in [
            "photo://localhost/nobody?size=card".to_string(),
            "photo://localhost/?size=full".to_string(),
            format!("photo://localhost/{}?size=card", ada.id),
            format!("photo://localhost/{}?size=full", ada.id),
            format!("photo://localhost/{}", bo.id),
            format!("photo://localhost/{}?size=big", bo.id),
            format!("photo://localhost/{}/x?size=full", bo.id),
        ] {
            assert_eq!(photo(&paths, &url).status(), 404, "{url}");
        }
        assert!(!paths.photos().join("thumbs").exists());
    }

    #[test]
    fn photos_that_cant_be_read_are_server_errors() {
        let (temp, paths) = setup();
        let ada = create(&paths, named("Ada")).unwrap();
        let bo = create(&paths, named("Bo")).unwrap();
        let text = temp.path().join("text.png");
        let image = temp.path().join("bo.png");
        fs::write(&text, "not an image").unwrap();
        png(&image, 10, 10);
        set_photo(&paths, &ada.id, &text).unwrap();
        set_photo(&paths, &bo.id, &image).unwrap();

        // A file that isn't an image can be sent, but not made smaller.
        assert_eq!(photo_status(&paths, &ada.id, "card"), 500);
        assert_eq!(full_photo(&paths, &ada.id), b"not an image");

        // A thumbnail that can't be saved.
        block(
            &paths
                .photos()
                .join("thumbs")
                .join(format!("{}.jpg.tmp", bo.id)),
        );
        assert_eq!(photo_status(&paths, &bo.id, "card"), 500);

        // A photo file that is gone.
        fs::remove_file(paths.photos().join(format!("{}.png", bo.id))).unwrap();
        assert_eq!(photo_status(&paths, &bo.id, "full"), 500);
        assert_eq!(photo_status(&paths, &bo.id, "card"), 500);
    }
}
