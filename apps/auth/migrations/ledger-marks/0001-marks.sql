-- How far each container's reports of its calls to Claude are counted (JSON, {stream: seq}): the engine
-- numbers them and sends them in order, so one at or before its mark is counted already, however late
-- it's told again.
ALTER TABLE SpendTold ADD COLUMN marks TEXT;
