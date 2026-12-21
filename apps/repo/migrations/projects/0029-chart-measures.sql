-- How a chart's Y-axis reads its number field: GitHub's Sum, Average, Minimum and Maximum. Every chart
-- saved before this summed its field (or counted, where it has none), so each reads 'sum'.
ALTER TABLE charts ADD COLUMN measure TEXT NOT NULL DEFAULT 'sum' CHECK (measure IN ('sum', 'average', 'min', 'max'));
