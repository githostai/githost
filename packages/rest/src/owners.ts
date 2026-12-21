/**
 * The owners one read across a person's accounts answers for: the person first, then their organizations,
 * lowest id first. Each is one call to its Tenant, so the bound keeps a read's subrequests fixed.
 */
export const MAX_OWNERS = 4;
