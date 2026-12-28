/**
 * A turn's id as githost's plugin names it, `<writer>.<n>`, for a test or a script that reports turns itself. The writer
 * is `name`'s last 12 characters, filled up with `_`: of one writer's turns in a session, githost counts only those
 * above the highest `n` it has counted.
 */
export const turnId = (name: string, n = 1): string =>
  `${name
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .slice(-12)
    .padEnd(12, "_")}.${String(n)}`;
