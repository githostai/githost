// What scripts/selfhost/quiet.ts and a quiet Worker (quiet.ts) both name. Apart, because Node loads this one.

/** Names one object whose container is to stop, as `<class>/<id>`, on a request to the quiet web Worker. */
export const STOP_HEADER = "x-quiet-stop";
