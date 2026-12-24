// Who wrote the words the Notifications page quotes, by account id: the Inbox keeps ids, a line names people
// (githost/githost#157). 1 subrequest, none for none.
import { namedByIds } from "@githost/directory/read";
import type { Services } from "../services/request";
import { writerNamed, type Writer } from "./writer.ts";

export async function writersOf(
  s: Services,
  ids: readonly number[],
): Promise<ReadonlyMap<number, Writer>> {
  if (ids.length === 0) return new Map();
  s.budget.spend("directory names of who asked");
  const named = await namedByIds(await s.directory(), ids);
  return new Map<number, Writer>([
    ...[...named.accounts].map(
      ([id, a]) => [id, writerNamed(a.login)] as const,
    ),
    ...[...named.agents].map(
      ([id, a]) => [id, writerNamed(a.owner + "/" + a.name)] as const,
    ),
  ]);
}
