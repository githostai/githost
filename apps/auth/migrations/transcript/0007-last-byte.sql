-- A transcript's `tail` is the last byte stored of it, which says whether the next append begins inside a
-- line: a line cut across two appends keeps nothing (transcript-leaks.ts). It was the last few hundred
-- bytes, from when an append was scanned together with them.
UPDATE Transcript SET tail = substr(tail, -1) WHERE length(tail) > 1;
