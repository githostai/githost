// The roles a new program starts with: githost's own, as the program building it uses them (roles/).
import lead from "../../../../../roles/program-lead.md?raw";
import project from "../../../../../roles/project-lead.md?raw";
import worker from "../../../../../roles/worker.md?raw";
import type { RoleFile } from "../start-program";

export const PROGRAM_ROLES: Readonly<Record<RoleFile, string>> = {
  "program-lead": lead,
  "project-lead": project,
  worker,
};
