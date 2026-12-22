// What a retired agent's own machine at githost couldn't save (githost#780): a download for each repository, and one
// for the files in none, read and deleted at the agent's object, which says who may (auth's src/left/).
import * as LeftClient from "@githost/auth/left-client";
import type * as Left from "@githost/auth/left";
import type { Services } from "../services/request";
import { agentNamed, onAccount } from "./sessions";

/** What's left at a retired agent, as this viewer may see it (1). */
const leftAt = (s: Services, accountId: number): Promise<Left.Page> =>
  onAccount(s, "auth left", (a) => LeftClient.view(a, { accountId }));

/** One's ZIP, its bytes as they come (2). */
const openLeft = async (s: Services, login: string, folder: string) => {
  const agent = await agentNamed(s, login, "retired-too");
  return await s.withSeal(async (on) => {
    s.budget.spend("auth left open");
    const { AccountDomain } = await s.env();
    return await LeftClient.open(
      { AccountDomain, token: on ?? undefined },
      { accountId: agent.id },
      folder,
    );
  });
};

/** One deleted for good (2). */
const deleteLeft = async (
  s: Services,
  login: string,
  folder: string,
): Promise<void> => {
  const agent = await agentNamed(s, login, "retired-too");
  await onAccount(s, "auth left delete", (a) =>
    LeftClient.remove(a, { accountId: agent.id }, folder),
  );
};

export { deleteLeft, leftAt, openLeft };
