-- An index every glob wrote, only to find a watch's globs when they're replaced or removed. The watch's
-- own row says which ref they're under, so watch_globs_ref_watch finds them (WatchesSql.deleteGlobs).
DROP INDEX watch_globs_watch;
