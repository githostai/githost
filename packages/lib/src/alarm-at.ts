/**
 * When to set a Durable Object's alarm for what's due at `at`, or was already: from the next millisecond on, never
 * this one.
 *
 * An alarm that runs in the very millisecond it was set for, and sets the next for "now", sets the time it's running
 * for. The runtime takes that for no change: it writes nothing and tells its scheduler nothing, and the object reads
 * its alarm as set though none will come (workerd's ActorSqlite::setAlarm, 1.20261208.1). What's due then waits until
 * something else calls the object. An alarm never runs before its time, so the next millisecond is never the running
 * one's. What was seen: githost/githost#992.
 */
const alarmAt = (at: number, now: number): number => Math.max(at, now + 1);

export { alarmAt };
