//! Discovery projections of publisher listings. URLs are delivered as ordinary
//! Markdown links and go through the same fetch gate as any other page link.

mod feed;

use std::collections::{HashMap, HashSet};
use std::fmt::Write;
use std::sync::LazyLock;

use chrono::{DateTime, NaiveDate};
use pulldown_cmark::{Event, Parser, Tag};
use reqwest::Url;
use scraper::{ElementRef, Html, Selector};
use serde_json::Value;

use crate::web::{normalized_publication_time, usable_title, validate_url_shape};
pub(in crate::web) use feed::{feed_media_kind, read_feed};

const MAX_ENTRIES: usize = 512;
const MAX_URL_BYTES: usize = 2_048; // Accepted by web_fetch and its delivered-link gate.
const MAX_LINKS_SCANNED: usize = 8_192;
const MAX_JSON_LD_BYTES: usize = 512 * 1024;
const MIN_STATIC_ENTRIES: usize = 2;

static ANCHORS: LazyLock<Selector> = LazyLock::new(|| selector("a[href]"));
static BASE: LazyLock<Selector> = LazyLock::new(|| selector("base[href]"));
static HEADLINE: LazyLock<Selector> =
    LazyLock::new(|| selector("h1,h2,h3,h4,h5,h6,[itemprop='headline']"));
static JSON_LD: LazyLock<Selector> =
    LazyLock::new(|| selector("script[type='application/ld+json' i]"));
static PAGE_TITLE: LazyLock<Selector> = LazyLock::new(|| selector("head title"));
static ARTICLE_HEADING: LazyLock<Selector> = LazyLock::new(|| selector("body h1"));

fn selector(pattern: &str) -> Selector {
    Selector::parse(pattern).expect("listing selector")
}

struct Entry {
    title: String,
    url: String,
    date: Option<String>,
}

#[derive(Default)]
pub(in crate::web) struct Listing {
    entries: Vec<Entry>,
    urls: HashMap<String, usize>,
    truncated: bool,
}

impl Listing {
    fn insert(&mut self, title: &str, url: String, date: Option<String>) {
        let title = readable_label(title);
        if title.is_empty() {
            return;
        }
        if let Some(&index) = self.urls.get(&url) {
            if self.entries[index].date.is_none() {
                self.entries[index].date = date;
            }
        } else if self.entries.len() >= MAX_ENTRIES {
            self.truncated = true;
        } else {
            self.urls.insert(url.clone(), self.entries.len());
            self.entries.push(Entry { title, url, date });
        }
    }

    pub(in crate::web) fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Compare parsed destinations, so relative links, entities, and fragments
    /// are matched by the destination that the delivered Markdown would open.
    pub(in crate::web) fn collapsed(&self, markdown: &str, page_url: &Url) -> bool {
        let preserved: HashSet<_> = Parser::new(markdown)
            .filter_map(|event| match event {
                Event::Start(Tag::Link { dest_url, .. }) => listing_url(page_url, &dest_url),
                _ => None,
            })
            .filter(|url| self.urls.contains_key(url))
            .collect();
        preserved.len() * 2 < self.entries.len()
    }

    pub(in crate::web) fn len(&self) -> usize {
        self.entries.len()
    }

    pub(in crate::web) fn markdown(&self) -> (String, bool) {
        let mut markdown = String::new();
        let mut truncated = self.truncated;
        for entry in &self.entries {
            let mut line = String::from("- ");
            if let Some(date) = &entry.date {
                write!(line, "{date} — ").expect("write listing date");
            }
            writeln!(
                line,
                "[{}](<{}>)",
                escape_label(&entry.title),
                entry.url.replace('\\', "\\\\").replace('&', "&amp;")
            )
            .expect("write listing link");
            if markdown.len() + line.len() > super::MAX_EXTRACTED_MARKDOWN_BYTES {
                truncated = true;
                break;
            }
            markdown.push_str(&line);
        }
        (markdown, truncated)
    }
}

fn readable_label(text: &str) -> String {
    const MAX_TITLE_BYTES: usize = 512;
    let mut label = String::new();
    for word in text
        .split(|ch: char| ch.is_whitespace() || ch.is_control())
        .filter(|word| !word.is_empty())
    {
        let remaining =
            MAX_TITLE_BYTES.saturating_sub(label.len() + usize::from(!label.is_empty()));
        let end = word.floor_char_boundary(remaining);
        if end == 0 {
            break;
        }
        if !label.is_empty() {
            label.push(' ');
        }
        label.push_str(&word[..end]);
        if end < word.len() {
            break;
        }
    }
    label
}

fn escape_label(text: &str) -> String {
    let mut escaped = String::new();
    for character in text.chars() {
        if matches!(
            character,
            '\\' | '[' | ']' | '*' | '_' | '`' | '&' | '<' | '>'
        ) {
            escaped.push('\\');
        }
        escaped.push(character);
    }
    escaped
}

fn listing_url(base: &Url, href: &str) -> Option<String> {
    let href = href.trim();
    if href.is_empty() || href.starts_with('#') || href.len() > MAX_URL_BYTES {
        return None;
    }
    let mut resolved = base.join(href).ok()?;
    validate_url_shape(&resolved).ok()?;
    resolved.set_fragment(None);
    let url = resolved.to_string();
    (url.len() <= MAX_URL_BYTES).then_some(url)
}

pub(in crate::web) fn html_base(document: &Html, page_url: &Url) -> Url {
    document
        .select(&BASE)
        .next()
        .and_then(|element| page_url.join(element.attr("href")?).ok())
        .filter(|base| validate_url_shape(base).is_ok())
        .unwrap_or_else(|| page_url.clone())
}

pub(in crate::web) fn static_listing(document: &Html, page_url: &Url) -> Listing {
    let base = html_base(document, page_url);
    let mut group_ids = HashMap::new();
    let mut groups: Vec<Listing> = Vec::new();
    for anchor in document.select(&ANCHORS).take(MAX_LINKS_SCANNED) {
        let parents: Vec<_> = anchor
            .ancestors()
            .filter_map(ElementRef::wrap)
            .take(64)
            .collect();
        if hidden_or_chrome(anchor) || parents.iter().copied().any(hidden_or_chrome) {
            continue;
        }
        let Some(url) = anchor
            .attr("href")
            .and_then(|href| listing_url(&base, href))
        else {
            continue;
        };
        if is_self_link(&url, page_url) {
            continue;
        }
        let (headline, date, repeated) = entry_context(anchor, &parents);
        if headline.is_none()
            && date.is_none()
            && repeated.is_none()
            && anchor.attr("rel") != Some("bookmark")
        {
            continue;
        }
        let region = parents
            .iter()
            .rev()
            .copied()
            .find(|parent| listing_region(*parent))
            .or_else(|| {
                // Generic cards can have no semantic container. Group sibling
                // cards only when they provide headline or date evidence.
                let card = repeated.filter(|_| headline.is_some() || date.is_some())?;
                card.parent().and_then(ElementRef::wrap)
            });
        let Some(mut region) = region else {
            continue;
        };
        if region.value().name() == "article" && repeated_link_block(region) {
            region = region.parent().and_then(ElementRef::wrap).unwrap_or(region);
        }
        let mut title = headline.unwrap_or(anchor).text().collect::<String>();
        if title.trim().is_empty() {
            title = anchor
                .attr("aria-label")
                .or_else(|| anchor.attr("title"))
                .unwrap_or("")
                .to_owned();
        }
        let index = *group_ids.entry(region.id()).or_insert_with(|| {
            groups.push(Listing::default());
            groups.len() - 1
        });
        groups[index].insert(&title, url, date);
    }
    // Only a repeated set counts. Separate content regions compete in document
    // order, so a standalone navigation list cannot add links to a main list.
    groups
        .into_iter()
        .rev()
        .filter(|group| group.len() >= MIN_STATIC_ENTRIES)
        .max_by_key(Listing::len)
        .unwrap_or_default()
}

fn hidden_or_chrome(element: ElementRef<'_>) -> bool {
    matches!(
        element.value().name(),
        "nav" | "aside" | "footer" | "template" | "noscript"
    ) || matches!(
        element.attr("role"),
        Some("navigation" | "banner" | "contentinfo" | "complementary")
    ) || element.attr("hidden").is_some()
        || element.attr("aria-hidden") == Some("true")
        || (element.value().name() == "header"
            && !element
                .ancestors()
                .filter_map(ElementRef::wrap)
                .take(64)
                .any(|parent| matches!(parent.value().name(), "article" | "main" | "section")))
}

fn listing_region(element: ElementRef<'_>) -> bool {
    matches!(
        element.value().name(),
        "main" | "article" | "section" | "ul" | "ol" | "dl" | "table"
    ) || matches!(element.attr("role"), Some("main" | "list" | "table"))
}

/// Match nearby dates only within an entry. A generic wrapper containing
/// several different links may be the entire listing, so stop before it can
/// assign one card's date to another.
fn entry_context<'a>(
    anchor: ElementRef<'a>,
    parents: &[ElementRef<'a>],
) -> (
    Option<ElementRef<'a>>,
    Option<String>,
    Option<ElementRef<'a>>,
) {
    let href = anchor.attr("href");
    let mut headline = anchor.select(&HEADLINE).next().or_else(|| {
        parents
            .iter()
            .copied()
            .take(2)
            .find(|el| HEADLINE.matches(el))
    });
    let mut repeated = None;
    let mut date = None;
    for scope in std::iter::once(anchor).chain(parents.iter().copied().take(4)) {
        let term_date = (scope.value().name() == "dd")
            .then(|| definition_date(scope))
            .flatten();
        let is_row = matches!(scope.value().name(), "li" | "tr")
            || scope.attr("role") == Some("listitem")
            || term_date.is_some();
        if listing_region(scope) && scope.value().name() != "article" {
            break;
        }
        if repeated.is_none() && (is_row || repeated_link_block(scope)) {
            repeated = Some(scope);
        }
        let nodes: Vec<_> = scope.descendants().take(97).collect();
        if nodes.len() == 97 {
            break;
        }
        let multiple_links = nodes
            .iter()
            .filter_map(|node| ElementRef::wrap(*node))
            .any(|link| {
                link.value().name() == "a"
                    && link.attr("href").is_some_and(|other| Some(other) != href)
            });
        if !is_row && multiple_links {
            break;
        }
        if !multiple_links && headline.is_none() {
            headline = nodes
                .iter()
                .filter_map(|node| ElementRef::wrap(*node))
                .find(|element| HEADLINE.matches(element));
        }
        date = date
            .or_else(|| {
                nodes
                    .iter()
                    .filter_map(|node| ElementRef::wrap(*node))
                    .find_map(declared_entry_date)
            })
            .or_else(|| {
                nodes.iter().find_map(|node| {
                    let text = node.value().as_text()?;
                    let element = node.parent().and_then(ElementRef::wrap)?;
                    plain_entry_date(element, text)
                })
            })
            .or(term_date);
        if date.is_some() || is_row {
            break;
        }
    }
    (headline, date, repeated)
}

fn definition_date(description: ElementRef<'_>) -> Option<String> {
    // A definition-list term can date more than one following description.
    let term = description
        .prev_siblings()
        .take(64)
        .filter_map(ElementRef::wrap)
        .find(|sibling| sibling.value().name() != "dd")
        .filter(|sibling| sibling.value().name() == "dt" && !hidden_or_chrome(*sibling))?;
    term.descendent_elements()
        .take(32)
        .find_map(declared_entry_date)
        .or_else(|| {
            term.descendants().take(32).find_map(|node| {
                let text = node.value().as_text()?;
                let element = node.parent().and_then(ElementRef::wrap)?;
                plain_entry_date(element, text)
            })
        })
}

fn plain_entry_date(element: ElementRef<'_>, text: &str) -> Option<String> {
    (element.value().name() != "time" && element.attr("itemprop") != Some("dateModified"))
        .then(|| entry_date(text))
        .flatten()
}

fn repeated_link_block(element: ElementRef<'_>) -> bool {
    let tag = element.value().name();
    if !matches!(tag, "article" | "div" | "a") {
        return false;
    }
    let previous = element.prev_siblings().take(8).find_map(ElementRef::wrap);
    let next = element.next_siblings().take(8).find_map(ElementRef::wrap);
    previous.into_iter().chain(next).any(|sibling| {
        sibling.value().name() == tag
            && !hidden_or_chrome(sibling)
            && sibling
                .descendent_elements()
                .take(32)
                .any(|el| el.value().name() == "a" && el.attr("href").is_some())
    })
}

fn declared_entry_date(element: ElementRef<'_>) -> Option<String> {
    let published = element.attr("itemprop") == Some("datePublished");
    if published || (element.value().name() == "time" && element.attr("itemprop").is_none()) {
        element
            .attr("datetime")
            .or_else(|| element.attr("content"))
            .and_then(entry_date)
            .or_else(|| entry_date(&element.text().collect::<String>()))
    } else {
        None
    }
}

fn entry_date(text: &str) -> Option<String> {
    let text = text.trim();
    if text.len() > 128 {
        return None;
    }
    normalized_publication_time(text)
        .or_else(|| {
            DateTime::parse_from_rfc2822(text)
                .ok()
                .map(|date| date.to_rfc3339())
        })
        .or_else(|| {
            ["%b %e, %Y", "%B %e, %Y", "%e %b %Y", "%e %B %Y"]
                .into_iter()
                .find_map(|format| NaiveDate::parse_from_str(text, format).ok())
                .map(|date| date.to_string())
        })
}

#[derive(Default)]
pub(in crate::web) struct EmbeddedJsonLd {
    pub(in crate::web) listing: Listing,
    pub(in crate::web) article: Option<ArticleMetadata>,
}

pub(in crate::web) struct ArticleMetadata {
    pub(in crate::web) title: Option<String>,
    pub(in crate::web) published_at: Option<String>,
}

pub(in crate::web) fn embedded_json_ld(document: &Html, page_url: &Url) -> EmbeddedJsonLd {
    let base = html_base(document, page_url);
    let titles = [&PAGE_TITLE, &ARTICLE_HEADING].map(|selector| {
        document
            .select(selector)
            .next()
            .map(|node| node.text().collect::<String>())
    });
    let mut remaining = MAX_JSON_LD_BYTES;
    let mut embedded = EmbeddedJsonLd::default();
    for script in document.select(&JSON_LD).take(32) {
        let Some(text) = script.text().next() else {
            continue;
        };
        let Some(budget) = remaining.checked_sub(text.len()) else {
            break;
        };
        remaining = budget;
        if let Ok(value) = serde_json::from_str(text) {
            collect_json_ld(&value, &base, page_url, &mut embedded.listing);
            if embedded.article.is_none() {
                embedded.article = primary_json_ld_article(&value, &base, page_url, &titles);
            }
        }
    }
    embedded
}

fn primary_json_ld_article(
    value: &Value,
    base: &Url,
    page_url: &Url,
    titles: &[Option<String>],
) -> Option<ArticleMetadata> {
    if let Some(items) = value.as_array() {
        return items
            .iter()
            .find_map(|item| primary_json_ld_article(item, base, page_url, titles));
    }
    if ["Article", "NewsArticle", "BlogPosting", "Report"]
        .into_iter()
        .any(|kind| schema_type(value, kind))
    {
        let [url, page, id] =
            json_article_urls(value).map(|url| url.map(str::trim).filter(|url| !url.is_empty()));
        let identities = [url, page.or(id.filter(|_| url.is_none()))];
        let title = json_string(value, &["headline", "name"]).and_then(usable_title);
        let is_primary = if identities.iter().all(Option::is_none) {
            title.is_some_and(|headline| {
                titles
                    .iter()
                    .flatten()
                    .any(|title| headline.split_whitespace().eq(title.split_whitespace()))
            })
        } else {
            identities.into_iter().flatten().any(|identity| {
                identity.len() <= MAX_URL_BYTES
                    && base.join(identity).is_ok_and(|mut url| {
                        url.set_fragment(None);
                        is_self_link(url.as_str(), page_url)
                    })
            })
        };
        if is_primary {
            return Some(ArticleMetadata {
                title: title.map(readable_label),
                published_at: json_string(value, &["datePublished"])
                    .and_then(normalized_publication_time),
            });
        }
    }
    // ItemList children are entries, even when they contain full articles.
    ["mainEntity", "@graph"]
        .into_iter()
        .filter_map(|key| value.get(key))
        .find_map(|child| primary_json_ld_article(child, base, page_url, titles))
}

pub(in crate::web) fn standalone_json_ld(text: &str, page_url: &Url) -> Listing {
    let mut listing = Listing::default();
    if text.len() <= MAX_JSON_LD_BYTES {
        if let Ok(value) = serde_json::from_str(text) {
            if !has_article_body(&value) {
                collect_json_ld(&value, page_url, page_url, &mut listing);
            }
        }
    }
    listing
}

fn has_article_body(value: &Value) -> bool {
    if let Some(values) = value.as_array() {
        return values.iter().any(has_article_body);
    }
    (value
        .get("articleBody")
        .and_then(Value::as_str)
        .is_some_and(|body| !body.trim().is_empty()))
        || ["@graph", "mainEntity"]
            .into_iter()
            .filter_map(|key| value.get(key))
            .any(has_article_body)
}

fn collect_json_ld(value: &Value, base: &Url, page_url: &Url, listing: &mut Listing) {
    if let Some(values) = value.as_array() {
        for value in values {
            collect_json_ld(value, base, page_url, listing);
        }
        return;
    }
    for key in ["@graph", "mainEntity"] {
        if let Some(child) = value.get(key) {
            collect_json_ld(child, base, page_url, listing);
        }
    }
    if schema_type(value, "ItemList") {
        if let Some(items) = value.get("itemListElement") {
            for item in items
                .as_array()
                .map_or_else(|| std::slice::from_ref(items), Vec::as_slice)
            {
                add_json_entry(
                    item.get("item").unwrap_or(item),
                    item,
                    base,
                    page_url,
                    listing,
                );
            }
        }
    } else if schema_type(value, "NewsArticle") || schema_type(value, "BlogPosting") {
        add_json_entry(value, value, base, page_url, listing);
    }
}

fn schema_type(value: &Value, name: &str) -> bool {
    let matches = |kind: &Value| {
        kind.as_str()
            .is_some_and(|kind| kind.rsplit(['/', '#', ':']).next() == Some(name))
    };
    value.get("@type").is_some_and(|kind| {
        matches(kind)
            || kind
                .as_array()
                .is_some_and(|kinds| kinds.iter().any(matches))
    })
}

fn add_json_entry(
    value: &Value,
    wrapper: &Value,
    base: &Url,
    page_url: &Url,
    listing: &mut Listing,
) {
    let title_keys = ["headline", "name"];
    let Some(title) = json_string(value, &title_keys).or_else(|| json_string(wrapper, &title_keys))
    else {
        return;
    };
    let url = std::iter::once(value.as_str())
        .chain(json_article_urls(value))
        .chain(std::iter::once(json_string(wrapper, &["url", "@id"])))
        .flatten()
        .find_map(|href| listing_url(base, href));
    if let Some(url) = url.filter(|url| !is_self_link(url, page_url)) {
        let date = json_string(value, &["datePublished"])
            .or_else(|| json_string(wrapper, &["datePublished"]))
            .and_then(entry_date);
        listing.insert(title, url, date);
    }
}

fn json_article_urls(value: &Value) -> [Option<&str>; 3] {
    let page = value.get("mainEntityOfPage");
    [
        json_string(value, &["url"]),
        page.and_then(|page| page.as_str().or_else(|| json_string(page, &["@id", "url"]))),
        json_string(value, &["@id"]),
    ]
}

fn is_self_link(url: &str, page_url: &Url) -> bool {
    url == page_url.as_str().split('#').next().unwrap_or_default()
}

fn json_string<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|key| value.get(key).and_then(Value::as_str))
}
