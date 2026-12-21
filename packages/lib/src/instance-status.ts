// The instance's line on Home for a site administrator (program#393): which version it runs, and since
// when. The engine holds both (its upload's version), and api asks it on S(api, instance-status).

/** api's purpose for the engine's GET /instance, minted only once auth says the caller is a site administrator. */
const INSTANCE_STATUS_PURPOSE = "instance-status";

/** GET /api/admin/instance. Snake case and epoch ms, as Home's Time takes them. */
interface InstanceStatus {
  /** The engine's deployed commit (its version tag, or GITHOST_COMMIT); null where none is bound (development). */
  readonly version: string | null;
  /** When that version was uploaded; null where none is bound. */
  readonly deployed_at: number | null;
}

export type { InstanceStatus };
export { INSTANCE_STATUS_PURPOSE };
