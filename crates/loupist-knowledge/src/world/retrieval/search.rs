use super::{graph::WorldCsr, Result};
use caseless::Caseless;
use rusqlite::{params, Connection};
use std::collections::{BTreeMap, HashMap};
use unicode_normalization::{char::is_combining_mark, UnicodeNormalization};
use zhhz::{Config, Converter};

fn script(c: char) -> u8 {
    match c as u32 {
        0x3400..=0x9fff | 0xf900..=0xfaff | 0x20000..=0x323af => 1,
        0x3040..=0x309f => 2,
        0x30a0..=0x30ff => 3,
        0xac00..=0xd7af | 0x1100..=0x11ff => 4,
        _ => 0,
    }
}

pub(super) fn key(s: &str) -> String {
    s.trim().nfkc().default_case_fold().collect()
}

fn tokens(s: &str, document: bool) -> String {
    thread_local! { static SIMPLIFY: Converter = Converter::new(Config::T2s); }
    let mut text = key(s);
    if text.chars().any(|c| script(c) == 1) {
        text = SIMPLIFY.with(|c| c.convert(&text));
    }
    let mut out = String::new();
    let mut previous = None;
    let mut run = 0;
    for c in text.chars().chain([' ']) {
        let kind = script(c);
        if let Some(p) = previous {
            if kind != script(p) {
                if run == 1 && !document {
                    out.push(p);
                    out.push(' ');
                }
                previous = None;
                run = 0;
            }
        }
        if kind == 0 {
            if c.is_alphanumeric() {
                out.extend(std::iter::once(c).nfd().filter(|c| !is_combining_mark(*c)));
            } else if !is_combining_mark(c) {
                out.push(' ');
            }
            continue;
        }
        if let Some(p) = previous {
            out.extend([p, c, ' ']);
        } else {
            out.push(' ');
        }
        if document {
            out.extend([c, ' ']);
        }
        previous = Some(c);
        run += 1;
    }
    out
}

pub(super) struct Index {
    db: Connection,
    rows: BTreeMap<i64, String>,
}

pub(super) struct Match {
    pub seq: i64,
    pub score: f64,
    pub bm25: [Option<f64>; 2],
}

fn url_host(url: &str) -> Option<&str> {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))?;
    let authority = rest.split(['/', '?', '#']).next()?;
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let host = host_port.split(':').next()?;
    Some(host.strip_prefix("www.").unwrap_or(host))
}

impl Index {
    pub fn new() -> Result<Self> {
        let db = Connection::open_in_memory()?;
        db.execute_batch("PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF;
            CREATE VIRTUAL TABLE temp.recall USING fts5(identifiers, themes, tokenize='unicode61 remove_diacritics 2')")?;
        Ok(Self {
            db,
            rows: BTreeMap::new(),
        })
    }

    pub fn update(&mut self, graph: &WorldCsr) -> Result<()> {
        let mut current = BTreeMap::new();
        for (&seq, &index) in graph.by_seq_iter() {
            let a = &graph.assertions[index];
            let f = &a.fact;
            let from_aliases = &graph.entities[a.from].aliases;
            let to_aliases =
                a.to.map_or(&[][..], |n| graph.entities[n].aliases.as_slice());
            let stamp = format!(
                "{}|{}|{}",
                f.checksum,
                from_aliases.join("\0"),
                to_aliases.join("\0")
            );
            current.insert(seq, (index, stamp));
        }
        let tx = self.db.transaction()?;
        {
            let mut delete = tx.prepare("DELETE FROM temp.recall WHERE rowid=?")?;
            let mut insert =
                tx.prepare("INSERT INTO temp.recall(rowid,identifiers,themes) VALUES(?,?,?)")?;
            for &id in self.rows.keys() {
                if current.get(&id).is_none_or(|(_, s)| *s != self.rows[&id]) {
                    delete.execute([id])?;
                }
            }
            for (&id, (index, stamp)) in &current {
                if self.rows.get(&id) == Some(stamp) {
                    continue;
                }
                let a = &graph.assertions[*index];
                let f = &a.fact;
                let from_aliases = graph.entities[a.from].aliases.join(" ");
                let mut names = format!(
                    "{} {} {} {}",
                    f.from,
                    from_aliases,
                    f.aliases.join(" "),
                    f.citation.revision_id
                );
                if f.observation.is_none() {
                    names.push(' ');
                    names.push_str(&f.to);
                    if let Some(to) = a.to {
                        names.push(' ');
                        names.push_str(&graph.entities[to].aliases.join(" "));
                    }
                }
                let relation_words = f.relation.replace('_', " ");
                let mut themes = format!(
                    "{} {} {} {}",
                    f.relation, relation_words, f.title, f.excerpt
                );
                if let Some(url) = &f.url {
                    if let Some(host) = url_host(url) {
                        themes.push(' ');
                        themes.push_str(host);
                    }
                }
                if let Some(obs) = &f.observation {
                    themes.push(' ');
                    themes.push_str(&f.to);
                    themes.push(' ');
                    themes.push_str(&obs.measurement.basis);
                    themes.push(' ');
                    themes.push_str(&obs.measurement.measurement_scope);
                    if let Some(category) = f
                        .citation
                        .cell
                        .as_ref()
                        .and_then(|cell| cell["instrument"].as_str())
                    {
                        themes.push(' ');
                        themes.push_str(category);
                    }
                    if let Some(labels) = crate::ingest::metrics::labels(&obs.measurement.metric) {
                        themes.push(' ');
                        themes.push_str(&labels.join(" "));
                    }
                }
                insert.execute(params![id, tokens(&names, true), tokens(&themes, true)])?;
            }
        }
        tx.commit()?;
        self.rows = current
            .into_iter()
            .map(|(seq, (_, stamp))| (seq, stamp))
            .collect();
        Ok(())
    }

    pub fn search(&self, text: &str, limit: usize) -> Result<Vec<Match>> {
        let or_terms: Vec<String> = tokens(text, false)
            .split_whitespace()
            .take(64)
            .map(|term| format!("\"{term}\""))
            .collect();
        if or_terms.is_empty() {
            return Ok(vec![]);
        }
        let query = or_terms.join(" OR ");
        let mut hits = HashMap::new();
        let mut stmt = self.db.prepare(
            "SELECT rowid,rank FROM temp.recall WHERE recall MATCH ? ORDER BY rank,rowid LIMIT ?",
        )?;
        let weights = [1.25_f64, 1.0_f64];
        for (channel, name) in ["identifiers", "themes"].iter().enumerate() {
            let mut rows = stmt.query(params![format!("{name} : ({query})"), limit as i64])?;
            let mut rank = 0;
            while let Some(row) = rows.next()? {
                let seq = row.get(0)?;
                let hit = hits.entry(seq).or_insert(Match {
                    seq,
                    score: 0.,
                    bm25: [None; 2],
                });
                rank += 1;
                hit.bm25[channel] = Some(row.get(1)?);
                hit.score += weights[channel] / (60 + rank) as f64;
            }
        }
        let word_clauses: Vec<String> = text
            .split_whitespace()
            .filter_map(|word| {
                let parts: Vec<String> = tokens(word, false)
                    .split_whitespace()
                    .take(16)
                    .map(|term| format!("\"{term}\""))
                    .collect();
                if parts.is_empty() {
                    None
                } else if parts.len() == 1 {
                    Some(parts[0].clone())
                } else {
                    Some(format!("({})", parts.join(" AND ")))
                }
            })
            .take(8)
            .collect();
        if word_clauses.len() >= 2 {
            let and_query = word_clauses.join(" AND ");
            let mut rows = stmt.query(params![and_query, limit as i64])?;
            let mut rank = 0;
            while let Some(row) = rows.next()? {
                let seq = row.get(0)?;
                let hit = hits.entry(seq).or_insert(Match {
                    seq,
                    score: 0.,
                    bm25: [None; 2],
                });
                rank += 1;
                hit.score += 2.0 / (60 + rank) as f64;
            }
        }
        let mut hits: Vec<_> = hits.into_values().collect();
        hits.sort_unstable_by(|a, b| b.score.total_cmp(&a.score).then(a.seq.cmp(&b.seq)));
        hits.truncate(limit);
        Ok(hits)
    }
}
