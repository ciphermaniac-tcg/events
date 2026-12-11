//! The .tdf a site page links, in a webview without the File System Access
//! API (`WebKit` on the Mac and on Linux). The script gives the page the
//! `showOpenFilePicker` it lacks, so the site follows TOM's file here as it
//! does in Chrome: the person picks the file in the app's own dialog, and the
//! page may then read and write that file and no other. A pick lasts until
//! the app quits.

use std::{path::PathBuf, sync::Mutex, time::UNIX_EPOCH};

use serde::Serialize;
use tauri::{Manager, Runtime, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use crate::shell;

/// Every file picked since the app started; a page names one by its place.
#[derive(Default)]
pub struct Picked(Mutex<Vec<PathBuf>>);

#[derive(Serialize)]
pub struct Pick {
    id: usize,
    name: String,
}

#[derive(Serialize)]
pub struct Read {
    text: String,
    modified: u64,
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
    Some(Pick { id, name })
}

#[tauri::command]
#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri hands a command its arguments by value"
)]
pub fn tdf_read(picked: State<'_, Picked>, id: usize) -> Result<Read, String> {
    let path = picked.path(id)?;
    let modified = std::fs::metadata(&path)
        .and_then(|meta| meta.modified())
        .map_err(|err| err.to_string())?
        .duration_since(UNIX_EPOCH)
        .map_err(|err| err.to_string())?;
    let text = std::fs::read_to_string(&path).map_err(|err| err.to_string())?;
    Ok(Read {
        text,
        modified: u64::try_from(modified.as_millis()).unwrap_or(u64::MAX),
    })
}

#[tauri::command]
#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri hands a command its arguments by value"
)]
pub fn tdf_write(picked: State<'_, Picked>, id: usize, text: String) -> Result<(), String> {
    std::fs::write(picked.path(id)?, text).map_err(|err| err.to_string())
}

/// The picker the site's pages find, where the webview has none of its own.
pub fn script() -> String {
    let site = shell::SITE_HOST;
    format!(
        "(() => {{ if (location.hostname !== '{site}' || window.showOpenFilePicker) return; \
         const call = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args); \
         window.showOpenFilePicker = async () => {{ \
         const pick = await call('tdf_pick'); \
         if (!pick) throw new DOMException('No file picked', 'AbortError'); \
         const id = pick.id; \
         return [{{ name: pick.name, \
         getFile: async () => {{ const read = await call('tdf_read', {{ id }}); \
         return new File([read.text], pick.name, {{ lastModified: read.modified }}); }}, \
         createWritable: async () => {{ let text = ''; \
         return {{ write: async data => {{ text += data; }}, close: () => call('tdf_write', {{ id, text }}) }}; }} \
         }}]; }}; }})();"
    )
}

#[cfg(test)]
mod tests {
    use super::{Picked, script};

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
    fn the_picker_is_only_the_sites_and_only_where_missing() {
        let script = script();
        assert!(script.contains("location.hostname !== 'events.ciphermaniac.com'"));
        assert!(script.contains("|| window.showOpenFilePicker) return;"));
    }
}
