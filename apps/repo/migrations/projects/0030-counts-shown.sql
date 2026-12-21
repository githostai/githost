-- A view's Field sum › Count now shows or hides its headings' counts, as GitHub's does, and is on at
-- first. Before, the headings showed their counts whatever it said, so every view kept so far shows them.
UPDATE views SET field_sums = json_set(field_sums, '$.count', json('true')) WHERE field_sums IS NOT NULL;
