use reqwest::Url;
use roxmltree::{Document, Node, ParsingOptions};
use scraper::Html;

use super::{entry_date, listing_url, Listing};
use crate::web::{source_title, validate_url_shape, WebError};

const ATOM_NAMESPACE: &str = "http://www.w3.org/2005/Atom";
const RSS_NAMESPACE: &str = "http://purl.org/rss/1.0/";
const RDF_NAMESPACE: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const XML_NAMESPACE: &str = "http://www.w3.org/XML/1998/namespace";
const MAX_XML_NODES: u32 = 250_000;

pub(in crate::web) struct Feed {
    pub kind: &'static str,
    pub title: Option<String>,
    pub listing: Listing,
}

pub(in crate::web) fn feed_media_kind(media_type: &str) -> Option<&'static str> {
    match media_type {
        "application/rss+xml" => Some("rss"),
        "application/atom+xml" => Some("atom"),
        _ => None,
    }
}

pub(in crate::web) fn read_feed(
    text: &str,
    media_type: &str,
    page_url: &Url,
) -> Result<Option<Feed>, WebError> {
    let declared_feed = feed_media_kind(media_type).is_some();
    if !declared_feed && !xml_may_be_feed(text, media_type) {
        return Ok(None);
    }
    let options = ParsingOptions {
        nodes_limit: MAX_XML_NODES,
        ..ParsingOptions::default() // DTDs and their entity declarations are disabled.
    };
    let document = match Document::parse_with_options(text, options) {
        Ok(document) => document,
        Err(_) if declared_feed => return Err(WebError::UnreadableFeed),
        Err(_) => return Ok(None),
    };
    let root = document.root_element();
    let (kind, channel, entries, namespace) =
        match (root.tag_name().name(), root.tag_name().namespace()) {
            ("rss", None) => ("rss", child(root, "channel", None), root, None),
            ("RDF", Some(RDF_NAMESPACE))
                if child(root, "channel", Some(RSS_NAMESPACE)).is_some() =>
            {
                (
                    "rss",
                    child(root, "channel", Some(RSS_NAMESPACE)),
                    root,
                    Some(RSS_NAMESPACE),
                )
            }
            ("feed", namespace @ (None | Some(ATOM_NAMESPACE))) => {
                ("atom", Some(root), root, namespace)
            }
            _ if declared_feed => return Err(WebError::UnreadableFeed),
            _ => return Ok(None),
        };
    let channel = channel.ok_or(WebError::UnreadableFeed)?;
    let title = child(channel, "title", namespace).map(node_text);
    let entry_name = if kind == "atom" { "entry" } else { "item" };
    let entries = if kind == "rss" && namespace.is_none() {
        channel
    } else {
        entries
    };
    let mut listing = Listing::default();
    let mut has_entries = false;
    for entry in entries
        .children()
        .filter(|node| tagged(*node, entry_name, namespace))
    {
        has_entries = true;
        let links = entry
            .children()
            .filter(|node| tagged(*node, "link", namespace));
        let url = if kind == "atom" {
            links
                .filter(|node| matches!(node.attribute("rel"), None | Some("alternate")))
                .find_map(|link| listing_url(&xml_base(link, page_url)?, link.attribute("href")?))
        } else {
            links
                .filter(|link| link.attribute("href").is_none())
                .find_map(|link| listing_url(&xml_base(link, page_url)?, &node_text(link)))
                .or_else(|| {
                    let guid = child(entry, "guid", namespace)?;
                    if guid.attribute("isPermaLink") == Some("false") {
                        return None;
                    }
                    listing_url(&xml_base(guid, page_url)?, &node_text(guid))
                })
        };
        if let Some(url) = url {
            let Some(title) = entry_title(entry, kind, namespace, &url) else {
                continue;
            };
            let date = if kind == "atom" {
                child(entry, "published", namespace)
                    .and_then(|node| entry_date(&node_text(node)))
                    .or_else(|| {
                        child(entry, "updated", namespace)
                            .and_then(|node| entry_date(&node_text(node)))
                            .map(|date| format!("Updated {date}"))
                    })
            } else {
                child(entry, "pubDate", namespace).and_then(|node| entry_date(&node_text(node)))
            };
            listing.insert(&title, url, date);
        }
    }
    if has_entries && listing.is_empty() {
        return Err(WebError::UnreadableFeed);
    }
    Ok(Some(Feed {
        kind,
        title,
        listing,
    }))
}

fn entry_title(
    entry: Node<'_, '_>,
    kind: &str,
    namespace: Option<&str>,
    url: &str,
) -> Option<String> {
    child(entry, "title", namespace)
        .map(node_text)
        .filter(|title| !title.trim().is_empty())
        .or_else(|| {
            if kind != "rss" {
                return None;
            }
            let description = node_text(child(entry, "description", namespace)?);
            let text = Html::parse_fragment(&description)
                .root_element()
                .text()
                .collect::<Vec<_>>()
                .join(" ");
            Some(if text.trim().is_empty() {
                source_title(None, url)
            } else {
                text
            })
        })
}

fn xml_may_be_feed(text: &str, media_type: &str) -> bool {
    let text = text.trim_start();
    text.starts_with('<')
        && (matches!(media_type, "application/xml" | "text/xml")
            || media_type.ends_with("+xml")
            || (matches!(media_type, "text/plain" | "" | "application/octet-stream")
                && ["<?xml", "<rss", "<feed", "<rdf:RDF"]
                    .iter()
                    .any(|prefix| text.starts_with(prefix))))
}

fn tagged(node: Node<'_, '_>, name: &str, namespace: Option<&str>) -> bool {
    node.is_element() && node.tag_name().name() == name && node.tag_name().namespace() == namespace
}

fn child<'a, 'input>(
    node: Node<'a, 'input>,
    name: &str,
    namespace: Option<&str>,
) -> Option<Node<'a, 'input>> {
    node.children().find(|node| tagged(*node, name, namespace))
}

fn node_text(node: Node<'_, '_>) -> String {
    node.descendants()
        .filter(Node::is_text)
        .filter_map(|node| node.text())
        .collect()
}

fn xml_base(node: Node<'_, '_>, page_url: &Url) -> Option<Url> {
    let bases: Vec<_> = node
        .ancestors()
        .filter_map(|node| node.attribute((XML_NAMESPACE, "base")))
        .collect();
    bases
        .into_iter()
        .rev()
        .try_fold(page_url.clone(), |base, href| {
            let url = base.join(href).ok()?;
            validate_url_shape(&url).ok()?;
            Some(url)
        })
}
