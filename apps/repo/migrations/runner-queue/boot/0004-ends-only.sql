-- RunnerQueue aspect "boot" v4 (src/runner-queue/boot/boot-sql.ts): 1 while its container may be handed only
-- what ends something. It was asked up for that alone, or its account's limit for the month refused more, and the Tenant hasn't
-- let anything else start since.
ALTER TABLE boot ADD COLUMN ends_only INTEGER NOT NULL DEFAULT 0;
