#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{env, fs::{self, File}, io::{self, BufRead, BufReader, Read}, os::windows::{fs::OpenOptionsExt, process::CommandExt},
    path::{Path, PathBuf}, process::{Child, Command, Stdio}, sync::{mpsc, Arc, Mutex}, thread, time::Duration};
use tauri::{Manager, Url, WebviewUrl, WebviewWindowBuilder, webview::NewWindowResponse};

const SHA: &str = "f8d162c0641dcee512132f3bcf8a68169c7ecb852efd8e1a46c9fec5a0f469ed";
const NO_WINDOW: u32 = 0x08000000;
const APP: &str = "/comfy-scratch/app";
fn invalid() -> io::Error { io::Error::other("Comfy Scratch Studio: local runtime unavailable") }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Ready { event: String, version: String, origin: String, app_url: String, pid: u32, reused: bool }

fn check(r: &Ready, child: u32) -> io::Result<Url> {
    let u = Url::parse(&r.app_url).map_err(|_| invalid())?;
    let port = u.port().filter(|&p| p != 0).ok_or_else(invalid)?;
    let expected = format!("http://127.0.0.1:{port}");
    let ticket = u.query().and_then(|q| q.strip_prefix("ticket="))
        .and_then(|q| q.strip_suffix("&view=studio")).ok_or_else(invalid)?;
    if r.event != "comfy_scratch_sidecar_ready" || r.version != env!("CARGO_PKG_VERSION") ||
        r.pid == 0 || r.reused == (r.pid == child) || r.origin != expected ||
        r.app_url != format!("{expected}{APP}?ticket={ticket}&view=studio") ||
        ticket.len() != 48 || !ticket.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) {
        return Err(invalid());
    }
    Ok(u)
}

fn program(dir: &Path) -> io::Result<(PathBuf, File)> {
    let runtime = PathBuf::from(env::var_os("APPDATA").ok_or_else(invalid)?)
        .join("ComfyScratchStudio/runtime/node.exe");
    if !runtime.is_absolute() { return Err(invalid()); }
    if !runtime.try_exists()? {
        // The same verified installer as the portable build. No silent download:
        // the script prompts in the foreground and cancellation is terminal.
        let ps = PathBuf::from(env::var_os("SystemRoot").ok_or_else(invalid)?)
            .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
        if !ps.is_absolute() || !Command::new(ps)
            .args(["-NoProfile", "-ExecutionPolicy", "RemoteSigned", "-File"])
            .arg(dir.join("bootstrap.ps1")).arg("-PrepareRuntime").creation_flags(NO_WINDOW)
            .status()?.success() { return Err(invalid()); }
    }
    let abs = fs::canonicalize(runtime)?;
    let mut f = File::options().read(true).share_mode(1).open(&abs)?;
    if !f.metadata()?.is_file() || f.metadata()?.len() > 150_000_000 { return Err(invalid()); }
    let mut digest = Sha256::new();
    io::copy(&mut f, &mut digest)?;
    if format!("{:x}", digest.finalize()) != SHA { return Err(invalid()); }
    Ok((abs, f))
}

// stdin is the ownership lease. The Node host alone owns queue drain and /free.
struct Lease(Child);
impl Drop for Lease {
    fn drop(&mut self) {
        drop(self.0.stdin.take());
        let _ = self.0.wait();
    }
}

fn start(dir: &Path) -> io::Result<(Option<Lease>, Url)> {
    let (node, _pin) = program(dir)?;
    let mut child = Lease(Command::new(node).arg(dir.join("app/standalone.mjs"))
        .arg("--tauri-sidecar").current_dir(dir).env_remove("NODE_OPTIONS").env_remove("NODE_PATH")
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).creation_flags(NO_WINDOW).spawn()?);
    let stdout = child.0.stdout.take().ok_or_else(invalid)?;
    let (tx, rx) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = Vec::new();
        if reader.by_ref().take(4097).read_until(b'\n', &mut line).is_ok() &&
            line.len() <= 4096 && line.last() == Some(&b'\n') {
            let _ = tx.send(serde_json::from_slice::<Ready>(&line).ok());
        }
        let _ = io::copy(&mut reader, &mut io::sink());
    });
    let r = rx.recv_timeout(Duration::from_secs(60)).map_err(|_| invalid())?.ok_or_else(invalid)?;
    let url = check(&r, child.0.id())?;
    if r.reused {
        if !child.0.wait()?.success() { return Err(invalid()); }
        return Ok((None, url));
    }
    Ok((Some(child), url))
}

fn main() {
    let owner = Arc::new(Mutex::new(None));
    let setup_owner = Arc::clone(&owner);
    let app = tauri::Builder::default().setup(move |app| {
        let dir = app.path().resource_dir()?.join("sidecar");
        let (lease, url) = start(&dir).map_err(|_| invalid())?;
        *setup_owner.lock().map_err(|_| invalid())? = lease;
        let trusted = url.origin();
        WebviewWindowBuilder::new(app, "studio", WebviewUrl::External(url))
            .title("Comfy Scratch Studio").inner_size(1280.0, 820.0).min_inner_size(460.0, 600.0)
            .on_navigation(move |u| u.origin() == trusted && u.path() == APP &&
                u.username().is_empty() && u.password().is_none())
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .build().map_err(|_| invalid())?;
        Ok(())
    }).build(tauri::generate_context!());
    let code = app.map(|a| a.run_return(|_, _| {})).unwrap_or(1);
    if let Ok(mut slot) = owner.lock() { drop(slot.take()); }
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_one_local_ticket_and_matching_ownership() {
        let mut r = Ready { event: "comfy_scratch_sidecar_ready".into(), version: env!("CARGO_PKG_VERSION").into(),
            pid: 41, reused: false, origin: "http://127.0.0.1:24871".into(),
            app_url: format!("http://127.0.0.1:24871{APP}?ticket={}&view=studio", "a".repeat(48)) };
        assert!(check(&r, 41).is_ok());
        assert!(check(&r, 42).is_err());
        r.reused = true;
        assert!(check(&r, 42).is_ok());
        assert!(check(&r, 41).is_err());
        r.app_url.push_str("&view=studio");
        assert!(check(&r, 42).is_err());
    }
}
