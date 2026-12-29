//! YAML to a small tree that remembers line numbers, on `saphyr` (YAML 1.2, maintained; the
//! successor of yaml-rust). Anchors and aliases resolve (with saphyr's expansion budget), and
//! duplicate keys are errors, as on GitHub.

use saphyr::{LoadableYamlNode, MarkedYaml, Scalar, YamlData};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq)]
pub enum N {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Str(String),
    Seq(Vec<Node>),
    Map(Vec<(Node, Node)>),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Node {
    pub line: usize,
    pub v: N,
}

/// The most bytes read again to set lines in, in all: a few of a long file, or many of a short one.
const MAX_AGAIN: usize = 4 << 20;

/// A file, with the lines of its `[…]` and `{…}` that stand no further in than their own key set in. YAML asks for
/// that, and the readers GitHub and most people use don't:
///
/// ```yaml
/// os: [
///   'linux',
/// ]
/// ```
///
/// Only a line the reader itself refused is touched, and it says so for these alone, so the lines of a script stay as
/// they're written. Lines keep their numbers.
pub fn load(src: &str) -> Result<Node, (usize, String)> {
    let mut text = src.to_owned();
    let mut again = 0;
    loop {
        let e = match MarkedYaml::load_from_str(&text) {
            Ok(docs) => return only(&docs),
            Err(e) => e,
        };
        let line = e.marker().line();
        again += text.len();
        if e.info() != "invalid indentation" || again > MAX_AGAIN {
            return Err((line, e.info().to_string()));
        }
        let start = text.split_inclusive('\n').take(line.saturating_sub(1)).map(str::len).sum();
        text.insert_str(start, &" ".repeat(32));
    }
}

fn only(docs: &[MarkedYaml<'_>]) -> Result<Node, (usize, String)> {
    match docs.len() {
        0 => Err((1, "the file is empty".into())),
        1 => convert(&docs[0]),
        _ => Err((docs[1].span.start.line(), "a workflow file holds one YAML document; remove the extra '---'".into())),
    }
}

fn convert(y: &MarkedYaml<'_>) -> Result<Node, (usize, String)> {
    let line = y.span.start.line().max(1);
    let v = match &y.data {
        YamlData::Value(s) => scalar(s),
        YamlData::Representation(s, _, _) => N::Str(s.to_string()),
        YamlData::Sequence(items) => N::Seq(items.iter().map(convert).collect::<Result<_, _>>()?),
        YamlData::Mapping(m) => N::Map(m.iter().map(|(k, v)| Ok((convert(k)?, convert(v)?))).collect::<Result<_, _>>()?),
        YamlData::Tagged(_, inner) => return convert(inner),
        YamlData::Alias(_) => return Err((line, "unresolved YAML alias".into())),
        YamlData::BadValue => return Err((line, "invalid YAML value".into())),
    };
    Ok(Node { line, v })
}

fn scalar(s: &Scalar<'_>) -> N {
    match s {
        Scalar::Null => N::Null,
        Scalar::Boolean(b) => N::Bool(*b),
        Scalar::Integer(i) => N::Int(*i),
        Scalar::FloatingPoint(f) => N::Float(f.into_inner()),
        Scalar::String(s) => N::Str(s.to_string()),
    }
}

impl Node {
    /// A scalar as text (numbers and booleans too); `None` for null, lists and maps.
    pub fn text(&self) -> Option<String> {
        match &self.v {
            N::Str(s) => Some(s.clone()),
            N::Int(i) => Some(i.to_string()),
            N::Float(f) => Some(crate::expr::fmt_number(*f)),
            N::Bool(b) => Some(b.to_string()),
            _ => None,
        }
    }
    pub fn is_null(&self) -> bool {
        matches!(self.v, N::Null)
    }
    pub fn map(&self) -> Option<&[(Node, Node)]> {
        match &self.v {
            N::Map(m) => Some(m),
            _ => None,
        }
    }
    pub fn kind(&self) -> &'static str {
        match self.v {
            N::Null => "null",
            N::Bool(_) => "a boolean",
            N::Int(_) | N::Float(_) => "a number",
            N::Str(_) => "a string",
            N::Seq(_) => "a list",
            N::Map(_) => "a mapping",
        }
    }
    /// Mapping keys as text. YAML 1.1 readers turn a bare `on` key into `true`; accept that too.
    pub fn key(&self) -> String {
        match &self.v {
            N::Bool(true) => "on".into(),
            _ => self.text().unwrap_or_default(),
        }
    }
    pub fn to_json(&self) -> Value {
        match &self.v {
            N::Null => Value::Null,
            N::Bool(b) => Value::Bool(*b),
            N::Int(i) => Value::from(*i),
            N::Float(f) => crate::expr::num(*f),
            N::Str(s) => Value::String(s.clone()),
            N::Seq(a) => Value::Array(a.iter().map(Node::to_json).collect()),
            N::Map(m) => Value::Object(m.iter().map(|(k, v)| (k.text().unwrap_or_default(), v.to_json())).collect()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_and_kinds() {
        let n = load("name: x\non:\n  push:\n    branches: [main]\njobs:\n  a: &a\n    runs-on: x\n  b: *a\n").unwrap();
        let m = n.map().unwrap();
        assert_eq!(m[0].0.key(), "name");
        assert_eq!(m[1].0.key(), "on");
        assert_eq!(m[1].0.line, 2);
        assert_eq!(m[2].1.map().unwrap()[1].1.to_json(), serde_json::json!({"runs-on": "x"}));
    }

    #[test]
    fn errors() {
        assert!(load("a: 1\na: 2\n").unwrap_err().1.contains("duplicate"));
        let (line, _) = load("a:\n  - x\n - y\n").unwrap_err();
        assert_eq!(line, 3);
        assert!(load("").is_err());
        assert!(load("a: 1\n---\nb: 2\n").is_err());
    }

    #[test]
    fn a_list_in_brackets_may_stand_no_further_in_than_its_key() {
        let n = load("m:\n  w: [\n      'a',\n      \"b\"\n  ]\n  v: {\n  x: 1,\n'y': 2\n  }\nz: |\n  [\n  ]\n").unwrap();
        assert_eq!(n.to_json(), serde_json::json!({"m": {"w": ["a", "b"], "v": {"x": 1, "y": 2}}, "z": "[\n]\n"}));
        assert_eq!(n.map().unwrap()[1].0.line, 10);
        // What's wrong for another reason still is, on its own line.
        for (bad, line) in [("a: x\n]\n", 2), ("a: [\n  'b'\nc: d\n", 3), ("a:\n  - x\n - y\n", 3)] {
            assert_eq!(load(bad).unwrap_err().0, line, "{bad}");
        }
        // Nor does a long file take long to refuse.
        let many = format!("a: [\n{}", "'b',\n".repeat(100_000));
        assert!(load(&many).is_err());
    }
}
