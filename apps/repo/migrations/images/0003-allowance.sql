-- The images aspect, version 3 (githost/githost#488): whom an image's bytes count against. An image
-- from someone with write access counts to the owner's storage plan, as before ('owner'); one from
-- anyone else counts to the repository's own allowance for outside images ('allowance'), so no
-- stranger's uploads can fill the plan the owner's pushes reserve against.
ALTER TABLE images ADD COLUMN charged TEXT NOT NULL DEFAULT 'owner' CHECK (charged IN ('owner', 'allowance'));

-- The outside images' bytes held now, one row: what the allowance's check reads, so it never sums
-- the images. No row: none.
CREATE TABLE images_allowance (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bytes INTEGER NOT NULL CHECK (bytes >= 0)
);
