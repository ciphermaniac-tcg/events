//! The .tdf a site page links, in a webview without the File System Access
//! API (`WebKit` on the Mac and on Linux). The script gives the page the
//! `showOpenFilePicker` it lacks, so the site follows TOM's file here as it
//! does in Chrome: the person picks the file in the app's own dialog, and the
//! page may then read and write that file and no other. A pick lasts until
//! the app quits.

use std::{
    collections::HashMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use crate::{
    awake, shell,
    tom::{Followed, read_tdf},
};

/// Every file picked since the app started; a page names one by its place.
/// With each, what the page last read of it.
#[derive(Default)]
pub struct Picked(Mutex<Vec<PathBuf>>, Mutex<HashMap<usize, Read>>);

#[derive(Serialize)]
pub struct Pick {
    id: usize,
    name: String,
}

#[derive(Clone, PartialEq, Serialize)]
pub struct Read {
    text: std::sync::Arc<str>,
    modified: u64,
    size: u64,
}

impl Picked {
    fn add(&self, path: PathBuf) -> usize {
        let mut picked = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        picked.push(path);
        picked.len() - 1
    }

    fn read(&self, id: usize, held: bool) -> Result<Option<Read>, String> {
        let path = self.path(id)?;
        if path.try_exists().is_ok_and(|there| !there) {
            return Err(GONE.to_owned());
        }
        // Never None, which says the page's copy still stands: a write would go over the new one.
        let read = read_tdf(&path)
            .and_then(|Followed { stamp, text, .. }| {
                Some(Read {
                    text: text?,
                    modified: stamp.0,
                    size: stamp.1,
                })
            })
            .ok_or("The file could not be read, or is being saved")?;
        let mut last = self
            .1
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if held && last.get(&id) == Some(&read) {
            return Ok(None);
        }
        last.insert(id, read.clone());
        Ok(Some(read))
    }

    fn path(&self, id: usize) -> Result<PathBuf, String> {
        let picked = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        picked
            .get(id)
            .cloned()
            .ok_or_else(|| "No such file".to_owned())
    }
}

/// Asks for the .tdf; None when the person cancels.
#[tauri::command]
pub async fn tdf_pick<R: Runtime>(window: WebviewWindow<R>) -> Option<Pick> {
    let path = window
        .dialog()
        .file()
        .set_parent(&window)
        .add_filter("TOM tournament", &["tdf"])
        .blocking_pick_file()
        .and_then(|path| path.into_path().ok())?;
    let name = path.file_name()?.to_string_lossy().into_owned();
    let id = window.state::<Picked>().add(path);
    awake::hold();
    Some(Pick { id, name })
}

/// What the page is told of a file that is gone, which picking it again
/// mends; anything else passes.
const GONE: &str = "gone";

/// The file, or None while it is the one the page `held` from the last read.
/// Off the thread the window draws from, and read whole each time: a
/// drive's clock can put two saves at one time.
#[tauri::command]
pub async fn tdf_read<R: Runtime>(
    app: AppHandle<R>,
    id: usize,
    held: bool,
) -> Result<Option<Read>, String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<Picked>().read(id, held))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn tdf_write(picked: State<'_, Picked>, id: usize, text: String) -> Result<(), String> {
    let path = picked.path(id)?;
    tauri::async_runtime::spawn_blocking(move || replace(&path, &text))
        .await
        .map_err(|err| err.to_string())?
        .map_err(|err| err.to_string())
}

/// Puts `text` in the file whole or not at all: this is the event's only
/// copy, and a full disk halfway through would leave TOM nothing to open.
fn replace(path: &Path, text: &str) -> std::io::Result<()> {
    let path = path.canonicalize()?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |at| at.as_nanos());
    let beside = path.with_extension(format!("{now}.saving"));
    // Only ever a file of its own, so nothing that was there is lost.
    let mut file = fs::File::create_new(&beside)?;
    let written = file
        .write_all(text.as_bytes())
        .and_then(|()| file.sync_all())
        .and_then(|()| fs::set_permissions(&beside, fs::metadata(&path)?.permissions()))
        .and_then(|()| fs::rename(&beside, &path));
    if written.is_err() {
        let _ = fs::remove_file(&beside);
    }
    written
}

/// The picker the site's pages find, where the webview has none of its own.
/// The page tells a save by its time, so one at the time of the last gets a
/// later one; an older file put in its place keeps its own, which is how the page
/// knows it is old.
pub fn script() -> String {
    let site = shell::SITE_HOST;
    format!(
        "(() => {{ if (location.hostname !== '{site}' || window.showOpenFilePicker) return; \
         const call = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args); \
         window.showOpenFilePicker = async () => {{ \
         const pick = await call('tdf_pick'); \
         if (!pick) throw new DOMException('No file picked', 'AbortError'); \
         const id = pick.id; let file, at = 0, disk; \
         return [{{ name: pick.name, \
         getFile: async () => {{ const read = await call('tdf_read', {{ id, held: !!file }}) \
         .catch(why => {{ throw why === '{GONE}' ? new DOMException(why, 'NotFoundError') : new Error(why); }}); \
         if (read) {{ at = read.modified < disk ? read.modified : Math.max(read.modified, at + 1); disk = read.modified; \
         file = new File([read.text], pick.name, {{ lastModified: at }}); }} \
         return file; }}, \
         createWritable: async () => {{ let text = ''; \
         return {{ write: async data => {{ text += data; }}, close: () => call('tdf_write', {{ id, text }}) }}; }} \
         }}]; }}; }})();"
    )
}

#[cfg(test)]
mod tests {
    use super::{Picked, replace, script};

    #[test]
    fn a_page_reaches_only_a_picked_file() {
        let picked = Picked::default();
        assert!(picked.path(0).is_err());
        let id = picked.add("/tmp/event.tdf".into());
        assert_eq!(
            picked.path(id).unwrap(),
            std::path::Path::new("/tmp/event.tdf")
        );
        assert!(picked.path(id + 1).is_err());
    }

    #[test]
    fn a_write_replaces_the_file_whole() {
        let dir = std::env::temp_dir().join(format!("tdf-write-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("event.tdf");
        assert!(
            replace(&file, "new").is_err(),
            "a file that is gone stays gone"
        );
        std::fs::write(&file, "old").unwrap();
        replace(&file, "new").unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "new");
        assert_eq!(
            std::fs::read_dir(&dir).unwrap().count(),
            1,
            "nothing left beside it"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_read_that_fails_is_never_called_unchanged() {
        let dir = std::env::temp_dir().join(format!("tdf-read-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("event.tdf");
        let picked = Picked::default();
        let id = picked.add(file.clone());
        assert_eq!(picked.read(id, false).err().unwrap(), "gone");
        std::fs::write(&file, "one").unwrap();
        assert!(picked.read(id, false).unwrap().is_some());
        assert!(picked.read(id, true).unwrap().is_none());
        assert!(
            picked.read(id, false).unwrap().is_some(),
            "a page that reloaded"
        );
        let modified = std::fs::metadata(&file).unwrap().modified().unwrap();
        std::fs::write(&file, "two").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        assert!(
            picked.read(id, true).unwrap().is_some(),
            "another save at the same time"
        );
        std::fs::write(&file, [0xFF; 3]).unwrap();
        assert!(picked.read(id, true).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_picker_is_only_the_sites_and_only_where_missing() {
        let script = script();
        assert!(script.contains("location.hostname !== 'events.ciphermaniac.com'"));
        assert!(script.contains("|| window.showOpenFilePicker) return;"));
    }
}
