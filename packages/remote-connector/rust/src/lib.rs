//! Agent Chamber Connector. The wire contract belongs to remote-protocol.
pub mod adapter;
#[cfg(any(
    windows,
    all(target_os = "macos", target_arch = "aarch64"),
    all(target_os = "linux", target_arch = "x86_64")
))]
pub mod antigravity;
pub mod background;
pub mod bridge;
mod catalog;
pub mod claude;
pub mod cloud;
pub mod codex;
pub mod common;
pub mod control;
pub mod device;
mod device_status;
pub mod dist;
pub mod dsh;
pub mod host;
mod identity;
pub mod journal;
pub mod kimi;
mod local_files;
pub mod manager;
mod media;
pub mod pair;
mod pool;
mod profile;
pub mod vault;
pub mod wire;
