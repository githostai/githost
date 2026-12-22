-- Where a session ran is said as a person would (githost/program#494): 'githost' in githost's own container,
-- 'codespace' in a person's own codespace, 'computer' on their computer. Until now 'codespace' was githost's
-- container, every time, and one in a person's codespace was a 'computer', which nothing here tells apart.
UPDATE Session SET place = 'githost' WHERE place = 'codespace';
