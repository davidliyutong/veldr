//! Hub and node share the machine transport. Only the node admits plugin
//! requests and hands independent data streams to their native endpoints.
#![cfg(unix)]
pub mod activation;
pub mod admin;
mod runtime;
pub use runtime::{command, Namespace, Services};
mod endpoint;
mod launcher;
pub use launcher::{CommandFactory, Launcher, SpawnedChild};
pub mod session;
mod transfer;
pub use net_machine as transport;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
