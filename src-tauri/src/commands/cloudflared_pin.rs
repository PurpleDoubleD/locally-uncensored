//! The one cloudflared release the internet tunnel runs on (314-PINS).
//!
//! The tunnel used to fetch `releases/latest` and could only check host, size
//! and file header: whatever Cloudflare (or anyone holding that release
//! channel) published that day was written to disk and started. Now LU names
//! one version, and each platform file carries its exact size and SHA-256,
//! the same way MinGit is pinned (install/git_portable.rs). A file that does
//! not match is never written, so it is never started.
//!
//! The price: trycloudflare's quick tunnel API moves on (2026-06-15, an old
//! client got "500 / error code 1101"), so the pin has to move with LU
//! releases. Move it by reading the release from the GitHub API: version,
//! asset size and asset `digest` for the five files below.

use sha2::{Digest, Sha256};

/// The cloudflared release LU fetches. Read from the GitHub API (asset size
/// and digest) on 26.11.2026, release published 23.11.2026.
pub(crate) const CLOUDFLARED_VERSION: &str = "2026.11.2";

/// The day Cloudflare published that release (UTC, YYYY-MM-DD). Move it
/// together with the version: `scripts/check-pin-age.mjs` reads it and says
/// when the pin is older than 45 days, because trycloudflare turns old
/// clients away.
// Read by that script and by a test only, never by the app itself.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) const CLOUDFLARED_PUBLISHED: &str = "2026-11-23";

/// The running download as the Downloads tray shows it: bytes of bytes, the
/// speed, and from those the time left.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct DownloadView {
    pub running: bool,
    pub done: u64,
    pub total: u64,
    pub speed: u64,
}

static DOWNLOAD: std::sync::Mutex<DownloadView> =
    std::sync::Mutex::new(DownloadView { running: false, done: 0, total: 0, speed: 0 });

pub(crate) fn download_view() -> DownloadView {
    *DOWNLOAD.lock().unwrap_or_else(|e| e.into_inner())
}

/// The download is a tray row for as long as this value lives, also when the
/// download ends in an error.
pub(crate) struct DownloadRow {
    started: std::time::Instant,
}

pub(crate) fn begin_download(total: u64) -> DownloadRow {
    *DOWNLOAD.lock().unwrap_or_else(|e| e.into_inner()) = DownloadView { running: true, done: 0, total, speed: 0 };
    DownloadRow { started: std::time::Instant::now() }
}

impl DownloadRow {
    /// `done` bytes have arrived. The speed is the average since the start:
    /// the file is some 40 to 55 MB, too short for a window to pay off.
    pub(crate) fn advance(&self, done: u64) {
        let speed = average_speed(done, self.started.elapsed());
        let mut view = DOWNLOAD.lock().unwrap_or_else(|e| e.into_inner());
        view.done = done;
        view.speed = speed;
    }
}

impl Drop for DownloadRow {
    fn drop(&mut self) {
        *DOWNLOAD.lock().unwrap_or_else(|e| e.into_inner()) = DownloadView::default();
    }
}

/// Bytes per second over `elapsed`. Nothing in the first quarter second, when
/// one early chunk would read as a wild number.
pub(crate) fn average_speed(done: u64, elapsed: std::time::Duration) -> u64 {
    let ms = elapsed.as_millis() as u64;
    if ms < 250 {
        return 0;
    }
    done.saturating_mul(1000) / ms
}

/// One cloudflared download: where it lives, its exact size and its SHA-256.
/// `tgz` marks the macOS files, which are a gzip tarball around the binary;
/// `inner_sha256` is the SHA-256 of that binary, checked after unpacking.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct CloudflaredAsset {
    pub url: &'static str,
    pub bytes: u64,
    pub sha256: &'static str,
    pub tgz: bool,
    pub inner_sha256: Option<&'static str>,
}

pub(crate) const CF_WINDOWS_X64: CloudflaredAsset = CloudflaredAsset {
    url: "https://github.com/cloudflare/cloudflared/releases/download/2026.11.2/cloudflared-windows-amd64.exe",
    bytes: 55_470_800,
    sha256: "555b46c85582461d189cac30d14ad05480d612613801be9f110b8ce08c5b2113",
    tgz: false,
    inner_sha256: None,
};

pub(crate) const CF_LINUX_X64: CloudflaredAsset = CloudflaredAsset {
    url: "https://github.com/cloudflare/cloudflared/releases/download/2026.11.2/cloudflared-linux-amd64",
    bytes: 40_334_417,
    sha256: "56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf",
    tgz: false,
    inner_sha256: None,
};

pub(crate) const CF_LINUX_ARM64: CloudflaredAsset = CloudflaredAsset {
    url: "https://github.com/cloudflare/cloudflared/releases/download/2026.11.2/cloudflared-linux-arm64",
    bytes: 37_820_665,
    sha256: "04a7b7f08bce85d56b26ffe1fdbfbb21a074495a363d16f0783c40e25b5c5281",
    tgz: false,
    inner_sha256: None,
};

// For the two macOS files the release notes list the SHA-256 of the binary
// inside the tarball, the GitHub API the one of the .tgz itself. Both are
// pinned: the .tgz before unpacking, the binary after. Checked on 26.11.2026
// by hashing both downloads and their unpacked binaries.
pub(crate) const CF_MAC_X64: CloudflaredAsset = CloudflaredAsset {
    url: "https://github.com/cloudflare/cloudflared/releases/download/2026.11.2/cloudflared-darwin-amd64.tgz",
    bytes: 21_885_875,
    sha256: "6153d9ec629174882a3adbff2f7dc5a24b4f3bdd7ccc38eaa84fba26eb890311",
    tgz: true,
    inner_sha256: Some("870dc2094f98befdd993c455234562be4eee51f8fca6e2e356df4579fa7e6766"),
};

pub(crate) const CF_MAC_ARM64: CloudflaredAsset = CloudflaredAsset {
    url: "https://github.com/cloudflare/cloudflared/releases/download/2026.11.2/cloudflared-darwin-arm64.tgz",
    bytes: 19_889_939,
    sha256: "f6d58eeec91ad1ec5fd1f7e4a587303772929b2625be5d24068033851c36ff55",
    tgz: true,
    inner_sha256: Some("8654fbdc9057f3e13e95f7892f417f8643113bee1b91ee2388fd0acb05210d55"),
};

/// The file for this system (`std::env::consts::OS` and `ARCH`). Windows on
/// ARM keeps the x64 build it always got (it runs under emulation, and
/// Cloudflare ships no Windows arm64 file).
pub(crate) fn cloudflared_for(os: &str, arch: &str) -> Option<&'static CloudflaredAsset> {
    match (os, arch) {
        ("windows", "x86_64" | "aarch64") => Some(&CF_WINDOWS_X64),
        ("linux", "x86_64") => Some(&CF_LINUX_X64),
        ("linux", "aarch64") => Some(&CF_LINUX_ARM64),
        ("macos", "x86_64") => Some(&CF_MAC_X64),
        ("macos", "aarch64") => Some(&CF_MAC_ARM64),
        _ => None,
    }
}

/// The downloaded bytes are the pinned file: exact size, then SHA-256.
pub(crate) fn verify_download(bytes: &[u8], want: &CloudflaredAsset) -> Result<(), String> {
    let refuse = "The downloaded cloudflared did not match the expected file, so LU did not use it. Try the tunnel again.";
    if bytes.len() as u64 != want.bytes {
        tracing::warn!("[Tunnel] cloudflared has {} bytes, expected {}", bytes.len(), want.bytes);
        return Err(refuse.to_string());
    }
    let got = sha256_hex(bytes);
    if !got.eq_ignore_ascii_case(want.sha256) {
        tracing::warn!("[Tunnel] cloudflared sha256 {got}, expected {}", want.sha256);
        return Err(refuse.to_string());
    }
    Ok(())
}

/// The binary unpacked from a macOS tarball is the pinned one. A tarball
/// asset without an inner digest is refused rather than trusted.
pub(crate) fn verify_inner_binary(bytes: &[u8], want: &CloudflaredAsset) -> Result<(), String> {
    let refuse = "The unpacked cloudflared did not match the expected file, so LU did not use it. Try the tunnel again.";
    let Some(expected) = want.inner_sha256 else {
        return Err(refuse.to_string());
    };
    let got = sha256_hex(bytes);
    if !got.eq_ignore_ascii_case(expected) {
        tracing::warn!("[Tunnel] unpacked cloudflared sha256 {got}, expected {expected}");
        return Err(refuse.to_string());
    }
    Ok(())
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// The cached binary is the pinned version: the marker file next to it,
/// written only after a verified install, names exactly this version.
pub(crate) fn marker_is_current(marker: Option<&str>) -> bool {
    marker.is_some_and(|m| m.trim() == CLOUDFLARED_VERSION)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_pinned_file_is_the_official_release_of_this_version() {
        for (asset, file) in [
            (&CF_WINDOWS_X64, "cloudflared-windows-amd64.exe"),
            (&CF_LINUX_X64, "cloudflared-linux-amd64"),
            (&CF_LINUX_ARM64, "cloudflared-linux-arm64"),
            (&CF_MAC_X64, "cloudflared-darwin-amd64.tgz"),
            (&CF_MAC_ARM64, "cloudflared-darwin-arm64.tgz"),
        ] {
            assert_eq!(
                asset.url,
                format!("https://github.com/cloudflare/cloudflared/releases/download/{CLOUDFLARED_VERSION}/{file}")
            );
            assert!(!asset.url.contains("latest"), "{file}");
            assert_eq!(asset.sha256.len(), 64, "{file}");
            assert!(asset.sha256.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)), "{file}");
            assert!(asset.bytes > 10_000_000 && asset.bytes < 100_000_000, "{file}");
            assert_eq!(asset.tgz, file.ends_with(".tgz"), "{file}");
            // A tarball carries the digest of its binary, a raw file none.
            assert_eq!(asset.inner_sha256.is_some(), asset.tgz, "{file}");
            if let Some(inner) = asset.inner_sha256 {
                assert_eq!(inner.len(), 64, "{file}");
                assert_ne!(inner, asset.sha256, "{file}");
            }
        }
    }

    #[test]
    fn the_speed_is_the_average_and_waits_for_a_quarter_second() {
        use std::time::Duration;
        assert_eq!(average_speed(1_000_000, Duration::from_millis(100)), 0);
        assert_eq!(average_speed(1_000_000, Duration::from_millis(500)), 2_000_000);
        assert_eq!(average_speed(0, Duration::from_secs(3)), 0);
        assert_eq!(average_speed(u64::MAX, Duration::from_secs(1)), u64::MAX / 1000);
    }

    #[test]
    fn the_download_is_a_row_only_while_it_runs() {
        assert!(!download_view().running);
        {
            let row = begin_download(CF_LINUX_X64.bytes);
            row.advance(1024);
            let view = download_view();
            assert!(view.running);
            assert_eq!((view.done, view.total), (1024, CF_LINUX_X64.bytes));
        }
        // Dropped, as on the error path: no row stays behind.
        assert_eq!(download_view(), DownloadView::default());
    }

    #[test]
    fn the_publish_day_is_a_real_date_for_the_age_check() {
        let day = chrono::NaiveDate::parse_from_str(CLOUDFLARED_PUBLISHED, "%Y-%m-%d")
            .expect("CLOUDFLARED_PUBLISHED must read YYYY-MM-DD");
        // cloudflared versions are year.month.patch: the two must agree.
        let (year, month) = {
            let mut parts = CLOUDFLARED_VERSION.split('.');
            (parts.next().unwrap(), parts.next().unwrap())
        };
        assert_eq!(day.format("%Y").to_string(), year);
        assert_eq!(day.format("%-m").to_string(), month);
    }

    #[test]
    fn every_platform_the_tunnel_serves_has_its_file() {
        assert_eq!(cloudflared_for("windows", "x86_64"), Some(&CF_WINDOWS_X64));
        assert_eq!(cloudflared_for("windows", "aarch64"), Some(&CF_WINDOWS_X64));
        assert_eq!(cloudflared_for("linux", "x86_64"), Some(&CF_LINUX_X64));
        assert_eq!(cloudflared_for("linux", "aarch64"), Some(&CF_LINUX_ARM64));
        assert_eq!(cloudflared_for("macos", "x86_64"), Some(&CF_MAC_X64));
        assert_eq!(cloudflared_for("macos", "aarch64"), Some(&CF_MAC_ARM64));
        assert_eq!(cloudflared_for("android", "aarch64"), None);
        assert_eq!(cloudflared_for("linux", "x86"), None);
        // The machine running this test is one LU serves.
        assert!(cloudflared_for(std::env::consts::OS, std::env::consts::ARCH).is_some());
    }

    #[test]
    fn the_checksum_decides_and_a_wrong_file_is_refused() {
        let body = b"hello cloudflared";
        let good: &'static str = Box::leak(sha256_hex(body).into_boxed_str());
        let want = CloudflaredAsset { url: "u", bytes: body.len() as u64, sha256: good, tgz: false, inner_sha256: None };
        assert_eq!(verify_download(body, &want), Ok(()));
        let wrong_sum = CloudflaredAsset { sha256: "0000000000000000000000000000000000000000000000000000000000000000", ..want };
        assert!(verify_download(body, &wrong_sum).unwrap_err().contains("did not match"));
        let wrong_size = CloudflaredAsset { bytes: 99, ..want };
        assert!(verify_download(body, &wrong_size).unwrap_err().contains("did not match"));
        // An HTML error page of the right length still fails on the digest.
        assert!(verify_download(b"<html>error page!", &want).is_err());
    }

    #[test]
    fn the_unpacked_mac_binary_is_checked_on_its_own_digest() {
        let binary = b"the binary inside";
        let inner: &'static str = Box::leak(sha256_hex(binary).into_boxed_str());
        let want = CloudflaredAsset { url: "u", bytes: 1, sha256: "x", tgz: true, inner_sha256: Some(inner) };
        assert_eq!(verify_inner_binary(binary, &want), Ok(()));
        assert!(verify_inner_binary(b"something else", &want).unwrap_err().contains("did not match"));
        let no_digest = CloudflaredAsset { inner_sha256: None, ..want };
        assert!(verify_inner_binary(binary, &no_digest).is_err());
    }

    #[test]
    fn only_a_marker_of_this_version_skips_the_download() {
        assert!(marker_is_current(Some(CLOUDFLARED_VERSION)));
        assert!(marker_is_current(Some(&format!("{CLOUDFLARED_VERSION}\n"))));
        assert!(!marker_is_current(Some("2026.3.0")));
        assert!(!marker_is_current(Some("")));
        assert!(!marker_is_current(None));
    }
}
