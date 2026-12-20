-- What a self-hosted runner runs, as githostd last reported it (`versions`, githost#331 and #472): the
-- githost-runner version running, the one installed at the path
-- it was run as, and Claude Code's.
-- Written only when what it says changes; null where it hasn't said.
ALTER TABLE runner ADD COLUMN runner_version TEXT;
ALTER TABLE runner ADD COLUMN runner_installed_version TEXT;
ALTER TABLE runner ADD COLUMN claude_code_version TEXT;
