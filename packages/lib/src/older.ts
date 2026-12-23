/**
 * `T` as an object answers it for a few minutes after a deploy, while it still runs the version before: without the
 * fields that version didn't have. Whoever reads the answer fills those in, so nothing after that meets them missing.
 */
export type Older<T, Since extends keyof T> = Omit<T, Since> &
  Partial<Pick<T, Since>>;
