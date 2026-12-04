//! Chat turn infrastructure below the command layer: the progress stream, local
//! tool activity, artifacts and charts, the control channel and per-turn resources.

pub(crate) mod activity;
pub(crate) mod approvals;
pub(crate) mod artifacts;
pub(crate) mod bot_inbox;
pub(crate) mod bot_memory;
pub(crate) mod cards;
pub(crate) mod chart;
pub(crate) mod control;
pub(crate) mod execution_session;
pub(crate) mod grid;
pub(crate) mod handoff;
pub(crate) mod home;
pub(crate) mod live;
pub(crate) mod local_files;
pub(crate) mod progress;
pub(crate) mod questions;
pub(crate) mod replay;
pub(crate) mod surface;
pub(crate) mod timeline;
pub(crate) mod turn;
pub(crate) mod waiting;
