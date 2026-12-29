// A check run's annotations, as githost's pages draw them (components/CheckAnnotation.astro).
import type { CheckAnnotation } from "../api";

/**
 * Whether `a` is about a file. GitHub writes the path `.github` for one that isn't (a workflow's `::warning::` that
 * names no file), and so does githost's runner for what it says of a whole job.
 */
export const aboutFile = (a: Pick<CheckAnnotation, "path">): boolean =>
  a.path !== ".github";
