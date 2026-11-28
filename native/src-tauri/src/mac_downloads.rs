//! Downloads on the Mac land in Downloads, as Safari's do, and Finder then
//! shows the file, so a saved export or share image is never left unseen.
//! `WebKit` names no file when a download ends, so each is kept by its
//! address from when it starts.

use std::path::PathBuf;

use tauri::{Url, webview::DownloadEvent};

/// Where each download under way is going, by its address.
#[cfg(target_os = "macos")]
static GOING: std::sync::Mutex<Vec<(Url, PathBuf)>> = std::sync::Mutex::new(Vec::new());

/// Lets each download go where `WebKit` puts it, then shows it in Finder.
#[cfg(target_os = "macos")]
pub fn on_download<R: tauri::Runtime>(
    _webview: tauri::Webview<R>,
    event: DownloadEvent<'_>,
) -> bool {
    let mut going = GOING
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(saved) = follow(&mut going, event)
        && let Err(err) = tauri_plugin_opener::reveal_item_in_dir(&saved)
    {
        log::warn!("could not show the download: {err}");
    }
    true
}

/// Keeps a download that starts; gives the file one that ends saved.
fn follow(going: &mut Vec<(Url, PathBuf)>, event: DownloadEvent<'_>) -> Option<PathBuf> {
    match event {
        DownloadEvent::Requested { url, destination } => {
            going.push((url, destination.clone()));
            None
        }
        DownloadEvent::Finished { url, path, success } => {
            let kept = going
                .iter()
                .position(|(started, _)| *started == url)
                .map(|index| going.remove(index).1);
            path.or(kept).filter(|_| success)
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::follow;
    use std::path::PathBuf;
    use tauri::{Url, webview::DownloadEvent};

    #[test]
    fn shows_the_file_a_download_saved() {
        let url = Url::parse("blob:https://events.ciphermaniac.com/1f2e").unwrap();
        let mut going = Vec::new();
        let mut destination = PathBuf::from("/Users/organizer/Downloads/Larkspur Open.tdf");
        let started = DownloadEvent::Requested {
            url: url.clone(),
            destination: &mut destination,
        };
        assert_eq!(follow(&mut going, started), None);
        let ended = DownloadEvent::Finished {
            url: url.clone(),
            path: None,
            success: true,
        };
        assert_eq!(
            follow(&mut going, ended),
            Some(PathBuf::from(
                "/Users/organizer/Downloads/Larkspur Open.tdf"
            ))
        );
        assert_eq!(
            going,
            Vec::<(Url, PathBuf)>::new(),
            "nothing left under way"
        );
        let failed = DownloadEvent::Finished {
            url,
            path: None,
            success: false,
        };
        assert_eq!(follow(&mut going, failed), None, "nothing to show");
    }
}
