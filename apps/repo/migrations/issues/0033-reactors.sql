-- One reaction's people on a subject, in the order they left it, as an index range: who left 👀 on
-- something with thousands of ❤️ is a walk of its 👀 alone (IssuesSql.selectReactions with a content,
-- and selectReactors, which name this index). reactions_at stays for every reaction in order.
CREATE INDEX reactions_by_content ON reactions (subject_kind, subject_id, content, at, account_id);
