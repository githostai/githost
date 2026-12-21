// The roles a new program starts with: githost's own, as the program building it uses them (roles/).
import lead from "../../../../roles/program-lead.md";
import project from "../../../../roles/project-lead.md";
import worker from "../../../../roles/worker.md";
import type { RoleFile } from "./proposal-words.ts";

const PROPOSAL_ROLES: Readonly<Record<RoleFile, string>> = {
  "program-lead": lead,
  "project-lead": project,
  worker,
};

export { PROPOSAL_ROLES as ROLES };
