//! Desktop and inbox support for unattended work, including saved briefing history.
pub(crate) mod commands;
pub(crate) mod desktop;
pub(crate) mod login_item;
mod notification_os;
pub(crate) mod policy;

use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BriefingContext {
    pub symbols: Vec<String>,
    pub principles_checked: usize,
    pub new_facts: usize,
    pub disputed_entity_ids: Vec<String>,
    /// Host-computed sections for the Schedule reader; the narrative is never parsed.
    #[serde(default)]
    pub changed: BriefingChanged,
    #[serde(default)]
    pub ahead: Vec<BriefingCheck>,
    /// Missing on a briefing saved before editions means morning.
    #[serde(default)]
    #[cfg_attr(
        test,
        ts(
            as = "Option<crate::scheduled_tasks::types::BriefingEdition>",
            optional
        )
    )]
    pub edition: crate::scheduled_tasks::types::BriefingEdition,
    /// Watches and other runs since the previous briefing that were not posted in Bot.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(test, ts(as = "Option<Vec<BackgroundRun>>", optional))]
    pub background_runs: Vec<BackgroundRun>,
}

/// One unannounced run the briefing may mention.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BackgroundRun {
    pub task_id: String,
    pub task: String,
    pub ran_at_ms: i64,
    pub run_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub message_id: Option<String>,
}

/// What changed in World since the previous briefing, counted by the host.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BriefingChanged {
    pub names: usize,
    pub relations: usize,
    pub conflicts: usize,
    /// The changes recorded for this historical run, newest first.
    pub rows: Vec<BriefingChange>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BriefingChange {
    /// `claim_added`, `claim_disputed` or `source_retained`.
    pub kind: String,
    pub subject_id: Option<String>,
    pub summary: String,
}

/// A Journal check that is due, pointed to rather than quoted in full.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BriefingCheck {
    pub journal_id: String,
    pub title: String,
    pub by_date: Option<String>,
}

/// A paragraph this short and wholly bold is a label ("**As of Nov 6**"), not prose.
const LABEL_CHARS: usize = 60;

/// Paragraph boundaries are parsed before stripping Markdown; Unicode scalars,
/// rather than UTF-8 bytes, define the product's 280-character limit. A leading
/// bold label paragraph is skipped when prose follows it.
pub(crate) fn summary(markdown: &str) -> String {
    let mut result = String::new();
    let mut label = None;
    let mut paragraph = false;
    let mut strong = 0usize;
    let mut plain = false;
    let mut list_depth = 0usize;
    for event in Parser::new_ext(markdown, Options::ENABLE_TABLES) {
        match event {
            Event::Start(Tag::List(_)) => list_depth += 1,
            Event::End(TagEnd::List(_)) => list_depth -= 1,
            Event::Start(Tag::Paragraph) if list_depth == 0 => {
                paragraph = true;
                plain = false;
                result.clear();
            }
            Event::End(TagEnd::Paragraph) if paragraph => {
                paragraph = false;
                if plain || label.is_some() || result.trim().chars().count() > LABEL_CHARS {
                    break;
                }
                label = Some(std::mem::take(&mut result));
            }
            Event::Start(Tag::Strong) => strong += 1,
            Event::End(TagEnd::Strong) => strong = strong.saturating_sub(1),
            Event::Text(text) | Event::Code(text) if paragraph => {
                plain |= strong == 0 && !text.trim().is_empty();
                result.push_str(&text);
            }
            Event::SoftBreak | Event::HardBreak if paragraph => result.push(' '),
            _ => {}
        }
    }
    if result.trim().is_empty() {
        result = label.unwrap_or_default();
    }
    crate::util::shorten(
        &result.split_whitespace().collect::<Vec<_>>().join(" "),
        280,
    )
}

pub(crate) fn system_language() -> String {
    // GUI launches on macOS need not inherit LANG. Read only the OS language
    // preference; no user workspace command or shell is involved.
    #[cfg(target_os = "macos")]
    if let Ok(output) = crate::process_lease::macos_commands::output(
        std::process::Command::new("/usr/bin/defaults").args(["read", "-g", "AppleLanguages"]),
    ) {
        if output.status.success() && output.stdout.len() < 4096 {
            if let Some(language) = String::from_utf8_lossy(&output.stdout)
                .lines()
                .map(|line| line.trim().trim_matches(|ch| matches!(ch, '"' | ',')))
                .find(|line| line.as_bytes().first().is_some_and(u8::is_ascii_alphabetic))
            {
                return if language.starts_with("ko") {
                    "ko"
                } else {
                    "en"
                }
                .into();
            }
        }
    }
    let language = ["LC_ALL", "LC_MESSAGES", "LANG"]
        .into_iter()
        .find_map(|name| std::env::var(name).ok().filter(|value| !value.is_empty()));
    if language.is_some_and(|value| value.starts_with("ko")) {
        "ko"
    } else {
        "en"
    }
    .into()
}

#[cfg(test)]
mod tests;
