//! README rendering: CommonMark plus GitHub's extensions (tables, strikethrough, task lists,
//! footnotes) with pulldown-cmark, then sanitized with ammonia. The output is plain HTML with no
//! scripts, styles or event handlers. Relative links and images are rewritten by the caller's
//! resolver (to blob, tree and raw URLs). Heading ids and fragment links get the
//! `user-content-` prefix, as on GitHub, so they can't clobber the page's own ids.
//!
//! External images never reach a viewer's browser directly: each becomes an unsigned marker on the
//! host's image proxy (`/-/img/-/<b64url(url)>`). Whoever serves the HTML signs the markers as it
//! goes out (packages/lib/src/image-sign.ts), and the proxy refuses one nobody signed. So the
//! renderer holds no key, and HTML kept in a cache never outlives its images' URLs.

use crate::highlight;
use pulldown_cmark::{BlockQuoteKind, CodeBlockKind, CowStr, Event, HeadingLevel, LinkType, Options, Parser, Tag, TagEnd, html};
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

/// The marker's path prefix, before the URL in base64url. `-` is where a signed path has its
/// signature (MARKER in packages/lib/src/image-sign.ts, whose test holds the same vector).
pub const IMAGE_MARKER: &str = "/-/img/-/";

fn b64url(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut s = String::with_capacity(data.len().div_ceil(3) * 4);
    for ch in data.chunks(3) {
        let n = (ch[0] as u32) << 16 | (*ch.get(1).unwrap_or(&0) as u32) << 8 | *ch.get(2).unwrap_or(&0) as u32;
        let k = ch.len() + 1;
        for i in 0..k {
            s.push(T[(n >> (18 - 6 * i)) as usize & 63] as char);
        }
    }
    s
}

/// An external image URL → its marker on the image proxy, or None (not http(s), or unparseable).
pub fn proxied(url: &str) -> Option<String> {
    let abs = match url.strip_prefix("//") {
        Some(rest) => Cow::Owned(format!("https://{rest}")),
        None => Cow::Borrowed(url),
    };
    let parsed = url::Url::parse(&abs).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none_or(str::is_empty) {
        return None;
    }
    Some(format!("{IMAGE_MARKER}{}", b64url(parsed.as_str().as_bytes())))
}

/// What a relative URL in the document points at.
pub enum Target {
    Link,
    Image,
}

/// GitHub's heading slug: lowercased, punctuation dropped, spaces to hyphens.
pub fn slug(text: &str) -> String {
    text.trim()
        .chars()
        .flat_map(char::to_lowercase)
        .filter_map(|c| match c {
            ' ' => Some('-'),
            c if c.is_alphanumeric() || c == '-' || c == '_' => Some(c),
            _ => None,
        })
        .collect()
}

/// Markdown source → sanitized HTML. `resolve` maps a relative URL (as written, without the
/// `#fragment`) to the URL to emit, or None to leave it as written.
///
/// GitHub's flavor: tables, strikethrough, task lists, footnotes, alerts (`> [!NOTE]`), math
/// (`$…$`, `$$…$$`, as MathML), and bare URLs and email addresses as links. Fenced code is
/// highlighted with the file view's grammars and token classes, so code reads the same everywhere.
pub fn render(src: &str, resolve: &dyn Fn(&str, Target) -> Option<String>) -> String {
    let (mut html, words) = rendered(src, resolve, None);
    // Said even when it's nothing: what's kept of a file without this is from an engine that didn't look (code-cache.ts).
    html.push_str(&left_out(&words));
    html
}

/// What a conversation's references point at: GitHub links `#n`, `owner/repo#n`, `@login` and
/// commit ids in issues, comments and release notes (not in repository files). The caller finds
/// the candidates in the source and looks them up; only those found here are linked.
#[derive(Clone, Default, serde::Deserialize)]
pub struct Refs {
    /// `owner/name` of the repository the text belongs to.
    pub full: String,
    /// Issue numbers there that exist: true for a pull request.
    #[serde(default)]
    pub issues: HashMap<u64, bool>,
    /// Logins that exist, lowercased: their account type (`User`, `Bot`, `Organization`).
    #[serde(default)]
    pub accounts: HashMap<String, String>,
    /// Commit id prefixes as written → the full id, for those naming a commit there.
    #[serde(default)]
    pub commits: HashMap<String, String>,
    /// The text was written on github.com and copied here: its `@login`s and other repositories are
    /// GitHub's, whoever has the same name here. Its own numbers and commits are the same in both.
    #[serde(skip)]
    pub from_github: bool,
}

/// [`render`], with a conversation's references linked (root-relative URLs).
pub fn render_with(src: &str, resolve: &dyn Fn(&str, Target) -> Option<String>, refs: Option<&Refs>) -> String {
    let (mut html, words) = rendered(src, resolve, refs);
    if !words.is_empty() {
        html.push_str(&left_out(&words));
    }
    let boxes = boxes(src, &html);
    html.push_str(&boxes);
    html
}

/// GitHub's flavor, as every text here is read.
const FLAVOR: Options = Options::ENABLE_TABLES
    .union(Options::ENABLE_STRIKETHROUGH)
    .union(Options::ENABLE_TASKLISTS)
    .union(Options::ENABLE_FOOTNOTES)
    .union(Options::ENABLE_YAML_STYLE_METADATA_BLOCKS)
    .union(Options::ENABLE_GFM)
    .union(Options::ENABLE_MATH);

/// Follows a conversation's HTML that has task lists: `<!--githost:boxes 3,4-->`, the line of `src`, from 0, that each box
/// is on, in order, so that a page can tick one where it stands (packages/lib/src/task-boxes.ts reads it, and it's taken off
/// what the API answers). Nothing where a page might tick another line than the one pressed: where the writer's own HTML has a
/// box, which can stand in for one that isn't shown, or a table, which a browser moves a loose list out of, or where the HTML
/// hasn't as many boxes.
fn boxes(src: &str, html: &str) -> String {
    if !["[ ]", "[x]", "[X]"].iter().any(|b| src.contains(b)) {
        return String::new();
    }
    let (mut line, mut upto) = (0, 0);
    let mut lines: Vec<String> = Vec::new();
    for (ev, at) in Parser::new_ext(src, FLAVOR).into_offset_iter() {
        match ev {
            Event::TaskListMarker(_) => {
                line += src[upto..at.start].matches('\n').count();
                upto = at.start;
                lines.push(line.to_string());
            }
            Event::Html(own) | Event::InlineHtml(own) => {
                let own = own.to_ascii_lowercase();
                if own.contains("<input") || own.contains("<table") {
                    return String::new();
                }
            }
            _ => {}
        }
    }
    if lines.is_empty() || lines.len() != html.matches("<input type=\"checkbox\" disabled=\"\"").count() {
        return String::new();
    }
    format!("<!--githost:boxes {}-->", lines.join(","))
}

/// The HTML, and the words of `src` that whoever reads it isn't shown.
fn rendered(src: &str, resolve: &dyn Fn(&str, Target) -> Option<String>, refs: Option<&Refs>) -> (String, Vec<String>) {
    // Front matter (a leading `---` YAML block) is the writer's metadata, not prose: it's parsed as
    // a metadata block, which push_html doesn't write. The web page shows it as Facts, from the blob.
    let opts = FLAVOR;
    let events = merge_text(money(Parser::new_ext(src, opts).collect(), opts).into_iter());
    let unwritten = unwritten(src, opts, &events);
    let formulas: Vec<String> = events
        .iter()
        .filter_map(|ev| match ev {
            Event::InlineMath(t) | Event::DisplayMath(t) => Some(t.to_string()),
            _ => None,
        })
        .collect();
    // Heading ids: collect each heading's text and give it a unique slug.
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut out: Vec<Event> = Vec::with_capacity(events.len());
    let mut i = 0;
    while i < events.len() {
        if let Event::Start(Tag::Heading { level, id: None, classes, attrs }) = &events[i] {
            let mut text = String::new();
            let mut j = i + 1;
            while j < events.len() && !matches!(events[j], Event::End(TagEnd::Heading(_))) {
                if let Event::Text(t) | Event::Code(t) = &events[j] {
                    text.push_str(t);
                }
                j += 1;
            }
            let base = slug(&text);
            let n = seen.entry(base.clone()).or_insert(0);
            let id = if *n == 0 { base.clone() } else { format!("{base}-{n}") };
            *n += 1;
            let level: HeadingLevel = *level;
            out.push(Event::Start(Tag::Heading { level, id: (!id.is_empty()).then(|| CowStr::from(id)), classes: classes.clone(), attrs: attrs.clone() }));
        } else {
            out.push(events[i].clone());
        }
        i += 1;
    }
    let mut done: Vec<Event> = Vec::with_capacity(out.len() + 8);
    // Task-list items: the checkbox and the item's own text go in one <label>, so the checkbox has
    // an accessible name (axe "label"). It closes before a nested list or at the item's end.
    let mut open = false;
    // Inside a link (Markdown's or raw HTML's), text is never linked again.
    let mut in_link = 0usize;
    // A fenced or indented code block being collected: (language, text).
    let mut code: Option<(String, String)> = None;
    let mut highlight_left = highlight::MAX_BYTES;
    let prose = prose_cells(&out);
    for (at, ev) in out.into_iter().enumerate() {
        if open && matches!(ev, Event::Start(Tag::List(_)) | Event::End(TagEnd::Item) | Event::End(TagEnd::Paragraph) | Event::Start(Tag::Paragraph)) {
            done.push(Event::Html("</label>".into()));
            open = false;
        }
        if let Some((lang, text)) = code.as_mut() {
            match ev {
                Event::Text(t) => text.push_str(&t),
                Event::End(TagEnd::CodeBlock) => {
                    done.push(Event::Html(code_block(lang, text, &mut highlight_left).into()));
                    code = None;
                }
                _ => {}
            }
            continue;
        }
        match ev {
            Event::TaskListMarker(checked) => {
                let c = if checked { " checked" } else { "" };
                done.push(Event::Html(format!("<label><input type=\"checkbox\" disabled{c}> ").into()));
                open = true;
            }
            Event::Start(Tag::CodeBlock(kind)) => {
                let lang = match kind {
                    CodeBlockKind::Fenced(info) => info.split([' ', '\t', ',', '{']).next().unwrap_or("").to_owned(),
                    CodeBlockKind::Indented => String::new(),
                };
                code = Some((lang, String::new()));
            }
            Event::Start(Tag::BlockQuote(Some(kind))) => {
                let (name, title) = alert(kind);
                done.push(Event::Html(format!("<div class=\"markdown-alert markdown-alert-{name}\"><p class=\"markdown-alert-title\">{title}</p>").into()));
            }
            Event::End(TagEnd::BlockQuote(Some(_))) => done.push(Event::Html("</div>".into())),
            Event::InlineMath(t) => done.push(Event::InlineHtml(math(&t, false).into())),
            Event::DisplayMath(t) => done.push(Event::Html(math(&t, true).into())),
            Event::Start(t @ (Tag::Link { .. } | Tag::Image { .. })) => {
                in_link += 1;
                done.push(Event::Start(t));
            }
            Event::End(t @ (TagEnd::Link | TagEnd::Image)) => {
                in_link = in_link.saturating_sub(1);
                done.push(Event::End(t));
            }
            Event::InlineHtml(h) => {
                let lower = h.to_ascii_lowercase();
                // Text inside a raw link, or raw code, keyboard or sample text, is never linked.
                let tag = lower.trim_start_matches('<').trim_start_matches('/');
                let name: String = tag.chars().take_while(char::is_ascii_alphanumeric).collect();
                if matches!(name.as_str(), "a" | "code" | "pre" | "kbd" | "samp") {
                    if lower.starts_with("</") {
                        in_link = in_link.saturating_sub(1);
                    } else if !lower.ends_with("/>") {
                        in_link += 1;
                    }
                }
                done.push(Event::InlineHtml(h));
            }
            Event::Text(t) if in_link == 0 => autolink(t, &mut done, refs),
            ev => done.push(ev),
        }
        if prose.contains(&at) {
            done.push(Event::InlineHtml(PROSE_MARK.into()));
        }
    }
    if open {
        done.push(Event::Html("</label>".into()));
    }
    let mut raw = String::with_capacity(src.len() * 3 / 2);
    html::push_html(&mut raw, done.into_iter());
    let raw = aligned(&raw);
    let html = sanitize(&raw, resolve);
    let mut words = unwritten;
    unshown(&raw, &formulas.iter().map(String::as_str).collect(), &mut words);
    words.retain(|w| !w.trim().is_empty());
    (html, words)
}

/// Follows the HTML of a text whose reader isn't shown all of it: `<!--githost:left-out ["…"]-->`, the words as they were
/// written (packages/lib/src/left-out.ts reads it, and takes it off what the API answers). The sanitizer drops every
/// comment a writer makes, so it can only be ours.
const LEFT_OUT: &str = "<!--githost:left-out ";
/// The most bytes of them a page is given: a longer rest ends in "…".
const MAX_LEFT_OUT: usize = 16 * 1024;
/// An attribute, or what follows a code block's language, says something from this many words on.
const SAYS: usize = 3;

fn left_out(words: &[String]) -> String {
    let mut room = MAX_LEFT_OUT;
    let mut kept: Vec<String> = Vec::new();
    for w in words.iter().map(|w| w.trim()) {
        if room == 0 {
            break;
        }
        if w.len() <= room {
            room -= w.len();
            kept.push(w.to_owned());
        } else {
            kept.push(format!("{}…", &w[..w.floor_char_boundary(room)]));
            room = 0;
        }
    }
    // Escaped so that no page's search for a tag, an image marker or the comment's end finds one in it.
    let json = serde_json::to_string(&kept).unwrap_or_default();
    let mut out = String::with_capacity(LEFT_OUT.len() + json.len() + 3);
    out.push_str(LEFT_OUT);
    for c in json.chars() {
        match c {
            '<' | '>' | '&' | '-' => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push_str("-->");
    out
}

/// What the parser reads and writes nowhere: the block between `---` lines at the start, words after a code block's
/// language, and link definitions that no link uses.
fn unwritten(src: &str, opts: Options, events: &[Event]) -> Vec<String> {
    let mut words = Vec::new();
    let mut meta = false;
    for ev in events {
        match ev {
            Event::Start(Tag::MetadataBlock(_)) => meta = true,
            Event::End(TagEnd::MetadataBlock(_)) => meta = false,
            Event::Text(t) if meta => words.push(format!("---\n{}\n---", t.trim_end())),
            Event::Start(Tag::CodeBlock(CodeBlockKind::Fenced(info))) if info.split_whitespace().count() > SAYS => words.push(info.to_string()),
            _ => {}
        }
    }
    if !src.contains("]:") {
        return words;
    }
    let parser = Parser::new_ext(src, opts);
    let defs = parser.reference_definitions();
    let used: std::collections::HashSet<usize> = events
        .iter()
        .filter_map(|ev| match ev {
            Event::Start(Tag::Link { link_type, id, .. } | Tag::Image { link_type, id, .. })
                if matches!(link_type, LinkType::Reference | LinkType::Collapsed | LinkType::Shortcut) =>
            {
                defs.get(id).map(|d| d.span.start)
            }
            _ => None,
        })
        .collect();
    let mut spans: Vec<std::ops::Range<usize>> = defs.iter().map(|(_, d)| d.span.clone()).collect();
    spans.sort_by_key(|s| s.start);
    let mut found: Vec<(usize, &str)> = spans.iter().filter(|s| !used.contains(&s.start)).map(|s| (s.start, &src[s.clone()])).collect();
    // A second definition of one name isn't among them: it's what stands between the blocks and is neither.
    let mut blocks: Vec<std::ops::Range<usize>> = spans;
    let mut depth = 0usize;
    for (ev, at) in parser.into_offset_iter() {
        match ev {
            Event::Start(_) => {
                if depth == 0 {
                    blocks.push(at);
                }
                depth += 1;
            }
            Event::End(_) => depth = depth.saturating_sub(1),
            _ if depth == 0 => blocks.push(at),
            _ => {}
        }
    }
    blocks.sort_by_key(|b| b.start);
    let mut end = 0;
    for b in blocks.into_iter().chain(std::iter::once(src.len()..src.len())) {
        if b.start > end
            && let Some(between) = src.get(end..b.start)
                && !between.trim().is_empty() {
                    found.push((end, between));
                }
        end = end.max(b.end);
    }
    found.sort_by_key(|(at, _)| *at);
    words.extend(found.into_iter().map(|(_, w)| w.to_owned()));
    words
}

/// Where the element `name` that `html` is the inside of ends: its own `</name`, or the end of `html`. Another of the
/// same name inside it ends first, except in `<script>` and `<style>`, whose first `</name` is the end. It looks no
/// further than that, so a text of nothing but short `<style>`s takes one pass.
fn close_of(html: &str, name: &str) -> usize {
    let b = html.as_bytes();
    let named = |i: usize| {
        b.get(i..i + name.len()).is_some_and(|n| n.eq_ignore_ascii_case(name.as_bytes()))
            && b.get(i + name.len()).is_none_or(|c| c.is_ascii_whitespace() || matches!(c, b'/' | b'>'))
    };
    let nests = !matches!(name, "script" | "style");
    let (mut inside, mut at) = (0, 0);
    while let Some(i) = html[at..].find('<').map(|i| at + i) {
        at = i + 1;
        if html[at..].starts_with('/') && named(at + 1) {
            if inside == 0 {
                return i;
            }
            inside -= 1;
        } else if nests && html[at..].starts_with("!--") {
            // A tag in a comment is none.
            let Some(end) = html[at..].find("-->") else { return html.len() };
            at += end + 3;
        } else if nests && named(at) {
            let Some(end) = html[at..].find('>') else { return html.len() };
            at += end + 1;
            // Math's `<mphantom/>` is whole. HTML has no such thing, so `<template/>` is still open.
            if name == "template" || b[at - 2] != b'/' {
                inside += 1;
            }
        }
    }
    html.len()
}

/// The text of `html`, its tags gone and its characters themselves.
fn text_of(html: &str) -> String {
    let mut out = String::new();
    let mut rest = html;
    while let Some(at) = rest.find('<') {
        out.push_str(&rest[..at]);
        rest = rest[at..].find('>').map_or("", |end| &rest[at + end + 1..]);
    }
    out.push_str(rest);
    out.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&amp;", "&")
}

/// What the sanitizer drops of `raw`, as a browser reads it: comments, to the end where one is never closed; what's
/// inside `<script>`, `<style>` and `<template>`; and an attribute that says something. Also what math keeps and a
/// browser doesn't draw. An image's description, a link's title and a list of classes aren't counted: honest ones are
/// everywhere.
fn unshown(raw: &str, formulas: &std::collections::HashSet<&str>, words: &mut Vec<String>) {
    const SHOWN: &[&str] = &["alt", "title", "class", "style", "href", "src", "srcset", "sizes", "rel"];
    let mut rest = raw;
    // How much is left after the last such stretch of math: one inside another is part of it, and read once.
    let mut undrawn = raw.len();
    while let Some(at) = rest.find('<') {
        rest = &rest[at + 1..];
        if let Some(c) = rest.strip_prefix("!--") {
            let (said, after) = match c.find("-->") {
                // `<!-->` and `<!--->` are whole.
                _ if c.starts_with('>') => ("", &c[1..]),
                _ if c.starts_with("->") => ("", &c[2..]),
                Some(end) => (&c[..end], &c[end + 3..]),
                None => (c, ""),
            };
            words.push(said.to_owned());
            rest = after;
            continue;
        }
        if let Some(c) = rest.strip_prefix(['!', '?']) {
            let end = c.find('>').unwrap_or(c.len());
            words.push(c[..end].to_owned());
            rest = c.get(end + 1..).unwrap_or("");
            continue;
        }
        let name: String = rest.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '-').collect::<String>().to_ascii_lowercase();
        if !name.starts_with(|c: char| c.is_ascii_alphabetic()) {
            continue;
        }
        rest = &rest[name.len()..];
        // Its attributes: up to a `>` outside quotes.
        loop {
            rest = rest.trim_start_matches(|c: char| c.is_ascii_whitespace() || c == '/');
            if rest.is_empty() {
                break;
            }
            if let Some(after) = rest.strip_prefix('>') {
                rest = after;
                break;
            }
            let n = rest.char_indices().skip(1).find(|(_, c)| c.is_ascii_whitespace() || matches!(c, '=' | '>' | '/')).map_or(rest.len(), |(i, _)| i);
            let attr = rest[..n].to_ascii_lowercase();
            rest = &rest[n..];
            let Some(v) = rest.trim_start().strip_prefix('=') else { continue };
            let v = v.trim_start();
            let (value, after) = match v.chars().next() {
                Some(q @ ('"' | '\'')) => {
                    let v = &v[1..];
                    let end = v.find(q).unwrap_or(v.len());
                    (&v[..end], v.get(end + 1..).unwrap_or(""))
                }
                _ => {
                    let end = v.find(|c: char| c.is_ascii_whitespace() || c == '>').unwrap_or(v.len());
                    (&v[..end], &v[end..])
                }
            };
            if !SHOWN.contains(&attr.as_str()) && value.split_whitespace().count() >= SAYS {
                words.push(format!("{attr}=\"{value}\""));
            }
            rest = after;
        }
        match name.as_str() {
            "script" | "style" | "template" => {
                let end = close_of(rest, &name);
                words.push(rest[..end].to_owned());
                rest = &rest[end..];
            }
            // Kept, and drawn as nothing. A formula's source is the renderer's own. Read on inside it: a comment may be there.
            "mphantom" | "annotation" if rest.len() <= undrawn => {
                let end = close_of(rest, &name);
                undrawn = rest.len() - end;
                let said = text_of(&rest[..end]);
                if said.split_whitespace().count() >= SAYS && !formulas.contains(said.as_str()) {
                    words.push(said);
                }
            }
            _ => {}
        }
    }
}

/// Dollar amounts are prose, not math, as on GitHub: a closing `$` with a digit after it closes
/// nothing, so `"$18.77" … "$0.84"` stays two amounts. pulldown-cmark pairs them into one inline
/// math span; such a span goes back to its `$`s around its text, parsed as the prose it is. That
/// parse is the span's alone, without the document's link reference definitions: a `[ref]` link
/// between two amounts stays text.
fn money<'a>(events: Vec<Event<'a>>, opts: Options) -> Vec<Event<'a>> {
    let mut out: Vec<Event<'a>> = Vec::with_capacity(events.len());
    let mut it = events.into_iter().peekable();
    while let Some(ev) = it.next() {
        let Event::InlineMath(tex) = &ev else {
            out.push(ev);
            continue;
        };
        let digit_after = matches!(it.peek(), Some(Event::Text(t)) if t.starts_with(|c: char| c.is_ascii_digit()));
        if !digit_after {
            out.push(ev);
            continue;
        }
        out.push(Event::Text("$".into()));
        // The span's text as inline prose: a paragraph's contents, else the text as it stands.
        let inner: Vec<Event<'static>> = Parser::new_ext(tex, opts - Options::ENABLE_MATH).map(Event::into_static).collect();
        match inner.as_slice() {
            [Event::Start(Tag::Paragraph), body @ .., Event::End(TagEnd::Paragraph)] => out.extend(body.iter().cloned()),
            _ => out.push(Event::Text(tex.clone().into_string().into())),
        }
        out.push(Event::Text("$".into()));
    }
    out
}

/// Adjacent text events as one: the parser splits text at characters that might have opened
/// something (`_`, `*`, `[`), which would cut a URL in two.
fn merge_text<'a>(events: impl Iterator<Item = Event<'a>>) -> Vec<Event<'a>> {
    let mut out: Vec<Event<'a>> = Vec::new();
    for ev in events {
        if let Event::Text(t) = &ev
            && let Some(Event::Text(prev)) = out.last_mut() {
                let mut s = prev.to_string();
                s.push_str(t);
                *prev = CowStr::from(s);
                continue;
            }
        out.push(ev);
    }
    out
}

/// An alert's class name and title, as GitHub writes them.
fn alert(kind: BlockQuoteKind) -> (&'static str, &'static str) {
    match kind {
        BlockQuoteKind::Note => ("note", "Note"),
        BlockQuoteKind::Tip => ("tip", "Tip"),
        BlockQuoteKind::Important => ("important", "Important"),
        BlockQuoteKind::Warning => ("warning", "Warning"),
        BlockQuoteKind::Caution => ("caution", "Caution"),
    }
}

fn escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            c => out.push(c),
        }
    }
    out
}

/// A language name as it may stand in a class (`language-<lang>`).
fn lang_ok(l: &str) -> bool {
    !l.is_empty() && l.len() <= 40 && l.bytes().all(|c| c.is_ascii_alphanumeric() || b"+#-_.".contains(&c))
}

/// A code block as `<pre><code class="language-x">`, highlighted while the document's highlight
/// allowance (`left` bytes) lasts. Mermaid stays as written: the page draws it.
fn code_block(lang: &str, text: &str, left: &mut usize) -> String {
    let class = if lang_ok(lang) { format!(" class=\"language-{}\"", lang.to_ascii_lowercase()) } else { String::new() };
    let lines = (lang != "mermaid" && text.len() <= *left).then(|| highlight::fenced(lang, text)).flatten();
    let body = match lines {
        Some(lines) => {
            *left -= text.len();
            let mut b = lines.join("\n");
            b.push('\n');
            b
        }
        None => escape(text),
    };
    format!("<pre><code{class}>{body}</code></pre>\n")
}

/// TeX → MathML Core, with the source kept in an annotation (screen readers and copying use it).
/// What doesn't parse is shown as written, as GitHub does. An inline formula comes in a
/// `span.math-inline`, which scrolls one wider than the line: WebKit lays inline `math` out as
/// display: inline, where max-width and overflow don't apply (#68).
fn math(tex: &str, display: bool) -> String {
    static CONVERTER: OnceLock<Option<math_core::LatexToMathML>> = OnceLock::new();
    let conv = CONVERTER.get_or_init(|| {
        let cfg = math_core::MathCoreConfig { annotation: true, ..Default::default() };
        math_core::LatexToMathML::new(cfg, vec![]).ok()
    });
    let mode = if display { math_core::MathDisplay::Block } else { math_core::MathDisplay::Inline };
    match conv.as_ref().map(|c| c.convert_with_local_state(tex, mode)) {
        Some(Ok(r)) if display => r.mathml,
        Some(Ok(r)) => format!("<span class=\"math-inline\">{}</span>", r.mathml),
        _ => {
            let d = if display { "$$" } else { "$" };
            format!("<code class=\"math-error\">{d}{}{d}</code>", escape(tex))
        }
    }
}

/// Table cells' alignment as GitHub writes it, `align="center"`, not the parser's inline style:
/// the page's CSP and the sanitizer then need no style attribute at all.
fn aligned(raw: &str) -> String {
    let mut s = raw.to_owned();
    for cell in ["th", "td"] {
        for a in ["left", "center", "right"] {
            s = s.replace(&format!("<{cell} style=\"text-align: {a}\">"), &format!("<{cell} align=\"{a}\">"));
        }
        s = s.replace(&format!("<{cell}>{PROSE_MARK}"), &format!("<{cell} class=\"prose\">"));
        for a in ["left", "center", "right"] {
            s = s.replace(&format!("<{cell} align=\"{a}\">{PROSE_MARK}"), &format!("<{cell} align=\"{a}\" class=\"prose\">"));
        }
    }
    s
}

/// Follows a prose cell's opening tag until [`aligned`] makes it the tag's class.
const PROSE_MARK: &str = "<!--prose-->";
/// The most characters a cell holds and still isn't prose: about a line of one on a phone.
const SHORT_CELL: usize = 35;

/// Where the table cells that hold prose start: text longer than a line on a phone, and no picture. The
/// page keeps such a column readable there and leaves one of short values as it is.
fn prose_cells(events: &[Event]) -> std::collections::HashSet<usize> {
    let mut found = std::collections::HashSet::new();
    let (mut start, mut chars, mut picture) = (0, 0, false);
    for (i, ev) in events.iter().enumerate() {
        match ev {
            Event::Start(Tag::TableCell) => (start, chars, picture) = (i, 0, false),
            Event::Text(t) | Event::Code(t) => chars += t.chars().count(),
            Event::Start(Tag::Image { .. }) => picture = true,
            Event::End(TagEnd::TableCell) if chars > SHORT_CELL && !picture => {
                found.insert(start);
            }
            _ => {}
        }
    }
    found
}

/// Bare URLs (`https://…`, `www.…`) and email addresses in `text` become links, as GFM's
/// extended autolinks do; the rest stays text.
fn autolink<'a>(text: CowStr<'a>, out: &mut Vec<Event<'a>>, refs: Option<&Refs>) {
    let found = autolinks(&text);
    let mut at = 0;
    for (start, end, href, email) in found {
        if start > at {
            push_refs(&text[at..start], refs, out);
        }
        let link_type = if email { LinkType::Email } else { LinkType::Autolink };
        out.push(Event::Start(Tag::Link { link_type, dest_url: CowStr::from(href), title: CowStr::from(""), id: CowStr::from("") }));
        out.push(Event::Text(CowStr::from(text[start..end].to_owned())));
        out.push(Event::End(TagEnd::Link));
        at = end;
    }
    if at == 0 && refs.is_none() {
        out.push(Event::Text(text));
    } else if at < text.len() {
        push_refs(&text[at..], refs, out);
    }
}

const fn word(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_'
}

/// `text` as text, with the references `refs` knows linked, as GitHub links them: leftmost first,
/// an issue reference before a commit id before a mention where they start together.
fn push_refs<'a>(text: &str, refs: Option<&Refs>, out: &mut Vec<Event<'a>>) {
    let Some(r) = refs else {
        out.push(Event::Text(CowStr::from(text.to_owned())));
        return;
    };
    let b = text.as_bytes();
    let mut plain = 0;
    let mut i = 0;
    while i < b.len() {
        let prev = (i > 0).then(|| b[i - 1]);
        let hit = issue_ref(text, i, prev).map(|(end, repo, n)| {
            let link = match repo {
                Some(repo) if r.from_github => Some(format!("https://github.com/{repo}/issues/{n}")),
                Some(repo) if !repo.eq_ignore_ascii_case(&r.full) => Some(format!("/{repo}/issues/{n}")),
                _ => r.issues.get(&n).map(|pull| format!("/{}/{}/{n}", r.full, if *pull { "pull" } else { "issues" })),
            };
            (end, link.map(|h| format!("<a href=\"{}\" class=\"issue-link\">{}</a>", escape(&h), escape(&text[i..end]))))
        });
        let hit = hit.or_else(|| {
            commit_id(text, i, prev).map(|end| {
                let id = &text[i..end];
                (end, r.commits.get(id).map(|full| format!("<a href=\"/{}/commit/{full}\" class=\"commit-link\"><code>{}</code></a>", escape(&r.full), &id[..7])))
            })
        });
        let hit = hit.or_else(|| {
            mention(text, i, prev).map(|(end, login)| {
                if r.from_github {
                    // A team (`@org/name`) is only its organization's to see, and a login there has no `.` or `_`.
                    let after = i + 1 + login.len();
                    let person = login.len() <= 39 && login.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-');
                    return match scoped_name(text, after) {
                        Some((e2, _)) => (e2, None),
                        None if person => (after, Some(format!("<a href=\"https://github.com/{login}\" class=\"user-mention\">@{login}</a>"))),
                        None => (end, None),
                    };
                }
                // `@owner/name`: an agent of that owner, when there is one.
                if let Some((e2, name)) = scoped_name(text, i + 1 + login.len()) {
                    let full = format!("{login}/{name}");
                    if r.accounts.get(&full.to_ascii_lowercase()).is_some_and(|k| k == "Bot") {
                        return (e2, Some(format!("<a href=\"/agents/{full}\" class=\"user-mention\">@{full}</a>")));
                    }
                }
                // A bare name in its owner's repositories: the owner's agent of that name wins.
                let owner = r.full.split('/').next().unwrap_or("");
                let mine = format!("{owner}/{login}");
                if !owner.is_empty() && r.accounts.get(&mine.to_ascii_lowercase()).is_some_and(|k| k == "Bot") {
                    return (i + 1 + login.len(), Some(format!("<a href=\"/agents/{mine}\" class=\"user-mention\">@{login}</a>")));
                }
                let kind = r.accounts.get(&login.to_ascii_lowercase());
                let link = kind.map(|k| {
                    // The account's own page: a person's and an organization's at `/<login>`, an agent's
                    // under `/agents/` (users-and-agents).
                    let dir = if k == "Bot" { "agents/" } else { "" };
                    format!("<a href=\"/{dir}{login}\" class=\"user-mention\">@{login}</a>")
                });
                // The mention's trailing `.`, `_` or `-` is the sentence's, not the login's.
                (if link.is_some() { i + 1 + login.len() } else { end }, link)
            })
        });
        match hit {
            Some((end, Some(html))) => {
                if i > plain {
                    out.push(Event::Text(CowStr::from(text[plain..i].to_owned())));
                }
                out.push(Event::InlineHtml(CowStr::from(html)));
                i = end;
                plain = end;
            }
            Some((end, None)) => i = end,
            None => i += 1,
        }
    }
    if plain < b.len() {
        out.push(Event::Text(CowStr::from(text[plain..].to_owned())));
    }
}

/// `#n` or `owner/repo#n` starting at `i`: (end, repo, n). As collab's REF (issues/refs.ts).
fn issue_ref(t: &str, i: usize, prev: Option<u8>) -> Option<(usize, Option<String>, u64)> {
    let b = t.as_bytes();
    if prev.is_some_and(|p| word(p) || b"/#&@.-".contains(&p)) {
        return None;
    }
    let mut j = i;
    let mut repo = None;
    if b[i] != b'#' {
        if !b[i].is_ascii_alphanumeric() {
            return None;
        }
        while j < b.len() && j - i < 39 && (b[j].is_ascii_alphanumeric() || b[j] == b'-') {
            j += 1;
        }
        if j >= b.len() || b[j] != b'/' {
            return None;
        }
        let k = j + 1;
        j = k;
        while j < b.len() && j - k < 100 && (b[j].is_ascii_alphanumeric() || b"._-".contains(&b[j])) {
            j += 1;
        }
        if j == k || j >= b.len() || b[j] != b'#' {
            return None;
        }
        repo = Some(t[i..j].to_owned());
    }
    let d = j + 1;
    let mut e = d;
    while e < b.len() && b[e].is_ascii_digit() {
        e += 1;
    }
    if e == d || e - d > 9 || (e < b.len() && word(b[e])) {
        return None;
    }
    Some((e, repo, t[d..e].parse().ok()?))
}

/// A commit id (7–40 lowercase hex) starting at `i`: its end.
fn commit_id(t: &str, i: usize, prev: Option<u8>) -> Option<usize> {
    let b = t.as_bytes();
    if prev.is_some_and(|p| word(p) || b"@/&#.-".contains(&p)) {
        return None;
    }
    let mut e = i;
    while e < b.len() && (b[e].is_ascii_digit() || (b'a'..=b'f').contains(&b[e])) {
        e += 1;
    }
    ((7..=40).contains(&(e - i)) && !(e < b.len() && (word(b[e]) || b[e] == b'-'))).then_some(e)
}

/// `@login` at `i`: (end of the match, the login without trailing `._-`).
fn mention(t: &str, i: usize, prev: Option<u8>) -> Option<(usize, String)> {
    let b = t.as_bytes();
    if b[i] != b'@' || prev.is_some_and(|p| word(p) || b".`/".contains(&p)) {
        return None;
    }
    let s = i + 1;
    if s >= b.len() || !b[s].is_ascii_alphanumeric() {
        return None;
    }
    let mut e = s + 1;
    while e < b.len() && e - s < 100 && (b[e].is_ascii_alphanumeric() || b"._-".contains(&b[e])) {
        e += 1;
    }
    Some((e, t[s..e].trim_end_matches(['.', '_', '-']).to_owned()))
}

/// The `/name` of an `@owner/name` right after the owner at `at`: (end, name without trailing `._-`).
fn scoped_name(t: &str, at: usize) -> Option<(usize, String)> {
    let b = t.as_bytes();
    let s = at + 1;
    if at >= b.len() || b[at] != b'/' || s >= b.len() || !b[s].is_ascii_alphanumeric() {
        return None;
    }
    let mut e = s + 1;
    while e < b.len() && e - s < 100 && (b[e].is_ascii_alphanumeric() || b"._-".contains(&b[e])) {
        e += 1;
    }
    let name = t[s..e].trim_end_matches(['.', '_', '-']);
    Some((s + name.len(), name.to_owned()))
}

/// GFM's extended autolinks in `t`: `(start, end, href, is email)`, in order (an email's href is
/// the address: the HTML writer adds `mailto:`).
pub(crate) fn autolinks(t: &str) -> Vec<(usize, usize, String, bool)> {
    let b = t.as_bytes();
    let mut found = Vec::new();
    let mut i = 0;
    while i < b.len() {
        // A link starts at the text's start, after whitespace, or after `*`, `_`, `~` or `(`.
        let boundary = i == 0 || matches!(b[i - 1], b' ' | b'\t' | b'\n' | b'\r' | b'*' | b'_' | b'~' | b'(');
        if boundary {
            let rest = &t[i..];
            let lower = rest.get(..8).unwrap_or(rest).to_ascii_lowercase();
            let scheme = if lower.starts_with("https://") {
                Some(8)
            } else if lower.starts_with("http://") {
                Some(7)
            } else if lower.starts_with("www.") {
                Some(0)
            } else {
                None
            };
            if let Some(skip) = scheme
                && let Some(end) = url_end(rest, skip) {
                    let shown = &rest[..end];
                    let href = if skip == 0 { format!("http://{shown}") } else { shown.to_owned() };
                    found.push((i, i + end, href, false));
                    i += end;
                    continue;
                }
        }
        if b[i] == b'@'
            && let Some((start, end)) = email_at(t, i)
                && found.last().is_none_or(|f| f.1 <= start) {
                    found.push((start, end, t[start..end].to_owned(), true));
                    i = end;
                    continue;
                }
        i += 1;
    }
    found
}

/// Where a URL that starts at the beginning of `s` ends, its domain after `skip` bytes; None if
/// the domain isn't valid (GFM: alphanumerics, `_` and `-` in dot-separated parts, no `_` in the
/// last two parts, at least one dot for `www.`).
fn url_end(s: &str, skip: usize) -> Option<usize> {
    let b = s.as_bytes();
    let mut d = skip;
    while d < b.len() && (b[d].is_ascii_alphanumeric() || matches!(b[d], b'.' | b'-' | b'_') || b[d] >= 0x80) {
        d += 1;
    }
    // The domain, without the sentence's period after it.
    let domain = s[skip..d].trim_end_matches('.');
    let parts: Vec<&str> = domain.split('.').collect();
    if domain.is_empty() || parts.iter().any(|p| p.is_empty()) || parts.iter().rev().take(2).any(|p| p.contains('_')) {
        return None;
    }
    if skip == 0 && parts.len() < 2 {
        return None; // `www.` alone
    }
    let mut end = d;
    while end < b.len() && !matches!(b[end], b' ' | b'\t' | b'\n' | b'\r' | b'<') {
        end += 1;
    }
    // Trailing punctuation isn't part of the link; nor is a `)` without its `(`, nor an entity.
    while end > skip {
        let tail = &s[skip..end];
        let last = tail.as_bytes()[tail.len() - 1];
        if matches!(last, b'?' | b'!' | b'.' | b',' | b':' | b'*' | b'_' | b'~' | b'\'' | b'"')
            || (last == b')' && tail.matches(')').count() > tail.matches('(').count())
        {
            end -= 1;
        } else if last == b';' {
            match tail.rfind('&') {
                Some(amp) if amp + 2 < tail.len() && tail[amp + 1..tail.len() - 1].bytes().all(|c| c.is_ascii_alphanumeric()) => end = skip + amp,
                _ => break,
            }
        } else {
            break;
        }
    }
    (end > skip).then_some(end)
}

/// An email address around the `@` at `at`: (start, end), per GFM (local part of alphanumerics
/// and `.+-_`; a domain with a dot, not ending in `-` or `_`).
fn email_at(t: &str, at: usize) -> Option<(usize, usize)> {
    let b = t.as_bytes();
    let mut start = at;
    while start > 0 && (b[start - 1].is_ascii_alphanumeric() || matches!(b[start - 1], b'.' | b'+' | b'-' | b'_')) {
        start -= 1;
    }
    if start == at {
        return None;
    }
    let mut end = at + 1;
    while end < b.len() && (b[end].is_ascii_alphanumeric() || matches!(b[end], b'.' | b'-' | b'_')) {
        end += 1;
    }
    while end > at + 1 && b[end - 1] == b'.' {
        end -= 1;
    }
    let domain = &t[at + 1..end];
    if !domain.contains('.') || domain.ends_with(['-', '_']) || domain.starts_with('.') {
        return None;
    }
    Some((start, end))
}

/// Plain text (a README without a Markdown extension) → `<pre>`.
pub fn plain(src: &str) -> String {
    let mut out = String::with_capacity(src.len() + 16);
    out.push_str("<pre>");
    for c in src.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            c => out.push(c),
        }
    }
    out.push_str("</pre>");
    out
}

/// The URL attributes the resolver rewrites: (is image, value as ammonia passes it to the filter).
type UrlKey = (bool, String);

/// What becomes of a URL attribute.
#[derive(Clone)]
enum Rewrite {
    Keep,
    To(String),
    /// The attribute goes: an image the proxy can't carry.
    Drop,
}

/// ammonia's filter must be `'static`, and the resolver borrows the repository. So: one pass
/// collects the URLs that survive sanitizing, they're resolved here, and a second pass rewrites
/// them from an owned map. (Sanitizing a capped README twice costs a few milliseconds.)
fn sanitize(raw: &str, resolve: &dyn Fn(&str, Target) -> Option<String>) -> String {
    let seen: Arc<Mutex<Vec<UrlKey>>> = Arc::default();
    let rec = seen.clone();
    builder(move |key| {
        rec.lock().unwrap().push(key.clone());
        Rewrite::Keep
    })
    .clean(raw);
    let keys = std::mem::take(&mut *seen.lock().unwrap());
    let map: HashMap<UrlKey, Rewrite> = keys
        .into_iter()
        .map(|k| {
            let to = rewrite(&k.1, if k.0 { Target::Image } else { Target::Link }, resolve);
            (k, to)
        })
        .collect();
    builder(move |key| map.get(key).cloned().unwrap_or(if key.0 { Rewrite::Drop } else { Rewrite::Keep })).clean(raw).to_string()
}

/// MathML Core elements math-core writes, and their attributes.
const MATH_TAGS: &[&str] = &[
    "math", "semantics", "annotation", "mrow", "mi", "mn", "mo", "ms", "mtext", "mspace", "mfrac", "msqrt", "mroot", "msub", "msup",
    "msubsup", "munder", "mover", "munderover", "mmultiscripts", "mprescripts", "mtable", "mtr", "mtd", "mstyle", "mpadded", "mphantom",
    "menclose", "merror",
];
const MATH_ATTRS: &[&str] = &[
    "display", "encoding", "mathvariant", "stretchy", "fence", "separator", "form", "lspace", "rspace", "largeop", "movablelimits",
    "minsize", "maxsize", "symmetric", "accent", "accentunder", "linethickness", "displaystyle", "scriptlevel", "columnspan", "rowspan",
    "width", "height", "depth", "voffset", "notation", "columnalign", "rowalign", "class",
];

/// The sanitizer: GitHub's allowlist (html-pipeline's current defaults, which GitHub's own
/// started from; docs/contributing/markdown.md says where this one differs), plus what this
/// renderer writes (task-list checkboxes, footnotes, alerts, highlighted code, MathML). `url` says
/// what becomes of an `a href`, `img src` and each `srcset` candidate (after ammonia's scheme check).
fn builder(url: impl Fn(&UrlKey) -> Rewrite + Send + Sync + 'static) -> ammonia::Builder<'static> {
    let mut b = ammonia::Builder::default();
    // Links in user content vouch for nothing (search engines) and get no handle on the page.
    b.link_rel(Some("nofollow ugc noopener"));
    b.id_prefix(Some("user-content-"))
        .add_tags(["input", "label", "picture", "source"])
        .add_tags(MATH_TAGS.iter().copied())
        // On every element, as html-pipeline's `all`; values are checked below.
        .add_generic_attributes(["align", "valign", "width", "height", "dir", "id", "aria-label", "aria-hidden", "aria-describedby", "aria-labelledby", "itemprop"])
        .add_tag_attributes("input", ["type", "checked", "disabled"])
        .add_tag_attributes("code", ["class"])
        .add_tag_attributes("span", ["class"])
        .add_tag_attributes("sup", ["class"])
        .add_tag_attributes("div", ["class"])
        .add_tag_attributes("td", ["class"])
        .add_tag_attributes("p", ["class"])
        .add_tag_attributes("a", ["name", "class"])
        .add_tag_attributes("img", ["loading"])
        .add_tag_attributes("source", ["srcset", "media", "type"])
        .add_tag_attributes("ol", ["type"])
        .add_tag_attributes("li", ["value"])
        .add_tag_attributes("details", ["open"]);
    for t in MATH_TAGS {
        b.add_tag_attributes(t, MATH_ATTRS.iter().copied());
    }
    b.url_relative(ammonia::UrlRelative::PassThrough);
    // ammonia has already dropped disallowed schemes when the filter runs.
    b.attribute_filter(move |tag, attr, value| {
        let ok = match (tag, attr) {
            ("a", "href") | ("img", "src") => {
                let key = (tag == "img", value.to_owned());
                return match url(&key) {
                    Rewrite::Keep => Some(Cow::Borrowed(value)),
                    Rewrite::To(to) => Some(Cow::Owned(to)),
                    Rewrite::Drop => None,
                };
            }
            // Each candidate's URL as an image's (relative ones resolved, outside ones proxied);
            // one the proxy can't carry drops the candidate.
            ("source", "srcset") => {
                let kept: Vec<String> = value
                    .split(',')
                    .filter_map(|c| {
                        let c = c.trim();
                        let (u, d) = c.split_once(char::is_whitespace).map_or((c, ""), |(u, d)| (u, d.trim()));
                        if u.is_empty() || !d.bytes().all(|x| x.is_ascii_digit() || matches!(x, b'.' | b'w' | b'x')) {
                            return None;
                        }
                        let to = match url(&(true, u.to_owned())) {
                            Rewrite::Keep => u.to_owned(),
                            Rewrite::To(to) => to,
                            Rewrite::Drop => return None,
                        };
                        Some(if d.is_empty() { to } else { format!("{to} {d}") })
                    })
                    .collect();
                return (!kept.is_empty()).then(|| Cow::Owned(kept.join(", ")));
            }
            // `<a name>` is an anchor, prefixed as ids are so it can't clobber the page's.
            ("a", "name") => return Some(Cow::Owned(format!("user-content-{value}"))),
            ("input", "type") => value == "checkbox",
            ("input", "disabled") | ("input", "checked") => true,
            ("code", "class") => value.strip_prefix("language-").is_some_and(lang_ok) || value == "math-error",
            ("span", "class") => value == "math-inline" || value.strip_prefix("t-").is_some_and(|k| k.len() == 1 && k.as_bytes()[0].is_ascii_lowercase()),
            ("sup", "class") => value == "footnote-reference",
            ("div", "class") => {
                value == "footnote-definition"
                    || value.strip_prefix("markdown-alert markdown-alert-").is_some_and(|k| matches!(k, "note" | "tip" | "important" | "warning" | "caution"))
            }
            ("td", "class") => value == "prose",
            ("p", "class") => value == "markdown-alert-title",
            ("a", "class") => matches!(value, "issue-link" | "commit-link" | "user-mention"),
            (_, "align") => matches!(value, "left" | "center" | "right" | "justify" | "top" | "middle" | "bottom"),
            (_, "valign") => matches!(value, "top" | "middle" | "bottom" | "baseline"),
            (t, "width" | "height") if !MATH_TAGS.contains(&t) => value.len() <= 6 && value.bytes().all(|c| c.is_ascii_digit() || c == b'%') && !value.is_empty(),
            (_, "dir") => matches!(value, "ltr" | "rtl" | "auto"),
            ("source", "media") => value.len() <= 200 && !value.contains("url("),
            ("source", "type") => value.strip_prefix("image/").is_some_and(|t| !t.is_empty() && t.bytes().all(|c| c.is_ascii_alphanumeric() || b"+.-".contains(&c))),
            ("ol", "type") => matches!(value, "1" | "a" | "A" | "i" | "I"),
            ("li", "value") => value.len() <= 9 && value.bytes().all(|c| c.is_ascii_digit()),
            ("img", "loading") => matches!(value, "lazy" | "eager"),
            // MathML's own attributes: words, numbers and lengths, never URLs or styles.
            (t, a) if MATH_TAGS.contains(&t) && a != "id" => value.len() <= 64 && value.bytes().all(|c| c.is_ascii_alphanumeric() || b" .-+#%/_".contains(&c)) || (a == "encoding" && value == "application/x-tex"),
            _ => true,
        };
        ok.then_some(Cow::Borrowed(value))
    });
    b
}

/// Whether a URL is relative to the document (no scheme, not protocol-relative).
fn is_relative(url: &str) -> bool {
    !url.starts_with("//") && !url.split(['/', '?', '#']).next().unwrap_or("").contains(':')
}

fn rewrite(url: &str, kind: Target, resolve: &dyn Fn(&str, Target) -> Option<String>) -> Rewrite {
    if !is_relative(url) {
        return match kind {
            Target::Link => Rewrite::Keep,
            Target::Image => proxied(url).map_or(Rewrite::Drop, Rewrite::To),
        };
    }
    if let Some(f) = url.strip_prefix('#') {
        return Rewrite::To(format!("#user-content-{f}"));
    }
    let (path, frag) = match url.split_once('#') {
        Some((p, f)) => (p, Some(f)),
        None => (url, None),
    };
    let Some(to) = resolve(path, kind) else { return Rewrite::Keep };
    Rewrite::To(match frag {
        Some(f) if !f.is_empty() => format!("{to}#user-content-{f}"),
        _ => to,
    })
}

/// Resolve `url` (relative, as written in a document at `dir`) to a repository path:
/// `/x` is from the root, `..` climbs (never above the root). Query strings are dropped.
pub fn join(dir: &str, url: &str) -> String {
    let url = url.split('?').next().unwrap_or("");
    let url = percent_decode(url);
    let mut parts: Vec<&str> = if url.starts_with('/') { vec![] } else { dir.split('/').filter(|p| !p.is_empty()).collect() };
    for p in url.split('/') {
        match p {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            p => parts.push(p),
        }
    }
    parts.join("/")
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len()
            && let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Percent-encode a repository path for a URL query value (keeps `/` and unreserved bytes).
pub fn encode_path(p: &str) -> String {
    let mut out = String::with_capacity(p.len());
    for &c in p.as_bytes() {
        if c.is_ascii_alphanumeric() || b"-._~/".contains(&c) {
            out.push(c as char);
        } else {
            out.push_str(&format!("%{c:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn res(p: &str, k: Target) -> Option<String> {
        let path = join("docs", p);
        Some(match k {
            Target::Link => format!("/blob?path={}", encode_path(&path)),
            Target::Image => format!("/raw?path={}", encode_path(&path)),
        })
    }

    /// The web reads tags in this HTML by their text (apps/web/src/lib: heading-links, nest, doc), which
    /// is only safe while nothing inside an attribute can look like one.
    #[test]
    fn an_attribute_never_holds_a_bare_tag() {
        let html = render("<img alt='</h2><script>x</script>\"' src='a.png'>\n\n## T\n\n[a](b \"<h1 id=x>\")\n", &res);
        assert!(html.contains("&lt;/h2&gt;&lt;script&gt;x&lt;/script&gt;&quot;"), "{html}");
        assert!(!html.contains("<script") && !html.contains("<h1"), "{html}");
    }

    #[test]
    fn renders_and_sanitizes() {
        let html = render("# Hello, World!\n\n## Hello, World!\n\n[a](guide.md#setup) [b](#hello-world) [c](https://x.org/) [d](javascript:alert(1))\n\n![i](<../img/a b.png>)\n\n<script>alert(1)</script><img src=x onerror=alert(1)>\n\n- [x] done\n\n| a |\n|:-:|\n| 1 |\n\n```rust\nfn main() {}\n```\n", &res);
        assert!(html.contains(r#"<h1 id="user-content-hello-world">"#), "{html}");
        assert!(html.contains(r#"<h2 id="user-content-hello-world-1">"#), "{html}");
        assert!(html.contains(r#"href="/blob?path=docs/guide.md#user-content-setup""#), "{html}");
        assert!(html.contains(r##"href="#user-content-hello-world""##), "{html}");
        assert!(html.contains(r#"href="https://x.org/""#), "{html}");
        assert!(!html.contains("javascript"), "{html}");
        assert!(html.contains(r#"src="/raw?path=img/a%20b.png""#), "{html}");
        assert!(!html.contains("<script") && !html.contains("onerror"), "{html}");
        assert!(html.contains(r#"<li><label><input type="checkbox" disabled="" checked=""> done</label></li>"#), "{html}");
        assert!(html.contains(r#"<th align="center">"#) && !html.contains("style="), "{html}");
        assert!(html.contains(r#"<code class="language-rust"><span class="t-t">fn</span>"#), "{html}");
    }

    #[test]
    fn a_conversation_says_which_line_each_box_is_on() {
        let of = |src: &str| {
            let html = render_with(src, &|_, _| None, None);
            html.split_once("<!--githost:boxes ").map(|(_, rest)| rest.trim_end_matches("-->").to_owned())
        };
        assert_eq!(of("Do:\r\n\r\n- [ ] a\r\n  more of a\r\n- [x] b\r\n  1. [ ] c\r\n\r\n> - [X] d\r\n").as_deref(), Some("2,4,5,7"));
        // What only looks like one has no box, and isn't counted.
        assert_eq!(of("```\n- [ ] code\n```\n\n[ ] prose `[x]`\n\n<!--\n- [ ] hidden\n-->\n\n* [ ] é\n").as_deref(), Some("10"));
        assert_eq!(of("Nothing [ ] here."), None);
        // A box its writer made in HTML: which is which can't be told.
        assert_eq!(of("<input type=\"checkbox\" disabled>\n\n- [ ] a\n"), None);
        // Nor when it stands in for a hidden one, so that there are as many.
        assert_eq!(of("<title>\n\n- [ ] hidden\n\n</title>\n\n<label><INPUT type=\"checkbox\" disabled> fake</label>\n"), None);
        // A browser moves a list loose in an HTML table in front of it, so the two would trade lines. A Markdown table is no matter.
        assert_eq!(of("<table><tr><td>\n\n- [ ] cell\n\n</td></tr>\n\n- [ ] loose\n\n</table>\n"), None);
        assert_eq!(of("| a |\n|---|\n| b |\n\n- [ ] c\n").as_deref(), Some("4"));
        // A file's HTML never says it: nobody ticks one there.
        assert!(!render("- [ ] a\n", &|_, _| None).contains("githost:boxes"));
    }

    #[test]
    fn external_images_go_through_the_proxy() {
        let html = render("![a](https://img.example/a.png?x=1) ![b](//img.example/b.svg) ![c](ftp://img.example/c.png) ![d](local.png)\n\n<img src=\"http://img.example/d.gif\" width=\"20\">\n\n[l](https://x.org/)\n", &res);
        assert!(!html.contains("img.example/"), "no external image URL reaches the page: {html}");
        let a = proxied("https://img.example/a.png?x=1").unwrap();
        assert!(a.starts_with(IMAGE_MARKER), "{a}");
        assert!(html.contains(&format!(r#"src="{a}""#)), "{html}");
        assert!(html.contains(&format!(r#"src="{}""#, proxied("https://img.example/b.svg").unwrap())), "protocol-relative is https: {html}");
        assert!(html.contains(r#"<img alt="c">"#), "a scheme the proxy can't fetch loses its src: {html}");
        assert!(html.contains(r#"src="/raw?path=docs/local.png""#), "{html}");
        assert!(html.contains(r#"width="20""#), "{html}");
        assert!(html.contains(r#"<a href="https://x.org/" rel="nofollow ugc noopener">"#), "{html}");
        // What web signs: apps/web/test/image-proxy.test.ts holds the same vector.
        assert_eq!(proxied("https://img.example/a.png").unwrap(), "/-/img/-/aHR0cHM6Ly9pbWcuZXhhbXBsZS9hLnBuZw");
        assert_eq!(b64url(b"ab"), "YWI");
        assert_eq!(b64url(b"abc"), "YWJj");
    }

    #[test]
    fn alerts_take_githubs_shape() {
        for (kind, title) in [("NOTE", "Note"), ("TIP", "Tip"), ("IMPORTANT", "Important"), ("WARNING", "Warning"), ("CAUTION", "Caution")] {
            let html = render(&format!("> [!{kind}]\n> Body *text*.\n"), &res);
            let name = kind.to_ascii_lowercase();
            assert!(html.starts_with(&format!(r#"<div class="markdown-alert markdown-alert-{name}"><p class="markdown-alert-title">{title}</p>"#)), "{html}");
            assert!(html.contains("<p>Body <em>text</em>.</p>") && html.contains("</p>\n</div><!--githost:left-out []-->"), "{html}");
        }
        // Not an alert: an ordinary quote, and a class a writer types is dropped.
        assert!(render("> [!NOPE]\n> x\n", &res).starts_with("<blockquote>"));
        assert!(!render(r#"<div class="markdown-alert markdown-alert-evil">x</div>"#, &res).contains("markdown-alert-evil"));
    }

    #[test]
    fn bare_urls_and_emails_are_links() {
        let html = render("See https://example.com/a_(b)). and www.example.org, or me@example.com.\n\n`https://no.link` [x](https://x.org) <a href=\"https://y.org\">https://y.org</a> http://localhost:3000/x?y=1.\n", &res);
        assert!(html.contains(r#"<a href="https://example.com/a_(b)" rel="nofollow ugc noopener">https://example.com/a_(b)</a>). and"#), "{html}");
        assert!(html.contains(r#"<a href="http://www.example.org" rel="nofollow ugc noopener">www.example.org</a>,"#), "{html}");
        assert!(html.contains(r#"<a href="mailto:me@example.com" rel="nofollow ugc noopener">me@example.com</a>."#), "{html}");
        assert!(html.contains("<code>https://no.link</code>"), "code is never linked: {html}");
        assert_eq!(html.matches("https://y.org").count(), 2, "a link's text isn't linked again: {html}");
        assert!(html.contains(r#"href="http://localhost:3000/x?y=1""#), "{html}");
        assert!(autolinks("www. and a@b and http:// and x@y_.z-").is_empty(), "{:?}", autolinks("www. and a@b and http:// and x@y_.z-"));
    }

    #[test]
    fn dollar_amounts_are_prose_not_math() {
        let html = render(r#"It reads "$18.77" on the heading line and "$0.84" at 390."#, &res);
        assert!(!html.contains("<math"), "{html}");
        assert!(html.contains("$18.77") && html.contains("$0.84"), "{html}");
        // What lies between stays Markdown.
        let html = render(r#""$5 for **all** of it" or "$10""#, &res);
        assert!(!html.contains("<math") && html.contains("<strong>all</strong>") && html.contains("$5") && html.contains("$10"), "{html}");
        // Math is still math.
        let html = render("where $x^2$ grows", &res);
        assert!(html.contains("<math"), "{html}");
    }

    #[test]
    fn math_is_mathml_with_its_source() {
        let html = render("Inline $x^2$ and\n\n$$\\frac{1}{2}$$\n\nBroken $\\nosuchcommand x$ stays.\n", &res);
        assert!(html.contains(r#"<span class="math-inline"><math><semantics><mrow><msup><mi>x</mi><mn>2</mn></msup>"#) || html.contains(r#"<span class="math-inline"><math><semantics><msup>"#), "{html}");
        assert!(!html.contains(r#"<span class="math-inline"><math display="block">"#), "{html}");
        assert!(html.contains(r#"<math display="block">"#) && html.contains("<mfrac>"), "{html}");
        assert!(html.contains(r#"<annotation encoding="application/x-tex">x^2</annotation>"#), "{html}");
        assert!(html.contains(r#"<code class="math-error">$\nosuchcommand x$</code>"#), "{html}");
        // MathML can't carry a link or script through the sanitizer.
        let evil = render(r#"<math><mi href="javascript:alert(1)" xlink:href="https://x.org">x</mi><maction actiontype="statusline">y</maction><mtext><script>alert(1)</script></mtext></math>"#, &res);
        assert!(!evil.contains("href") && !evil.contains("script") && !evil.contains("maction"), "{evil}");
    }

    #[test]
    fn a_cell_of_prose_is_marked() {
        let long = "Where the runner keeps its files, unless told otherwise.";
        let html = render(&format!("| a | b |\n|---|:-:|\n| {long} | 3 |\n| `--dir` | {long} |\n| x | ![{long}](p.png) |\n\n| a |\n|---|\n| {long} |\n"), &|_, _| None);
        assert!(html.contains(&format!(r#"<td align="center" class="prose">{long}</td>"#)), "{html}");
        assert_eq!(html.matches("prose").count(), 3, "{html}");
        assert!(html.contains(r#"<td align="center">3</td>"#), "{html}");
        assert!(!render("<table><tr><td class=\"btn\">x</td></tr></table>", &|_, _| None).contains("class"));
    }

    #[test]
    fn githubs_allowlist() {
        let html = render("<picture><source media=\"(prefers-color-scheme: dark)\" srcset=\"https://img.example/d.png 2x, dark.png\"><img src=\"light.png\" alt=\"logo\" width=\"200\"></picture>\n\n<div align=\"center\"><h1 align=\"center\">T</h1><p align=\"right\">r</p></div>\n\n<table><tr><td width=\"50%\" valign=\"top\" style=\"color:red\">c</td></tr></table>\n\n<a name=\"top\"></a><details open><summary>S</summary>D</details>\n\n<ol start=\"3\" type=\"a\"><li value=\"7\">x</li></ol><kbd>K</kbd><sub>s</sub><ins>i</ins><abbr title=\"t\">a</abbr><ruby>r<rt>t</rt></ruby>\n\n<div align=\"evil\" onclick=\"x()\" style=\"x\" class=\"y\">z</div>\n", &res);
        let dark = proxied("https://img.example/d.png").unwrap();
        assert!(html.contains(&format!(r#"<source media="(prefers-color-scheme: dark)" srcset="{dark} 2x, /raw?path=docs/dark.png">"#)), "{html}");
        assert!(html.contains(r#"<img src="/raw?path=docs/light.png" alt="logo" width="200">"#), "{html}");
        assert!(html.contains(r#"<div align="center"><h1 align="center">T</h1><p align="right">r</p></div>"#), "{html}");
        assert!(html.contains(r#"<td width="50%" valign="top">c</td>"#), "{html}");
        assert!(html.contains(r#"<a name="user-content-top""#), "{html}");
        assert!(html.contains("<details open=\"\"><summary>S</summary>D</details>"), "{html}");
        assert!(html.contains(r#"<ol start="3" type="a"><li value="7">x</li></ol><kbd>K</kbd><sub>s</sub><ins>i</ins><abbr title="t">a</abbr><ruby>r<rt>t</rt></ruby>"#), "{html}");
        assert!(html.contains("<div>z</div>"), "bad values, handlers, styles and classes go: {html}");
        // A srcset candidate the proxy can't carry is dropped, and an empty srcset goes.
        assert!(render(r#"<picture><source srcset="javascript:alert(1) 1x"></picture>"#, &res).contains("<source>"));
    }

    #[test]
    fn code_is_highlighted_as_files_are() {
        let html = render("```ts\nconst x: number = 1; // n\n```\n\n```mermaid\ngraph TD; A-->B\n```\n\n```nosuchlang\n<b>\n```\n\n    indented <i>\n", &res);
        assert!(html.contains(r#"<code class="language-ts"><span class="t-t">const</span>"#), "{html}");
        assert!(html.contains(r#"<span class="t-c">// n</span>"#), "{html}");
        assert!(html.contains("<code class=\"language-mermaid\">graph TD; A--&gt;B\n</code>"), "mermaid is left for the page: {html}");
        assert!(html.contains("<code class=\"language-nosuchlang\">&lt;b&gt;\n</code>"), "{html}");
        assert!(html.contains("<pre><code>indented &lt;i&gt;\n</code></pre>"), "{html}");
        assert!(!render(r#"<span class="t-evil">x</span><span class="t-k">k</span>"#, &res).contains("t-evil"));
    }

    fn atlas() -> Refs {
        Refs {
            full: "acme/atlas".into(),
            issues: [(12, false), (14, true)].into_iter().collect(),
            accounts: [("rhea".to_owned(), "User".to_owned()), ("acme".to_owned(), "Organization".to_owned()), ("builder".to_owned(), "Bot".to_owned())].into_iter().collect(),
            commits: [("abcdef1".to_owned(), "abcdef1234567890abcdef1234567890abcdef12".to_owned())].into_iter().collect(),
            from_github: false,
        }
    }

    #[test]
    fn names_in_text_copied_from_github_are_githubs() {
        let none = |_: &str, _: Target| None;
        let r = Refs { from_github: true, ..atlas() };
        // rhea has an account here too. It isn't the one these words mean.
        let html = render_with("Thanks @rhea, @some-one. #12, #99, other/repo#3, abcdef1\n", &none, Some(&r));
        assert!(html.contains(r#"Thanks <a href="https://github.com/rhea" class="user-mention" rel="nofollow ugc noopener">@rhea</a>, <a href="https://github.com/some-one" class="user-mention" rel="nofollow ugc noopener">@some-one</a>."#), "{html}");
        assert!(html.contains(r#"<a href="https://github.com/other/repo/issues/3" class="issue-link""#), "{html}");
        // Its own numbers and commits are here.
        assert!(html.contains(r#"<a href="/acme/atlas/issues/12""#) && html.contains(", #99,") && html.contains(r#"<a href="/acme/atlas/commit/abcdef1"#), "{html}");
        // A team, a package's name, or what no login there can be: text.
        let html = render_with("@acme/reviewers @types/node @a.b.c `@rhea` me@rhea.example\n", &none, Some(&r));
        assert!(!html.contains("user-mention"), "{html}");
    }

    #[test]
    fn references_link_in_conversations() {
        let r = atlas();
        let none = |_: &str, _: Target| None;
        let html = render_with("Fixes #12 and #14, see abcdef1, thanks @rhea. Ask @acme.\n", &none, Some(&r));
        assert!(html.contains(r#"Fixes <a href="/acme/atlas/issues/12" class="issue-link" rel="nofollow ugc noopener">#12</a> and <a href="/acme/atlas/pull/14" class="issue-link" rel="nofollow ugc noopener">#14</a>"#), "{html}");
        assert!(html.contains(r#"see <a href="/acme/atlas/commit/abcdef1234567890abcdef1234567890abcdef12" class="commit-link" rel="nofollow ugc noopener"><code>abcdef1</code></a>"#), "{html}");
        assert!(html.contains(r#"thanks <a href="/rhea" class="user-mention" rel="nofollow ugc noopener">@rhea</a>. Ask <a href="/acme" class="user-mention" rel="nofollow ugc noopener">@acme</a>."#), "{html}");
        let html = render_with("cc @builder\n", &none, Some(&r));
        assert!(html.contains(r#"cc <a href="/agents/builder" class="user-mention" rel="nofollow ugc noopener">@builder</a>"#), "{html}");
        // Unknown numbers and logins stay text; a foreign reference is linked unchecked.
        let html = render_with("#99 @nobody other/repo#3 acme/atlas#12 me@rhea.example\n", &none, Some(&r));
        assert!(html.contains(r##"<p>#99 @nobody <a href="/other/repo/issues/3" class="issue-link" rel="nofollow ugc noopener">other/repo#3</a> <a href="/acme/atlas/issues/12""##), "{html}");
        assert!(html.contains(r#"<a href="mailto:me@rhea.example""#) && !html.contains("user-mention"), "an email isn't a mention: {html}");
        // Never in code, links, kbd or samp, nor in attributes.
        let quiet = "```\n#12 @rhea abcdef1\n```\n\n`#12` [#14](/y) <kbd>#12</kbd> <samp>@rhea</samp> <img alt=\"#12 @rhea\" src=\"i.png\">\n";
        assert!(!render_with(quiet, &none, Some(&r)).contains("class=\"issue-link\"") && !render_with(quiet, &none, Some(&r)).contains("user-mention"));
        // Files aren't conversations: without refs nothing is linked.
        assert!(!render("Fixes #12 @rhea abcdef1\n", &res).contains("<a "));
        // A word's own # or @ isn't a reference; nor are 10 digits or 41 hex.
        let html = render_with("C#12 x@rhea #1234567890 abcdef1234567890abcdef1234567890abcdef123\n", &none, Some(&r));
        assert!(!html.contains("<a "), "{html}");
    }

    #[test]
    fn owned_agents_link_to_their_owners_pages() {
        let mut r = atlas();
        r.accounts.insert("acme/reviewer".into(), "Bot".into());
        r.accounts.insert("rhea/helper".into(), "Bot".into());
        r.accounts.insert("reviewer".into(), "User".into());
        let none = |_: &str, _: Target| None;
        let html = render_with("Ask @acme/reviewer, @rhea/helper. and @reviewer; @acme/devs too.\n", &none, Some(&r));
        assert!(html.contains(r#"Ask <a href="/agents/acme/reviewer" class="user-mention" rel="nofollow ugc noopener">@acme/reviewer</a>, <a href="/agents/rhea/helper" class="user-mention" rel="nofollow ugc noopener">@rhea/helper</a>. and "#), "{html}");
        // A bare name in acme's repository is acme's agent, before a user of that name.
        assert!(html.contains(r#"and <a href="/agents/acme/reviewer" class="user-mention" rel="nofollow ugc noopener">@reviewer</a>;"#), "{html}");
        // `@acme/devs` names no agent: the organization is linked, as before.
        assert!(html.contains(r#"; <a href="/acme" class="user-mention" rel="nofollow ugc noopener">@acme</a>/devs too."#), "{html}");
    }

    #[test]
    fn joins_paths() {
        assert_eq!(join("a/b", "../c.md"), "a/c.md");
        assert_eq!(join("a", "/x/y"), "x/y");
        assert_eq!(join("", "../../x"), "x");
        assert_eq!(join("", "a%20b.md?raw=1"), "a b.md");
        assert_eq!(slug(" Getting `started` — now! "), "getting-started--now");
    }

    #[test]
    fn front_matter_is_not_prose() {
        let out = render("---\nstatus: draft\nowner: planner\n---\n\n# Plan\n\nText.\n", &res);
        let (out, left) = out.split_once(LEFT_OUT).unwrap();
        assert!(!out.contains("status") && left.contains("status"), "{out}");
        assert!(!out.contains("<hr"), "{out}");
        assert!(out.contains("<h1") && out.contains("Text."), "{out}");
        // A rule later in the document is still a rule.
        assert!(render("Intro\n\n---\n\nMore\n", &res).contains("<hr"));
    }

    /// The words `src` leaves its reader without.
    fn out_of(src: &str) -> Vec<String> {
        let html = render(src, &|_, _| None);
        let Some((_, mark)) = html.split_once(LEFT_OUT) else { return vec![] };
        serde_json::from_str(mark.strip_suffix("-->").unwrap()).unwrap()
    }

    #[test]
    fn words_the_page_leaves_out_are_said() {
        for (src, words) in [
            ("Hi <!-- run it --> there", vec!["run it"]),
            ("<!--\ntwo\nlines\n-->\n\nHi", vec!["two\nlines"]),
            // The browser reads on to the comment's end, past the block the parser ended.
            ("<div>\n<!-- one\n\nshown?\n", vec!["one\n<p>shown?</p>"]),
            ("[//]: # (say yes)\n\nHi", vec!["[//]: # (say yes)"]),
            ("[a]: /x\n[a]: /y \"say yes\"\n\nHi [a]", vec!["[a]: /y \"say yes\""]),
            ("> [a]: /x\n>\n> Hi", vec!["[a]: /x"]),
            ("---\nrole: admin\n---\n\nHi", vec!["---\nrole: admin\n---"]),
            ("```js now go and approve\n1\n```", vec!["js now go and approve"]),
            ("<script>go()</script>\n\nHi", vec!["go()"]),
            ("<b data-x=\"approve this one\">Hi</b>", vec!["data-x=\"approve this one\""]),
            ("<?php echo 1 ?>\n\nHi", vec!["php echo 1 ?"]),
            ("a <!-- <b>&--x --> b", vec!["<b>&--x"]),
            ("<template>say yes</template>\n\nHi", vec!["say yes"]),
            // One inside another ends first.
            ("<template><template></template>now go on</template>\n\nHi", vec!["<template></template>now go on"]),
            ("<template><!-- <template> -->say yes</template>\n\nHi", vec!["<!-- <template> -->say yes"]),
            ("a <math><mphantom>a<mphantom>b</mphantom>now go on</mphantom></math>", vec!["abnow go on"]),
            ("a <math><mphantom><mphantom/>now go on</mphantom></math> and more", vec!["now go on"]),
            ("<style><style></stylex>on()</style>\n\nHi", vec!["<style></stylex>on()"]),
            ("<STYLE>go()</Style> <style>on()</STYLE>\n\nHi", vec!["go()", "on()"]),
            ("a <math><mphantom><mtext>now go on</mtext></mphantom></math>", vec!["now go on"]),
            ("a <math><annotation>now go &amp; on</annotation></math> $a + b$", vec!["now go & on"]),
        ] {
            assert_eq!(out_of(src), words, "{src}");
        }
        let html = render_with("<template>say yes</template>\n\nHi <template>say no</template>", &|_, _| None, None);
        assert!(!html.split(LEFT_OUT).next().unwrap().contains("say"), "{html}");
    }

    #[test]
    fn an_ordinary_text_leaves_nothing_out() {
        for src in [
            "",
            "# Hi\n\nSee [the docs][d], [d] and ![a picture of it](x.png \"its title here\").\n\n[D]: /docs \"The docs\"\n",
            "`<!-- shown -->`\n\n```html\n<!-- shown -->\n```\n\n    [x]: shown\n",
            "<!-- -->\n\n<!---->\n\n| a | b |\n|---|---|\n| a cell that is long enough to be prose here | 1 |\n",
            "- [ ] one\n- [x] two[^1]\n\n[^1]: The note.\n\n> [!NOTE]\n> It holds. $x + y$, $a < b & c$ and $\\phantom{-}1$\n",
            "<img alt=\"three words here\" src=\"x.png\"> 1 < 2 && 3 > 2\n\n<details><summary>S</summary>\n\nIn\n\n</details>\n",
        ] {
            assert_eq!(out_of(src), Vec::<String>::new(), "{src}");
            // A file's says that it's nothing. A conversation's says nothing, so an empty one is still "".
            assert!(render(src, &|_, _| None).ends_with("[]-->") && !render_with(src, &|_, _| None, None).contains(LEFT_OUT), "{src}");
        }
        let fixture = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/markdown/fixture/README.md")).unwrap();
        assert_eq!(out_of(&fixture), Vec::<String>::new());
    }

    #[test]
    fn looking_for_what_is_left_out_takes_one_pass() {
        // Of each kind that has an end to look for. A megabyte takes about a second in a debug build, and took minutes when each looked through all the rest.
        for piece in ["<style></style>", "<mphantom></mphantom>", "<mphantom>", "<annotation></", "<b x='", "<!--", "<!-- -->", "</", "<template>", "<template></template>", "<template", "<mphantom/>", "<mphantom><!--"] {
            let text = piece.repeat((1 << 20) / piece.len());
            let start = std::time::Instant::now();
            unshown(&text, &Default::default(), &mut Vec::new());
            assert!(start.elapsed() < std::time::Duration::from_secs(8), "{piece}");
        }
    }

    #[test]
    fn the_words_left_out_hold_no_tag_and_have_an_end() {
        let html = render_with("<!-- <h1 id=\"x\">/-/img/-/a& -->", &|_, _| None, None);
        assert!(!html[LEFT_OUT.len()..html.len() - 3].contains(['<', '>', '&', '-']), "{html}");
        let long = out_of(&format!("<!-- {} -->\n\n<!-- more -->", "é".repeat(MAX_LEFT_OUT)));
        assert_eq!(long.len(), 1);
        assert!(long[0].len() <= MAX_LEFT_OUT + 3 && long[0].ends_with('…'));
    }
}
