-- paths joined by "//", not a newline: a file's name may hold a newline, and no path holds two
-- slashes in a row, since a name in a tree can't hold one.
UPDATE overlap_branches SET paths = replace(paths, char(10), '//') WHERE instr(paths, char(10)) > 0;
