// GitHub asked as githost's own app, for a copy that was given no token. auth holds the app's secret and does the
// asking (its github-page-ops.ts): this is that route's one client. It's here rather than in auth, as a client
// would be, because auth builds on repo and not the other way about.
//
// This is the only call repo makes to auth (config/workers.ts Edge.against). auth's route calls nothing of
// repo's, so no request goes round in a circle. What repo has to tell auth goes by queue.
import { formatAuthorization } from "@githost/lib/domain-fetch";
import {
  fetchDomainStream,
  type DomainStreamStub,
} from "@githost/lib/domain-fetch-stream";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import { mintRepoSeal } from "../repo/mint.ts";
import type * as GithubRead from "./github-read.ts";

const PATH = "/service/github/page";
/** What repo's claim to auth is for. */
const PURPOSE = "github-page";
/** GitHub's own status, on an answer that's GitHub's: without it, the answer is auth's. */
const STATUS_HEADER = "x-github-status";
/** The error auth answers with where it signs nobody in with an app at github.com. */
const NO_APP = "no-app";

interface AppPage {
  readonly url: string;
}

interface AppAccess {
  readonly AuthService: DomainStreamStub;
  readonly token: string;
}

interface AppEnv {
  readonly AuthService: DomainStreamStub;
  readonly SERVICE_KEYS: string;
}

/**
 * `POST /service/github/page`: GitHub's answer to `page`, asked for as the app; undefined where githost has no app
 * at github.com. Any other error of auth's is thrown: an auth that's a version behind has no such route. One call.
 * It ends by itself: auth gives GitHub 30 seconds.
 */
async function getPage(
  access: AppAccess,
  page: AppPage,
): Promise<GithubRead.Answer | undefined> {
  const answer = await fetchDomainStream(
    access.AuthService,
    "https://auth.local" + PATH,
    {
      method: "POST",
      headers: {
        ...formatAuthorization(access.token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(page),
    },
  );
  const status = answer.headers.get(STATUS_HEADER);
  if (status !== null)
    return {
      status: Number(status),
      headers: answer.headers,
      body: answer.body,
    };
  const error = await fromHttpErrorResponse(answer);
  if (error.type === NO_APP) return undefined;
  throw error;
}

/**
 * Asks as the app, on `accountId`'s share of what it's allowed: the account the copy is into. Where there's no app,
 * GitHub is asked by address alone. It throws where auth can't answer, which a copy takes as trouble and asks
 * again. Two calls at most.
 */
const sender =
  (env: AppEnv, accountId: number): GithubRead.Send =>
  async (url, init) => {
    const token = await mintRepoSeal(env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: PURPOSE, for: accountId },
      aud: ["auth"],
      rid: crypto.randomUUID(),
    });
    const { AuthService } = env;
    return (
      (await getPage({ AuthService, token }, { url })) ??
      Object.assign(await fetch(url, init), { alone: true as const })
    );
  };

export type { AppPage as Page };
export { getPage, NO_APP, sender, STATUS_HEADER };
