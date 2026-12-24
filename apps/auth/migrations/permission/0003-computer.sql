-- A yes to a step asked about on somebody's own computer or codespace, given once its session had fallen asleep
-- (githost/githost#1004): the computer it was asked on, which alone runs it, and whose that is, who alone reads it.
-- Null: asked on githost's own machine.
ALTER TABLE Permission ADD COLUMN runner TEXT;
ALTER TABLE Permission ADD COLUMN whose INTEGER;
