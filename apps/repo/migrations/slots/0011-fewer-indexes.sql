-- Two indexes every delivery and every acknowledgment wrote, for two readers that need neither. What an
-- inbox hasn't heard is what slots_unacked and slots_due already hold (SlotsSql.unheard), and retention
-- walks the slots by their key, a page at a time (retention-ops.ts).
DROP INDEX slots_unheard;
DROP INDEX slots_idle;
