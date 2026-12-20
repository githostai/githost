-- RunnerQueue aspect "boot" v3 (src/runner-queue/boot/boot-sql.ts): when its owner's cloud machines reach
-- their monthly limit, ms, as the Tenant last worked it out; null for not this month. It may be to come.
ALTER TABLE boot ADD COLUMN limited_at INTEGER;
