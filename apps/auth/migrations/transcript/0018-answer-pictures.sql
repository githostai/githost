-- The pictures an agent was given by its tools between a person's message and its last words after it, so its answer can
-- show them (githost/githost#1145): JSON, {"words": where those last words start, or null, "count": how many,
-- "newest": the last three, each {"id": the SHA-256 it's kept under, "width", "height"}}. They only name pictures, which
-- TranscriptPicture keeps and lets go. They stand while "words" is lastStart: a release that doesn't know the column
-- may move that on without them.
-- Null: none that githost knows of. Nobody looked, for a message from before this was kept.
ALTER TABLE TranscriptAnswer ADD COLUMN pictures TEXT;
