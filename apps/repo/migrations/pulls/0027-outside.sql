-- Who reviewed, commented on a line or merged on GitHub, before the pull request was copied here
-- (githost#605), as issues/0037 keeps an issue's author: `github:<their id there>:<their login then>`
-- beside an account id of 0. Null for everything done here.
ALTER TABLE pulls ADD COLUMN merged_by_outside TEXT;
ALTER TABLE reviews ADD COLUMN author_outside TEXT;
ALTER TABLE review_comments ADD COLUMN author_outside TEXT;
-- GitHub's own ids, so a copy that stopped and goes on can't make one twice.
ALTER TABLE reviews ADD COLUMN github_id INTEGER;
ALTER TABLE review_comments ADD COLUMN github_id INTEGER;
-- GitHub's id for the review a line comment came with, until that review comes: reviews are read last.
ALTER TABLE review_comments ADD COLUMN github_review INTEGER;
CREATE UNIQUE INDEX reviews_github ON reviews (github_id) WHERE github_id IS NOT NULL;
CREATE UNIQUE INDEX review_comments_github ON review_comments (github_id) WHERE github_id IS NOT NULL;
-- Empty once a copy is done: finding a review's comments mustn't read all of its pull request's.
CREATE INDEX review_comments_waiting ON review_comments (github_review) WHERE github_review IS NOT NULL;
-- Why a pull request holds no commits (let_go_at): 'copied' where they were never here, as GitHub's were
-- when it was copied; null where a removal let go of them.
ALTER TABLE pulls ADD COLUMN let_go_why TEXT CHECK (let_go_why IN ('copied'));
