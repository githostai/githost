// The error of a body that isn't what its sender stated (checked-body.ts), apart from the check itself,
// which needs the Workers runtime: what only reads the error runs in Node too.

/** The body that arrived isn't the one its sender hashed. Sent again, it's most likely whole. */
class BodyChanged extends Error {
  /** The length its sender stated. */
  readonly size: number;
  /** The hash of what arrived, when that was its stated length. */
  readonly arrived: string | undefined;
  /** The hash its sender stated, when what arrived was hashed whole. */
  readonly sent: string | undefined;

  constructor(
    size: number,
    how: { length: string } | { arrived: string; sent: string },
  ) {
    super(
      "length" in how
        ? `the body arrived changed: ${how.length} of the ${String(size)} bytes stated`
        : `the body arrived changed: ${String(size)} bytes hash to ${how.arrived}, sent as ${how.sent}`,
    );
    this.name = "BodyChanged";
    this.size = size;
    this.arrived = "length" in how ? undefined : how.arrived;
    this.sent = "length" in how ? undefined : how.sent;
  }
}

export { BodyChanged };
