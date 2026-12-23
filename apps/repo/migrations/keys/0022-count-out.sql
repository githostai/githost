-- That whoever has this repository hasn't heard how many keys are saved in it (githost#902). Their own Keys page names
-- the repositories that keep keys of their own, from a row at their Tenant (reach 0042 repo_keys): after a leak, those
-- are where another copy may be. One row, or none once they've heard. The number isn't here: it's counted as it's
-- sent, so a word sent twice, or late, says how things stand then. `marks` goes up with each key saved or
-- removed, so one that changes while a word is on its way isn't taken as told.
CREATE TABLE keys_count_out (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  marks INTEGER NOT NULL
);

-- A person's or an organization's own keys are on that page already, so nothing is marked for theirs.
CREATE TRIGGER keys_count_out_ai AFTER INSERT ON keys_saved
WHEN NOT EXISTS (SELECT 1 FROM keys_home WHERE scope LIKE 'a%') BEGIN
  INSERT INTO keys_count_out (one, marks) VALUES (1, 1) ON CONFLICT (one) DO UPDATE SET marks = marks + 1;
END;

CREATE TRIGGER keys_count_out_ad AFTER DELETE ON keys_saved
WHEN NOT EXISTS (SELECT 1 FROM keys_home WHERE scope LIKE 'a%') BEGIN
  INSERT INTO keys_count_out (one, marks) VALUES (1, 1) ON CONFLICT (one) DO UPDATE SET marks = marks + 1;
END;

-- The keys saved before this: nobody has heard of them.
INSERT INTO keys_count_out (one, marks)
  SELECT 1, 1 WHERE EXISTS (SELECT 1 FROM keys_saved)
    AND NOT EXISTS (SELECT 1 FROM keys_home WHERE scope LIKE 'a%');
