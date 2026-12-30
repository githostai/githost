// Generated with the clients: each route's client call, as the replay makes it from a fixture.
// A route with a body takes the fixture typed by it, so a fixture whose body isn't the client's
// parameter fails to compile where its case is written (client.test.ts).

import type * as Account from "../../src/account/account.ts";
import * as AccountClient from "../../src/account/account-client.ts";
import type { Given } from "@githost/lib/agent-roles";
import type * as Agents from "../../src/agents/agents.ts";
import type * as Inbound from "@githost/lib/inbound";
import * as AgentsClient from "../../src/agents/agents-client.ts";
import * as NoticeClient from "../../src/notice/notice-client.ts";
import type * as Budget from "../../src/budget/budget.ts";
import * as BudgetClient from "../../src/budget/budget-client.ts";
import type * as Gather from "../../src/budget/gather.ts";
import type * as Connector from "../../src/connector/connector.ts";
import * as ConnectorClient from "../../src/connector/connector-client.ts";
import type * as Credential from "../../src/credential/credential.ts";
import * as DeviceClient from "../../src/device/device-client.ts";
import * as CredentialClient from "../../src/credential/credential-client.ts";
import * as PageClient from "../../src/page/page-client.ts";
import type * as Plan from "../../src/plan/plan.ts";
import * as PlanClient from "../../src/plan/plan-client.ts";
import type * as Port from "../../src/port/port.ts";
import * as PortClient from "../../src/port/port-client.ts";
import type { PitrTarget } from "@githost/lib/pitr";
import type * as Rate from "@githost/lib/ratelimit";
import * as RateClient from "../../src/ratelimit/ratelimit-client.ts";
import * as CapsClient from "../../src/caps/caps-client.ts";
import type * as Caps from "../../src/caps/caps.ts";
import * as CodespaceClient from "../../src/codespace/codespace-client.ts";
import type * as Codespace from "../../src/codespace/codespace.ts";
import type * as Place from "../../src/place/place.ts";
import * as WaitingStartClient from "../../src/waiting-start/waiting-start-client.ts";
import * as PlaceClient from "../../src/place/place-client.ts";
import type * as Proposal from "../../src/proposal/proposal.ts";
import * as ProposalClient from "../../src/proposal/proposal-client.ts";
import type * as Join from "../../src/join/join.ts";
import * as JoinClient from "../../src/join/join-client.ts";
import type * as Runner from "../../src/runner/runner.ts";
import * as ClaudeClient from "../../src/claude/claude-client.ts";
import * as RunnerClient from "../../src/runner/runner-client.ts";
import type * as Service from "../../src/service/service.ts";
import * as ServiceClient from "../../src/service/service-client.ts";
import type * as Session from "../../src/session/session.ts";
import type * as Goal from "../../src/goal/goal.ts";
import * as GoalClient from "../../src/goal/goal-client.ts";
import * as RepoStandsClient from "../../src/repo-stands/repo-stands-client.ts";
import * as SessionAppsClient from "../../src/session-apps/session-apps-client.ts";
import * as SessionClient from "../../src/session/session-client.ts";
import type * as Question from "../../src/question/question.ts";
import * as QuestionClient from "../../src/question/question-client.ts";
import * as TimerClient from "../../src/timer/timer-client.ts";
import type * as Timer from "../../src/timer/timer.ts";
import type * as Removal from "../../src/removal/removal.ts";
import * as RemovalClient from "../../src/removal/removal-client.ts";
import * as StopClient from "../../src/stop/stop-client.ts";
import type * as Left from "../../src/left/left.ts";
import * as LeftClient from "../../src/left/left-client.ts";
import * as DeletionClient from "../../src/deletion/deletion-client.ts";
import * as WalkClient from "../../src/stop/stop-walk-client.ts";
import type * as Walk from "../../src/stop/stop-walk.ts";
import type * as Machine from "../../src/machine/machine.ts";
import * as MachineClient from "../../src/machine/machine-client.ts";
import {
  account,
  arg,
  num,
  num1,
  machineAccount,
  paramsOf,
  refOf,
  service,
  str,
  str1,
  type AnyFixture,
  streamService,
  type Sent,
} from "./client-replay.ts";
import * as AsTheApp from "@githost/repo/github-as-the-app";
import type { Fixture } from "../fixtures/fixture.ts";
import * as CodespacesClient from "../../src/codespaces/codespaces-client.ts";
import * as AuditClient from "../../src/audit/audit-client.ts";
import type * as AuditSignIns from "../../src/audit/audit-sign-ins.ts";
import type * as CodespacesOps from "../../src/codespaces/codespaces.ts";

const CALLS = {
  "POST /": (f: Fixture<Account.CreateBody, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.createAccount(access, ref, f.body);
  },
  "GET /": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.getAccount(access, ref);
  },
  "PATCH /": (f: Fixture<Account.ProfileChange, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.updateProfile(access, ref, f.body);
  },
  "PUT /zone": (
    f: Fixture<{ readonly zone: string }, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.setZone(access, ref, f.body.zone);
  },
  "DELETE /": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RemovalClient.removeAccount(access, ref);
  },
  "POST /removed": (f: Fixture<Removal.Record, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RemovalClient.recordRemoved(access, ref, f.body);
  },
  "GET /whoami": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.whoAmI(access, ref);
  },
  "GET /site-admin": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.getSiteAdmin(access, ref);
  },
  "POST /site-admin/tokens": (
    f: Fixture<Account.StandInToken, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.recordStandInToken(access, ref, f.body);
  },
  "PUT /site-admin": (
    f: Fixture<{ readonly siteAdmin: boolean }, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.setSiteAdmin(access, ref, f.body);
  },
  "POST /ports/code": (
    f: Fixture<Port.Ask & { readonly session: string }, unknown>,
    sent: Sent[],
  ) => PortClient.mintCode(account(f, sent), refOf(f), f.body),
  "POST /ports/pass": (
    f: Fixture<
      Port.At & { readonly code: string; readonly state: string },
      unknown
    >,
    sent: Sent[],
  ) => PortClient.takePass(account(f, sent), refOf(f), f.body),
  "POST /ports/check": (
    f: Fixture<Port.At & { readonly pass: string }, unknown>,
    sent: Sent[],
  ) => PortClient.check(account(f, sent), refOf(f), f.body),
  "POST /ports/grant": (
    f: Fixture<{ readonly pass: string; readonly port: number }, unknown>,
    sent: Sent[],
  ) => PortClient.grant(account(f, sent), refOf(f), f.body),
  "POST /pitr": (f: Fixture<PitrTarget, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.pitrAccount(access, ref, f.body);
  },
  "POST /pitr/restart": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.restartAccount(access, ref);
  },
  "POST /pitr/ended": (
    f: Fixture<{ readonly at: number }, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AccountClient.endPitr(access, ref, f.body.at);
  },
  "POST /verify": (
    f: Fixture<Credential.VerifyBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.verifyCredential(access, ref, f.body);
  },
  "POST /verify/front": (
    f: Fixture<Credential.FrontVerifyBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.verifyForFront(access, ref, f.body);
  },
  "POST /sessions": (
    f: Fixture<{ from: Credential.SignInFrom }, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.openSession(access, ref, f.body.from);
  },
  "POST /sessions/oidc": (
    f: Fixture<Credential.OidcBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.openOidcSession(access, ref, f.body);
  },
  "POST /browser/code": (
    f: Fixture<Credential.BrowserCodeBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.browserCode(access, ref, f.body);
  },
  "POST /browser/sessions": (
    f: Fixture<Credential.BrowserSignInBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.openBrowser(access, ref, f.body);
  },
  "DELETE /sessions/current": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.endSession(access, ref);
  },
  "GET /web-sessions": (f: AnyFixture, sent: Sent[]) =>
    CredentialClient.listWebSessions(
      account(f, sent),
      refOf(f),
      null,
      null,
      null,
    ),
  "DELETE /web-sessions/:id": (f: AnyFixture, sent: Sent[]) =>
    CredentialClient.endWebSession(account(f, sent), refOf(f), "none"),
  "GET /apps/:appId": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.getApp(access, ref, 4242);
  },
  "GET /tokens": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.listTokens(access, ref);
  },
  "POST /tokens": (
    f: Fixture<Credential.TokenCreateBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.createToken(access, ref, f.body);
  },
  "POST /tokens/full": (
    f: Fixture<Credential.FullTokenBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.createFullToken(access, ref, f.body);
  },
  "POST /device/look": (f: Fixture<{ code: string }, unknown>, sent: Sent[]) =>
    DeviceClient.lookDevice(account(f, sent), refOf(f), f.body.code),
  "POST /device/approve": (
    f: Fixture<{ code: string; repositories: "all" }, unknown>,
    sent: Sent[],
  ) =>
    DeviceClient.approveDevice(
      account(f, sent),
      refOf(f),
      f.body.code,
      f.body.repositories,
    ),
  "POST /device/deny": (f: Fixture<{ code: string }, unknown>, sent: Sent[]) =>
    DeviceClient.denyDevice(account(f, sent), refOf(f), f.body.code),
  "GET /tokens/ending": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.listEnding(access, ref);
  },
  "DELETE /tokens/ending/:id": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.forgetEnding(access, ref, Number(arg(f, 0)));
  },
  "PUT /tokens/ending": (
    f: Fixture<Credential.CarryBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.carryListed(access, ref, f.body);
  },
  "PUT /tokens/end": (
    f: Fixture<Credential.EndBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.carryOn(access, ref, f.body);
  },
  "POST /tokens/ending": (
    f: Fixture<Credential.EndingBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.tellEnding(access, ref, f.body);
  },
  "POST /tokens/stands": (
    f: Fixture<Credential.OpenedWith, unknown>,
    sent: Sent[],
  ) => CredentialClient.stands(account(f, sent), refOf(f), f.body),
  "POST /tokens/made-with": (
    f: Fixture<Credential.MadeWithBody, unknown>,
    sent: Sent[],
  ) => CredentialClient.madeWith(account(f, sent), refOf(f), f.body),
  "GET /tokens/:tokenId/agents": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.listTokenAgents(access, ref, arg(f, 0), {
      after: null,
      limit: 30,
    });
  },
  "GET /line": (f: AnyFixture, sent: Sent[]) =>
    CredentialClient.readLine(account(f, sent), refOf(f), {
      madeWithId: "t1",
      webSession: null,
    }),
  "POST /line/link": (f: Fixture<Credential.LinkFor, unknown>, sent: Sent[]) =>
    CredentialClient.readLinkLine(account(f, sent), refOf(f), f.body),
  "POST /leaked/link": (
    f: Fixture<Credential.LinkLeaked, unknown>,
    sent: Sent[],
  ) => CredentialClient.tellLinkLeaked(account(f, sent), refOf(f), f.body),
  "POST /session/line": (f: AnyFixture, sent: Sent[]) =>
    CredentialClient.readSessionLine(account(f, sent), refOf(f)),
  "POST /leaked/asked": (
    f: Fixture<Credential.LeakedAsked, unknown>,
    sent: Sent[],
  ) => CredentialClient.askLeaked(account(f, sent), refOf(f), f.body),
  "POST /tokens/link-stands": (
    f: Fixture<Credential.LinkMadeBody, unknown>,
    sent: Sent[],
  ) => CredentialClient.linkStands(account(f, sent), refOf(f), f.body),
  "POST /tokens/:tokenId/agents": (
    f: Fixture<Credential.TokenAgentBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.addTokenAgent(access, ref, arg(f, 0), f.body);
  },
  "POST /tokens/:tokenId/runners": (
    f: Fixture<Credential.TokenRunnerBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.holdRunner(access, ref, arg(f, 0), f.body);
  },
  "POST /tokens/replace": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.replaceAgentTokens(access, ref);
  },
  "DELETE /credentials": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.endCredentials(access, ref);
  },
  "DELETE /tokens/:tokenId": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.revokeToken(access, ref, arg(f, 0));
  },
  "PATCH /tokens/:tokenId": (
    f: Fixture<Credential.TokenChangeBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.changeToken(access, ref, arg(f, 0), f.body);
  },
  "POST /credential/leaked": (
    f: Fixture<Credential.LeakedBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.postLeaked(access, ref, f.body);
  },
  "POST /tokens/made-by": (
    f: Fixture<Agents.MemberLeftBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.revokeTokensMadeBy(access, ref, "left", f.body);
  },
  "POST /tokens/owner-demoted": (
    f: Fixture<Agents.MemberLeftBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.revokeTokensMadeBy(access, ref, "demoted", f.body);
  },
  "POST /notices/usage": (
    f: Fixture<Inbound.UsageNoticeMessage, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return NoticeClient.usageNotice(access, ref, f.body);
  },
  "POST /notices/codespace-save": (
    f: Fixture<Codespace.SaveNotice, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return NoticeClient.codespaceSaveNotice(access, ref, f.body);
  },
  "POST /agents/member-left": (
    f: Fixture<Agents.MemberLeftBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.memberLeft(access, ref, "left", f.body);
  },
  "POST /agents/owner-demoted": (
    f: Fixture<Agents.MemberLeftBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.memberLeft(access, ref, "demoted", f.body);
  },
  "POST /tokens/:tokenId/rotate": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CredentialClient.rotateToken(access, ref, arg(f, 0));
  },
  "POST /connector/codes": (
    f: Fixture<Connector.CodeBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return ConnectorClient.createConnectorCode(access, ref, f.body);
  },
  "POST /connector/token": (
    f: Fixture<Connector.TokenBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return ConnectorClient.exchangeConnectorToken(access, ref, f.body);
  },
  "POST /connector/revoke": (
    f: Fixture<Connector.RevokeBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return ConnectorClient.revokeConnectorToken(access, ref, f.body);
  },
  "GET /connector/grants": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return ConnectorClient.listConnectorGrants(access, ref);
  },
  "DELETE /connector/grants/:id": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return ConnectorClient.revokeConnectorGrant(access, ref, arg(f, 0));
  },
  "POST /rate/charge": (
    f: Fixture<
      { readonly meter: Rate.Meter; readonly credential: string },
      unknown
    >,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RateClient.chargeRate(access, ref, f.body.meter, f.body.credential);
  },
  "POST /rate/late": (f: Fixture<Rate.LateCharge, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RateClient.chargeLate(access, ref, f.body);
  },
  "POST /rate/lease": (
    f: Fixture<{ resource: "core" | "graphql"; want: number }, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RateClient.leaseRate(access, ref, f.body);
  },
  "GET /rate": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RateClient.getRate(access, ref);
  },
  "PUT /rate": (f: Fixture<Rate.CapsChange, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RateClient.setRateCaps(access, ref, f.body);
  },
  "GET /caps": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CapsClient.getCaps(access, ref);
  },
  "PUT /caps": (f: Fixture<Caps.Set, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return CapsClient.setCaps(access, ref, f.body);
  },
  "GET /agents/:name": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.resolveAgent(access, ref, arg(f, 0));
  },
  "GET /tree": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.getTree(access, ref);
  },
  "GET /starts": (f: AnyFixture, sent: Sent[]) =>
    AgentsClient.getStarts(account(f, sent), refOf(f)),
  "PUT /starts": (f: Fixture<Agents.StartsBody, unknown>, sent: Sent[]) =>
    AgentsClient.setStarts(account(f, sent), refOf(f), f.body),
  "POST /repositories": (f: Fixture<Given, unknown>, sent: Sent[]) =>
    AgentsClient.giveRepositories(account(f, sent), refOf(f), f.body),
  "POST /agents": (f: Fixture<Agents.CreateBody, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.createAgent(access, ref, f.body);
  },
  "POST /agents/placeholders": (
    f: Fixture<Agents.PlaceholderBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.makePlaceholder(access, ref, f.body);
  },
  "POST /agents/by-admin": (
    f: Fixture<Agents.AdminCreateBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.makeAgentByAdmin(access, ref, f.body);
  },
  "POST /acceptance/agents": (
    f: Fixture<{ readonly name: string }, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.createAcceptanceAgent(access, ref, f.body);
  },
  "GET /agents": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    // ?tree is the same route's tree of them.
    if (params.has("tree"))
      return AgentsClient.agentTree(access, ref, {
        under: num(params, "under"),
        depth: num(params, "depth"),
        after: str(params, "after"),
        limit: num(params, "limit"),
      });
    return AgentsClient.listAgents(access, ref, {
      after: str(params, "after"),
      limit: num(params, "limit"),
      creator: num(params, "creator"),
    });
  },
  "GET /tree/named": (f: AnyFixture, sent: Sent[]) => {
    const params = paramsOf(f);
    return AgentsClient.listNamed(account(f, sent), refOf(f), {
      part: params.get("part") ?? "",
      limit: Number(params.get("limit")),
    });
  },
  "POST /revoke": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.revokeAccount(access, ref);
  },
  "POST /restore": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.restoreAgent(access, ref);
  },
  "POST /retire": (f: Fixture<Agents.RetireBody, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.retireAgent(access, ref, f.body);
  },
  "PUT /creator": (f: Fixture<Agents.CreatorBody, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.setCreator(access, ref, f.body);
  },
  "PUT /agents/listed": (
    f: Fixture<Agents.ListedMark, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.markAgentListed(access, ref, f.body);
  },
  "GET /tree/room": (f: AnyFixture, sent: Sent[]) =>
    AgentsClient.requireRoomBack(account(f, sent), refOf(f)),
  "POST /tree/children": (
    f: Fixture<Agents.ChildBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.addChild(access, ref, f.body);
  },
  "POST /tree/making": (
    f: Fixture<Agents.MakingBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.startMaking(access, ref, f.body);
  },
  "DELETE /tree/making/:id": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.cancelMaking(access, ref, arg(f, 0));
  },
  "POST /tree/rechain": (
    f: Fixture<Agents.RechainBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.rechainAgent(access, ref, f.body);
  },
  "POST /tree/below": (f: Fixture<Agents.BelowBody, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.stoppedBelow(access, ref, f.body);
  },
  "POST /tree/children/:id/reassign": (
    f: Fixture<Agents.ReassignBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.reassignAgent(access, ref, Number(arg(f, 0)), f.body);
  },
  "DELETE /tree/children/:id": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AgentsClient.dropChild(access, ref, arg(f, 0));
  },
  "POST /joins": (f: AnyFixture, sent: Sent[]) =>
    JoinClient.make(account(f, sent), refOf(f)),
  "GET /joins/:id": (f: AnyFixture, sent: Sent[]) =>
    JoinClient.look(account(f, sent), refOf(f), arg(f, 0)),
  "POST /joins/:id/add": (
    f: Fixture<
      { readonly words: string; readonly others: readonly number[] },
      unknown
    >,
    sent: Sent[],
  ) => JoinClient.add(account(f, sent), refOf(f), arg(f, 0), f.body),
  "POST /joins/:id/refuse": (f: AnyFixture, sent: Sent[]) =>
    JoinClient.refuse(account(f, sent), refOf(f), arg(f, 0)),
  "POST /joins/answer": (f: Fixture<Join.AnswerBody, unknown>, sent: Sent[]) =>
    JoinClient.answer(account(f, sent), refOf(f), f.body),
  "POST /joins/:id/said": (
    f: Fixture<{ readonly secret: string; readonly yes: boolean }, unknown>,
    sent: Sent[],
  ) => JoinClient.said(account(f, sent), refOf(f), arg(f, 0), f.body),
  "POST /joins/:id/collect": (
    f: Fixture<{ readonly secret: string }, unknown>,
    sent: Sent[],
  ) => JoinClient.collect(account(f, sent), refOf(f), arg(f, 0), f.body.secret),
  "GET /stands": (f: AnyFixture, sent: Sent[]) =>
    JoinClient.stands(account(f, sent), refOf(f)),
  "GET /runners": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.listRunners(access, ref);
  },
  "GET /runners/:id": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.getRunner(access, ref, arg(f, 0));
  },
  "GET /runners/:id/allowed": (f: AnyFixture, sent: Sent[]) =>
    RunnerClient.listAllowed(account(f, sent), refOf(f), arg(f, 0)),
  "GET /runners/:id/takes/:accountId": (f: AnyFixture, sent: Sent[]) =>
    RunnerClient.takes(
      account(f, sent),
      refOf(f),
      arg(f, 0),
      Number(arg(f, 1)),
    ),
  "PUT /runners/:id/allowed/:accountId": (f: AnyFixture, sent: Sent[]) =>
    RunnerClient.changeAllowed(
      account(f, sent),
      refOf(f),
      arg(f, 0),
      Number(arg(f, 1)),
      "added",
    ),
  "DELETE /runners/:id/allowed/:accountId": (f: AnyFixture, sent: Sent[]) =>
    RunnerClient.changeAllowed(
      account(f, sent),
      refOf(f),
      arg(f, 0),
      Number(arg(f, 1)),
      "removed",
    ),
  "PATCH /runners/:id": (
    f: Fixture<{ readonly name: string }, unknown>,
    sent: Sent[],
  ) =>
    RunnerClient.renameRunner(
      account(f, sent),
      refOf(f),
      arg(f, 0),
      f.body.name,
    ),
  "POST /runners/:id/update": (f: AnyFixture, sent: Sent[]) =>
    RunnerClient.updateRunner(account(f, sent), refOf(f), arg(f, 0)),
  "PUT /runners/:id/keep-updated": (
    f: Fixture<{ on: boolean }, null>,
    sent: Sent[],
  ) =>
    RunnerClient.keepUpdated(account(f, sent), refOf(f), arg(f, 0), f.body.on),
  "DELETE /runners/:id": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.removeRunner(access, ref, arg(f, 0));
  },
  "POST /runners/ended": (
    f: Fixture<Runner.EndBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.ended(access, ref, f.body);
  },
  "POST /runners/adder-gone": (
    f: Fixture<Runner.AdderGoneBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.adderGone(access, ref, f.body);
  },
  "POST /runner/verify": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.verifyRunner(access, ref);
  },
  "POST /runner/leave": (f: AnyFixture, sent: Sent[]) =>
    RunnerClient.leaveRunner(account(f, sent), refOf(f)),
  "POST /runner/next-version": (f: Fixture<Runner.Asks, null>, sent: Sent[]) =>
    RunnerClient.nextVersion(account(f, sent), refOf(f), { ...f.body }),
  "POST /runner/container": (f: AnyFixture, sent: Sent[]) =>
    RunnerClient.verifyContainer(account(f, sent), refOf(f)),
  "POST /codespaces/claim": (
    f: Fixture<CodespacesOps.ClaimBody, unknown>,
    sent: Sent[],
  ) => CodespacesClient.claim(account(f, sent), refOf(f), f.body),
  "POST /runner/start-secrets": (f: AnyFixture, sent: Sent[]) =>
    RunnerClient.startSecrets(account(f, sent), refOf(f)),
  "GET /claude-login": (f: AnyFixture, sent: Sent[]) =>
    ClaudeClient.loginHolding(account(f, sent), refOf(f)),
  "POST /claude-login/standing": (f: AnyFixture, sent: Sent[]) =>
    ClaudeClient.loginStanding(account(f, sent), refOf(f)),
  "GET /claude": (f: AnyFixture, sent: Sent[]) =>
    ClaudeClient.here(account(f, sent), refOf(f)),
  "POST /claude/spend": (f: AnyFixture, sent: Sent[]) =>
    ClaudeClient.spend(account(f, sent), refOf(f)),
  "GET /codespaces": (f: AnyFixture, sent: Sent[]) =>
    CodespaceClient.list(account(f, sent), refOf(f), {
      repoId: null,
      waiting: false,
      after: null,
      limit: 30,
    }),
  "GET /codespaces/use": (f: AnyFixture, sent: Sent[]) =>
    CodespaceClient.mayUse(account(f, sent), refOf(f), 31),
  "GET /codespaces/:name": (f: AnyFixture, sent: Sent[]) =>
    CodespaceClient.get(account(f, sent), refOf(f), arg(f, 0)),
  "POST /codespaces": (f: Fixture<Codespace.Make, unknown>, sent: Sent[]) =>
    CodespaceClient.make(account(f, sent), refOf(f), f.body),
  "PATCH /codespaces/:name": (
    f: Fixture<Codespace.Change, unknown>,
    sent: Sent[],
  ) => CodespaceClient.change(account(f, sent), refOf(f), arg(f, 0), f.body),
  "POST /codespaces/start": (
    f: Fixture<{ readonly names: readonly string[] }, unknown>,
    sent: Sent[],
  ) => CodespaceClient.act(account(f, sent), refOf(f), "start", f.body.names),
  "POST /codespaces/stop": (
    f: Fixture<{ readonly names: readonly string[] }, unknown>,
    sent: Sent[],
  ) => CodespaceClient.act(account(f, sent), refOf(f), "stop", f.body.names),
  "POST /codespaces/delete": (
    f: Fixture<{ readonly names: readonly string[] }, unknown>,
    sent: Sent[],
  ) => CodespaceClient.act(account(f, sent), refOf(f), "delete", f.body.names),
  "POST /codespaces/standing": (
    f: Fixture<
      { readonly names: readonly string[]; readonly on: boolean },
      unknown
    >,
    sent: Sent[],
  ) =>
    CodespaceClient.stand(account(f, sent), refOf(f), f.body.names, f.body.on),
  "POST /codespaces/told": (
    f: Fixture<Inbound.RunnerCodespaceMessage, unknown>,
    sent: Sent[],
  ) => CodespaceClient.told(account(f, sent), refOf(f), f.body),
  "POST /codespaces/credential": (f: AnyFixture, sent: Sent[]) =>
    CodespaceClient.credential(account(f, sent), refOf(f)),
  "POST /codespaces/keep/:id": (
    f: Fixture<Codespace.KeepAnswer, unknown>,
    sent: Sent[],
  ) => CodespaceClient.kept(account(f, sent), refOf(f), arg(f, 0), f.body),
  "POST /codespaces/machine": (
    f: Fixture<{ readonly codespace: string }, unknown>,
    sent: Sent[],
  ) =>
    CodespaceClient.verifyMachine(account(f, sent), refOf(f), f.body.codespace),
  "POST /codespaces/start-secrets": (
    f: Fixture<{ readonly codespace: string }, unknown>,
    sent: Sent[],
  ) =>
    CodespaceClient.startSecrets(account(f, sent), refOf(f), f.body.codespace),
  "POST /codespaces/agent-secrets": (
    f: Fixture<
      {
        readonly codespace: string;
        readonly agentId: number;
        readonly session: string;
      },
      unknown
    >,
    sent: Sent[],
  ) =>
    CodespaceClient.agentSecrets(
      account(f, sent),
      refOf(f),
      f.body.codespace,
      f.body,
    ),
  "POST /codespaces/org-secrets": (
    f: Fixture<
      { readonly codespace: string; readonly names: readonly string[] },
      unknown
    >,
    sent: Sent[],
  ) =>
    CodespaceClient.giveOrgSecrets(
      account(f, sent),
      refOf(f),
      f.body.codespace,
      f.body.names,
    ),
  "POST /codespaces/tunnel": (f: AnyFixture, sent: Sent[]) =>
    CodespaceClient.tunnel(
      account(f, sent),
      refOf(f),
      "harbor-0123456789abcdef",
      "ght1.x.y",
      false,
    ),
  "GET /codespaces/relay": (f: AnyFixture, sent: Sent[]) =>
    CodespaceClient.relay(
      machineAccount(f, sent),
      refOf(f),
      "harbor-0123456789abcdef",
      "ght1.x.y",
    ),
  "POST /codespaces/save": (
    f: Fixture<{ readonly codespace: string; readonly agent: string }, unknown>,
    sent: Sent[],
  ) => CodespaceClient.saveCredential(account(f, sent), refOf(f), f.body),
  "GET /codespaces/downloads": (f: AnyFixture, sent: Sent[]) =>
    CodespaceClient.listDownloads(account(f, sent), refOf(f)),
  "GET /codespaces/downloads/:id": (f: AnyFixture, sent: Sent[]) =>
    CodespaceClient.openDownload(
      machineAccount(f, sent),
      refOf(f),
      Number(arg(f, 0)),
    ),
  "DELETE /codespaces/downloads/:id": (f: AnyFixture, sent: Sent[]) =>
    CodespaceClient.removeDownload(
      account(f, sent),
      refOf(f),
      Number(arg(f, 0)),
    ),
  "GET /codespaces/held/:id": (f: AnyFixture, sent: Sent[]) =>
    CodespaceClient.heldIn(account(f, sent), refOf(f), arg(f, 0)),
  "POST /codespaces/owner-stop": (f: AnyFixture, sent: Sent[]) =>
    CodespaceClient.ownerStop(account(f, sent), refOf(f)),
  "POST /codespaces/opened": (f: AnyFixture, sent: Sent[]) =>
    CodespaceClient.opened(account(f, sent), refOf(f)),
  "POST /codespaces/:id/look": (f: AnyFixture, sent: Sent[]) =>
    CodespaceClient.look(account(f, sent), refOf(f), arg(f, 0)),
  "GET /places/:agentId": (f: AnyFixture, sent: Sent[]) =>
    PlaceClient.get(account(f, sent), refOf(f), Number(arg(f, 0))),
  "PUT /places/:agentId": (
    f: Fixture<Place.Choice | null, unknown>,
    sent: Sent[],
  ) => PlaceClient.set(account(f, sent), refOf(f), Number(arg(f, 0)), f.body),
  "GET /waiting-starts": (f: AnyFixture, sent: Sent[]) =>
    WaitingStartClient.list(account(f, sent), refOf(f)),
  "GET /waiting-starts/told": (f: AnyFixture, sent: Sent[]) =>
    WaitingStartClient.told(account(f, sent), refOf(f)),
  "DELETE /waiting-starts/:agentId": (f: AnyFixture, sent: Sent[]) =>
    WaitingStartClient.end(
      account(f, sent),
      refOf(f),
      Number(arg(f, 0).split("?")[0]),
      "m1",
      5,
    ),
  "GET /proposals": (f: AnyFixture, sent: Sent[]) =>
    ProposalClient.unfinishedProposals(account(f, sent), refOf(f)),
  "POST /proposals": (f: Fixture<Proposal.Ask, unknown>, sent: Sent[]) =>
    ProposalClient.createProposal(account(f, sent), refOf(f), f.body),
  "GET /proposals/:id": (f: AnyFixture, sent: Sent[]) =>
    ProposalClient.getProposal(account(f, sent), refOf(f), arg(f, 0)),
  "PUT /proposals/:id": (
    f: Fixture<Proposal.ChangeBody, unknown>,
    sent: Sent[],
  ) =>
    ProposalClient.changeProposal(
      account(f, sent),
      refOf(f),
      arg(f, 0),
      f.body,
    ),
  "DELETE /proposals/:id": (f: AnyFixture, sent: Sent[]) =>
    ProposalClient.giveUpProposal(account(f, sent), refOf(f), arg(f, 0)),
  "PUT /proposals/:id/plan": (
    f: Fixture<Proposal.PressBody, unknown>,
    sent: Sent[],
  ) =>
    ProposalClient.pressProposal(account(f, sent), refOf(f), arg(f, 0), f.body),
  "POST /proposals/lead": (
    f: Fixture<Proposal.LeadBody, unknown>,
    sent: Sent[],
  ) => ProposalClient.makeLead(account(f, sent), refOf(f), f.body),
  "POST /session/program": (
    f: Fixture<Session.ProgramStart, unknown>,
    sent: Sent[],
  ) => SessionClient.startByProgram(account(f, sent), refOf(f), f.body),
  "POST /runners/pick": (
    f: Fixture<Runner.PickBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return RunnerClient.pickRunner(access, ref, f.body);
  },
  "POST /session": (f: Fixture<Session.StartBody, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.startSession(access, ref, f.body);
  },
  "PUT /stop": (
    f: Fixture<{ readonly why: string | null }, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.stopAgent(access, ref, f.body);
  },
  "DELETE /stop": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.liftStop(access, ref);
  },
  "DELETE /session": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.stopSession(access, ref);
  },
  "GET /goal": (f: AnyFixture, sent: Sent[]) =>
    GoalClient.getGoal(account(f, sent), refOf(f)),
  "PUT /goal": (f: Fixture<Goal.SetBody, unknown>, sent: Sent[]) =>
    GoalClient.setGoal(account(f, sent), refOf(f), f.body),
  "GET /goal/opens": (f: AnyFixture, sent: Sent[]) =>
    GoalClient.goalOpens(account(f, sent), refOf(f), "mona/site"),
  "GET /goal/history": (f: AnyFixture, sent: Sent[]) =>
    GoalClient.goalHistory(account(f, sent), refOf(f), {
      before: null,
      limit: null,
    }),
  "GET /goal/told": (f: AnyFixture, sent: Sent[]) =>
    GoalClient.goalsTold(account(f, sent), refOf(f), "GET"),
  "POST /goal/told": (f: AnyFixture, sent: Sent[]) =>
    GoalClient.goalsTold(account(f, sent), refOf(f), "POST"),
  "POST /goal/claim": (f: Fixture<Goal.ClaimBody, unknown>, sent: Sent[]) =>
    GoalClient.claimGoal(account(f, sent), refOf(f), f.body),
  "POST /goal/turn": (f: Fixture<Goal.TurnBody, unknown>, sent: Sent[]) =>
    GoalClient.endTurn(account(f, sent), refOf(f), f.body),
  "POST /goal/rest": (f: Fixture<Goal.RestBody, unknown>, sent: Sent[]) =>
    GoalClient.restOnGoal(account(f, sent), refOf(f), f.body),
  "POST /goal/asked": (f: Fixture<Goal.AskedBody, unknown>, sent: Sent[]) =>
    GoalClient.askedOnGoal(account(f, sent), refOf(f), f.body),
  "POST /goal/answered": (
    f: Fixture<Goal.AnsweredBody, unknown>,
    sent: Sent[],
  ) => GoalClient.answeredOnGoal(account(f, sent), refOf(f), f.body),
  "GET /goal/awaits": (f: AnyFixture, sent: Sent[]) =>
    GoalClient.awaits(account(f, sent), refOf(f), 2 ** 40 + 9),
  "POST /goal/pull": (f: Fixture<Goal.PullBody, unknown>, sent: Sent[]) =>
    GoalClient.pullOnGoal(account(f, sent), refOf(f), f.body),
  "GET /questions": (f: AnyFixture, sent: Sent[]) =>
    QuestionClient.listQuestions(account(f, sent), refOf(f)),
  "POST /questions": (f: Fixture<Question.OpenBody, unknown>, sent: Sent[]) =>
    QuestionClient.openQuestion(account(f, sent), refOf(f), f.body),
  "GET /questions/allowed": (f: AnyFixture, sent: Sent[]) =>
    QuestionClient.listAllowed(account(f, sent), refOf(f)),
  "POST /questions/use": (
    f: Fixture<Question.UseBody, unknown>,
    sent: Sent[],
  ) => QuestionClient.useYes(account(f, sent), refOf(f), f.body),
  "POST /questions/:id/answer": (
    f: Fixture<Question.AnswerBody, unknown>,
    sent: Sent[],
  ) =>
    QuestionClient.answerQuestion(
      account(f, sent),
      refOf(f),
      arg(f, 0),
      f.body,
    ),
  "POST /questions/:id/take": (
    f: Fixture<Question.From, unknown>,
    sent: Sent[],
  ) => QuestionClient.takeAnswer(account(f, sent), refOf(f), arg(f, 0), f.body),
  "POST /questions/:id/over": (
    f: Fixture<Question.OverBody, unknown>,
    sent: Sent[],
  ) =>
    QuestionClient.endQuestion(account(f, sent), refOf(f), arg(f, 0), f.body),
  "PUT /timers": (f: Fixture<Timer.SyncBody, unknown>, sent: Sent[]) =>
    TimerClient.syncTimers(account(f, sent), refOf(f), f.body),
  "POST /goal/calls": (f: Fixture<Goal.CallBody, unknown>, sent: Sent[]) =>
    GoalClient.callGoal(account(f, sent), refOf(f), f.body),
  "PUT /session/goal": (
    f: Fixture<Session.GoalBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.setSessionGoal(access, ref, f.body);
  },
  "PUT /session/model": (
    f: Fixture<Session.ModelBody, unknown>,
    sent: Sent[],
  ) => SessionClient.setSessionModel(account(f, sent), refOf(f), f.body),
  "GET /session/model": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.getSessionModel(account(f, sent), refOf(f)),
  "GET /session/runs-on": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.getRunsOn(account(f, sent), refOf(f)),
  "GET /session/ran": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.getLastRan(account(f, sent), refOf(f)),
  "PUT /session/role": (
    f: Fixture<Session.RoleBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.setSessionRole(access, ref, f.body);
  },
  // A machine call passes its Request on as it came, and its answer back as it is (a WebSocket's too).
  "GET /codespaces/:name/machine/:op": (f: AnyFixture, sent: Sent[]) =>
    CodespaceClient.machine(
      machineAccount(f, sent),
      refOf(f),
      arg(f, 0),
      arg(f, 1),
      new Request("https://web" + f.path),
      null,
    ),
  "PUT /codespaces/:name/machine/:op": (f: AnyFixture, sent: Sent[]) =>
    CodespaceClient.machine(
      machineAccount(f, sent),
      refOf(f),
      arg(f, 0),
      arg(f, 1),
      new Request("https://web" + f.path, { method: "PUT", body: "x" }),
      null,
    ),
  "GET /machine/:op": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.machine(
      machineAccount(f, sent),
      refOf(f),
      arg(f, 0),
      new Request("https://web" + f.path),
      null,
    ),
  "PUT /machine/:op": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.machine(
      machineAccount(f, sent),
      refOf(f),
      "file",
      new Request("https://web" + f.path, { method: "PUT", body: "x" }),
      null,
    ),
  "POST /machine/wake": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.wakeMachine(account(f, sent), refOf(f)),
  "GET /codespace": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.getCodespace(account(f, sent), refOf(f)),
  "GET /codespace/relay": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.codespaceRelay(machineAccount(f, sent), refOf(f), "ght1.x.y"),
  "POST /codespace/tunnel": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.codespaceTunnel(account(f, sent), refOf(f), "ght1.x.y"),
  "POST /codespace/start": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.codespaceAct(account(f, sent), refOf(f), "start"),
  "POST /codespace/stop": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.codespaceAct(account(f, sent), refOf(f), "stop"),
  "POST /session/wake": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.wakeSession(access, ref);
  },
  "GET /session": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.getSession(access, ref);
  },
  "POST /session/machine": (
    f: Fixture<Machine.BeginBody, unknown>,
    sent: Sent[],
  ) => MachineClient.beginOnMachine(account(f, sent), refOf(f), f.body),
  "POST /session/machine/back": (
    f: Fixture<Machine.BackBody, unknown>,
    sent: Sent[],
  ) => MachineClient.backOnMachine(account(f, sent), refOf(f), f.body),
  "POST /session/machine/end": (
    f: Fixture<Machine.EndBody, unknown>,
    sent: Sent[],
  ) => MachineClient.endOnMachine(account(f, sent), refOf(f), f.body),
  "POST /machines/ask": (f: Fixture<Machine.AskBody, unknown>, sent: Sent[]) =>
    MachineClient.askMachine(account(f, sent), refOf(f), f.body),
  "GET /machine-choices": (f: AnyFixture, sent: Sent[]) =>
    MachineClient.listChoices(account(f, sent), refOf(f)),
  "PUT /machine-choices/:id": (
    f: Fixture<Machine.ChoiceBody, unknown>,
    sent: Sent[],
  ) =>
    MachineClient.setChoice(
      account(f, sent),
      refOf(f),
      decodeURIComponent(f.path.slice("/machine-choices/".length)),
      f.body,
    ),
  "GET /machines": (f: AnyFixture, sent: Sent[]) =>
    MachineClient.listMachines(account(f, sent), refOf(f)),
  "PATCH /machines/:id": (
    f: Fixture<{ readonly name: string }, unknown>,
    sent: Sent[],
  ) =>
    MachineClient.renameMachine(
      account(f, sent),
      refOf(f),
      decodeURIComponent(f.path.slice("/machines/".length)),
      f.body.name,
    ),
  "DELETE /machines/:id": (f: AnyFixture, sent: Sent[]) =>
    MachineClient.removeMachine(
      account(f, sent),
      refOf(f),
      decodeURIComponent(f.path.slice("/machines/".length)),
    ),
  "PUT /machines/:id": (
    f: Fixture<Machine.AnswerBody, unknown>,
    sent: Sent[],
  ) =>
    MachineClient.answerMachine(
      account(f, sent),
      refOf(f),
      decodeURIComponent(f.path.slice("/machines/".length)),
      f.body,
    ),
  "GET /session/reach": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.getReach(access, ref);
  },
  "GET /session/apps": (f: AnyFixture, sent: Sent[]) =>
    SessionAppsClient.get(account(f, sent), refOf(f)),
  "PUT /session/:id/apps": (f: AnyFixture, sent: Sent[]) =>
    SessionAppsClient.put(
      account(f, sent),
      refOf(f),
      arg(f, 0),
      new Uint8Array(),
    ),
  "GET /session/:id": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.getSessionById(
      access,
      ref,
      decodeURIComponent(f.path.slice("/session/".length)),
    );
  },
  "GET /session/list": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return SessionClient.listSessions(access, ref, {
      before: num(params, "before"),
      limit: num(params, "limit"),
    });
  },
  "GET /session/token": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return SessionClient.getSessionToken(access, ref, {
      session: str1(params, "session"),
    });
  },
  "GET /session/ends": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.getEnds(account(f, sent), refOf(f)),
  "GET /deletion": (f: AnyFixture, sent: Sent[]) =>
    DeletionClient.getDeletion(account(f, sent), refOf(f)),
  "PUT /deletion": (f: AnyFixture, sent: Sent[]) =>
    DeletionClient.deleteOrg(account(f, sent), refOf(f)),
  "GET /left": (f: AnyFixture, sent: Sent[]) =>
    LeftClient.view(account(f, sent), refOf(f)),
  "GET /left/:id": (f: AnyFixture, sent: Sent[]) =>
    LeftClient.open(machineAccount(f, sent), refOf(f), Number(arg(f, 0))),
  "DELETE /left/:id": (f: AnyFixture, sent: Sent[]) =>
    LeftClient.remove(account(f, sent), refOf(f), Number(arg(f, 0))),
  "POST /left/reads": (f: Fixture<Left.ReadsBody, unknown>, sent: Sent[]) =>
    LeftClient.reads(account(f, sent), refOf(f), f.body),
  "POST /left/notices": (f: Fixture<Left.Notice, unknown>, sent: Sent[]) =>
    LeftClient.notice(account(f, sent), refOf(f), f.body),
  "DELETE /deletion": (f: AnyFixture, sent: Sent[]) =>
    DeletionClient.restoreOrg(account(f, sent), refOf(f)),
  "PUT /agents-stopped": (f: AnyFixture, sent: Sent[]) =>
    DeletionClient.stopAgents(account(f, sent), refOf(f)),
  "PUT /org-stopped": (
    f: Fixture<{ readonly org: string }, unknown>,
    sent: Sent[],
  ) => DeletionClient.agentStopped(account(f, sent), refOf(f), f.body),
  "PUT /org-deleted": (
    f: Fixture<{ readonly org: string; readonly at: number }, unknown>,
    sent: Sent[],
  ) => DeletionClient.agentDeleted(account(f, sent), refOf(f), f.body),
  "PUT /org-removed": (
    f: Fixture<
      { readonly at: number; readonly machine: string | null },
      unknown
    >,
    sent: Sent[],
  ) => DeletionClient.agentRemoved(account(f, sent), refOf(f), f.body),
  "DELETE /org-deleted": (f: AnyFixture, sent: Sent[]) =>
    DeletionClient.agentRestored(account(f, sent), refOf(f), { sure: true }),
  "PUT /stop/tree": (
    f: Fixture<{ readonly why: string | null }, unknown>,
    sent: Sent[],
  ) => WalkClient.stopAll(account(f, sent), refOf(f), f.body),
  "DELETE /stop/tree": (f: AnyFixture, sent: Sent[]) =>
    WalkClient.startAll(account(f, sent), refOf(f)),
  "GET /stop/tree": (f: AnyFixture, sent: Sent[]) => {
    const params = paramsOf(f);
    return WalkClient.getAll(account(f, sent), refOf(f), {
      which: str1(params, "which") === "all" ? "all" : "open",
      after: Number(str1(params, "after")),
    });
  },
  "POST /stop/tree": (f: Fixture<Walk.ReachBody, unknown>, sent: Sent[]) =>
    WalkClient.reach(account(f, sent), refOf(f), f.body),
  "POST /stop/tree/lift": (f: Fixture<Walk.LiftBody, unknown>, sent: Sent[]) =>
    WalkClient.lift(account(f, sent), refOf(f), f.body),
  "POST /stop/told": (f: Fixture<Walk.ToldBody, unknown>, sent: Sent[]) =>
    WalkClient.told(account(f, sent), refOf(f), f.body),
  "GET /stop/standing": (f: AnyFixture, sent: Sent[]) =>
    StopClient.keyStanding(account(f, sent), refOf(f)),
  "POST /session/limited": (
    f: Fixture<{ readonly endsAt: number }, unknown>,
    sent: Sent[],
  ) => SessionClient.machineLimited(account(f, sent), refOf(f), f.body),
  "GET /session/start-of": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.getStartOf(account(f, sent), refOf(f)),
  "POST /session/moved": (
    f: Fixture<Session.MovedBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.sessionMoved(access, ref, f.body);
  },
  "POST /runner/link": (
    f: Fixture<Inbound.RunnerLinkMessage, unknown>,
    sent: Sent[],
  ) => RunnerClient.linkRunner(account(f, sent), refOf(f), f.body),
  "POST /runner/said": (
    f: Fixture<Inbound.RunnerSaidMessage, unknown>,
    sent: Sent[],
  ) => RunnerClient.runnerSaid(account(f, sent), refOf(f), f.body),
  "POST /session/removed": (
    f: Fixture<Inbound.RunnerRemovedMessage, unknown>,
    sent: Sent[],
  ) => SessionClient.runnerRemoved(account(f, sent), refOf(f), f.body),
  "POST /session/back": (
    f: Fixture<Inbound.RunnerBackMessage, unknown>,
    sent: Sent[],
  ) => SessionClient.runnerBack(account(f, sent), refOf(f), f.body),
  "POST /session/stands": (
    f: Fixture<Inbound.RunnerStandsMessage, unknown>,
    sent: Sent[],
  ) => SessionClient.runnerStands(account(f, sent), refOf(f), f.body),
  "POST /session/repo-stands": (
    f: Fixture<Inbound.RepoStandsMessage, unknown>,
    sent: Sent[],
  ) => RepoStandsClient.tell(account(f, sent), refOf(f), f.body),
  "POST /session/claude-saved": (
    f: Fixture<Inbound.ClaudeSavedMessage, unknown>,
    sent: Sent[],
  ) => SessionClient.claudeSaved(account(f, sent), refOf(f), f.body),
  "POST /session/limit-passed": (
    f: Fixture<Inbound.LimitPassedMessage, unknown>,
    sent: Sent[],
  ) => SessionClient.limitPassed(account(f, sent), refOf(f), f.body),
  "POST /session/key-given": (
    f: Fixture<Inbound.KeyGivenMessage, unknown>,
    sent: Sent[],
  ) => SessionClient.keyGiven(account(f, sent), refOf(f), f.body),
  "POST /session/key-declined": (
    f: Fixture<Inbound.KeyDeclinedMessage, unknown>,
    sent: Sent[],
  ) => SessionClient.keyDeclined(account(f, sent), refOf(f), f.body),
  "POST /session/runner-key": (
    f: Fixture<Inbound.RunnerKeyMessage, unknown>,
    sent: Sent[],
  ) => SessionClient.runnerKey(account(f, sent), refOf(f), f.body),
  "POST /remove": (
    f: Fixture<{ readonly path: string }, unknown>,
    sent: Sent[],
  ) => SessionClient.removeFolder(account(f, sent), refOf(f), f.body),
  "POST /session/disk": (
    f: Fixture<Inbound.RunnerDiskMessage, unknown>,
    sent: Sent[],
  ) => SessionClient.runnerDisk(account(f, sent), refOf(f), f.body),
  "POST /session/codespace": (
    f: Fixture<Inbound.RunnerMachineMessage, unknown>,
    sent: Sent[],
  ) => SessionClient.runnerMachine(account(f, sent), refOf(f), f.body),
  "POST /session/wake-check": (
    f: Fixture<Session.WakeCheckBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.wakeCheck(access, ref, f.body);
  },
  "POST /session/mod": (
    f: Fixture<Inbound.ModStartMessage, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.startByMod(access, ref, f.body);
  },
  "POST /session/covered": (
    f: Fixture<Session.CoveredBody, unknown>,
    sent: Sent[],
  ) => SessionClient.covered(account(f, sent), refOf(f), f.body),
  "POST /session/assign": (
    f: Fixture<Inbound.AssignStartMessage, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.startByAssign(access, ref, f.body);
  },
  "POST /session/asked": (
    f: Fixture<Inbound.AskedStartMessage, unknown>,
    sent: Sent[],
  ) => SessionClient.startAsked(account(f, sent), refOf(f), f.body),
  "POST /session/first": (
    f: Fixture<Inbound.MessageStartMessage, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.startByMessage(access, ref, f.body);
  },
  "POST /session/heard": (
    f: Fixture<Session.HeardBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.sessionHeard(access, ref, f.body);
  },
  "PUT /session/machine-ask": (
    f: Fixture<Session.MachineAskBody, unknown>,
    sent: Sent[],
  ) => SessionClient.setMachineAsk(account(f, sent), refOf(f), f.body.ask),
  "PUT /session/listed": (
    f: Fixture<Session.ListedBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.putSessionListed(access, ref, f.body);
  },
  "POST /session/usage": (
    f: Fixture<Session.UsageBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.reportUsage(access, ref, f.body);
  },
  "POST /usage/claude": (
    f: Fixture<Readonly<Record<string, unknown>>, unknown>,
    sent: Sent[],
  ) => SessionClient.claudeUsed(account(f, sent), refOf(f), f.body),
  "GET /usage/goals": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return SessionClient.getUsageGoals(access, ref, {
      limit: num(params, "limit"),
    });
  },
  "GET /usage/days": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.getUsageDays(access, ref, {
      days: num(paramsOf(f), "days"),
    });
  },
  "GET /answers": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const [session = "", delivery = ""] = (paramsOf(f).get("of") ?? "").split(
      ".",
    );
    return SessionClient.getAnswers(access, refOf(f), [{ session, delivery }]);
  },
  "GET /transcripts/:session": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return SessionClient.getTranscript(access, ref, arg(f, 0), {
      from: num1(params, "from"),
    });
  },
  "GET /transcripts/:session/whole": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.getWholeTranscript(access, ref, arg(f, 0));
  },
  "DELETE /transcripts/:session": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.deleteTranscript(access, ref, arg(f, 0));
  },
  "PUT /transcripts/:session": (
    f: Fixture<Session.TranscriptCheckBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return SessionClient.checkTranscript(access, ref, arg(f, 0), f.body);
  },
  "POST /transcripts/:session": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return SessionClient.appendTranscript(
      access,
      ref,
      arg(f, 0),
      new Uint8Array(),
      { start: num1(params, "start"), final: params.get("final") === "true" },
    );
  },
  "GET /transcripts/:session/changes": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.getChanges(account(f, sent), refOf(f), arg(f, 0)),
  "PUT /transcripts/:session/changes": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.putChanges(
      account(f, sent),
      refOf(f),
      arg(f, 0),
      new Uint8Array(),
    ),
  "GET /transcripts/:session/pictures/:sha256": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.getPicture(account(f, sent), refOf(f), arg(f, 0), arg(f, 1)),
  "PUT /transcripts/:session/pictures/:sha256": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.putPicture(
      account(f, sent),
      refOf(f),
      arg(f, 0),
      arg(f, 1),
      new Uint8Array(),
    ),
  "GET /transcripts/:session/subagents/:call": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.getSubagent(account(f, sent), refOf(f), arg(f, 0), arg(f, 1)),
  "PUT /transcripts/:session/subagents/:call": (f: AnyFixture, sent: Sent[]) =>
    SessionClient.putSubagent(
      account(f, sent),
      refOf(f),
      arg(f, 0),
      arg(f, 1),
      "finished",
      new Uint8Array(),
    ),
  "GET /budget": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return BudgetClient.getBudget(access, ref, {
      before: num(params, "before"),
      limit: num(params, "limit"),
    });
  },
  "GET /budget/reader": (f: AnyFixture, sent: Sent[]) =>
    BudgetClient.getReader(account(f, sent), refOf(f)),
  "GET /budget/readers": (f: AnyFixture, sent: Sent[]) =>
    BudgetClient.getReaders(
      account(f, sent),
      refOf(f),
      (paramsOf(f).get("ids") ?? "").split(",").map(Number),
    ),
  "GET /budget/spare": (f: AnyFixture, sent: Sent[]) =>
    BudgetClient.getSpare(account(f, sent), refOf(f)),
  "GET /budget/above": (f: AnyFixture, sent: Sent[]) =>
    BudgetClient.getAbove(account(f, sent), refOf(f)),
  "PUT /budget/children/:id": (
    f: Fixture<Budget.AllotBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return BudgetClient.allotBudget(access, ref, arg(f, 0), f.body);
  },
  "POST /budget/fund": (f: Fixture<Budget.FundBody, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return BudgetClient.fundBudget(access, ref, f.body);
  },
  "POST /budget/ask": (
    f: Fixture<Budget.AskBody, Budget.Asked>,
    sent: Sent[],
  ) => BudgetClient.ask(account(f, sent), refOf(f), f.body),
  "POST /budget/below/ask": (
    f: Fixture<Budget.BelowBody, Budget.BelowAnswer>,
    sent: Sent[],
  ) => BudgetClient.askBelow(account(f, sent), refOf(f), f.body),
  "POST /budget/below/spend": (
    f: Fixture<Budget.BelowSpendBody, Budget.BelowSpendAnswer>,
    sent: Sent[],
  ) => BudgetClient.spendBelow(account(f, sent), refOf(f), f.body),
  "GET /budget/used": (f: AnyFixture, sent: Sent[]) => {
    const params = paramsOf(f);
    return BudgetClient.getUsed(account(f, sent), refOf(f), {
      agentId: num1(params, "agentId"),
      by: "day",
      since: params.get("since"),
      sessions: params.get("sessions"),
    });
  },
  "POST /budget/fundable": (
    f: Fixture<Budget.FundableBody, Budget.Fundable>,
    sent: Sent[],
  ) => BudgetClient.fundable(account(f, sent), refOf(f), f.body),
  "POST /budget/give": (
    f: Fixture<Budget.GiveBody, Budget.Given>,
    sent: Sent[],
  ) => BudgetClient.give(account(f, sent), refOf(f), f.body),
  "POST /budget/land": (
    f: Fixture<Budget.LandBody, Budget.Landed>,
    sent: Sent[],
  ) => BudgetClient.land(account(f, sent), refOf(f), f.body),
  "PUT /budget": (
    f: Fixture<Budget.SetBody, Budget.SetAnswer>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return BudgetClient.setBudget(access, ref, f.body);
  },
  "POST /budget/above": (f: Fixture<Budget.AboveBody, null>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return BudgetClient.raisedAbove(access, ref, f.body);
  },
  "POST /budget/gather": (f: Fixture<Gather.TakeBody, unknown>, sent: Sent[]) =>
    BudgetClient.gather(account(f, sent), refOf(f), f.body),
  "POST /budget/gathered": (f: Fixture<Gather.ToldBody, null>, sent: Sent[]) =>
    BudgetClient.gathered(account(f, sent), refOf(f), f.body),
  "GET /plan/usage": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.getPlanUsage(access, ref);
  },
  "GET /machines/limit": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.getMachineLimit(access, ref);
  },
  "PUT /plan": (f: Fixture<Plan.Change, unknown>, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.setPlan(access, ref, f.body);
  },
  "GET /billing": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.getBilling(access, ref);
  },
  "POST /audit/sign-ins": (
    f: Fixture<AuditSignIns.SignInChangesBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return AuditClient.postSignInChanges(access, ref, f.body);
  },
  "POST /billing/checkout": (
    f: Fixture<Plan.BillingCheckoutBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.startCheckout(access, ref, f.body);
  },
  "POST /billing/portal": (
    f: Fixture<Plan.BillingPortalBody, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.openBillingPortal(access, ref, f.body);
  },
  "POST /billing/stripe": (
    f: Fixture<Plan.BillingEventPointer, unknown>,
    sent: Sent[],
  ) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.acceptStripeEvent(access, ref, f.body);
  },
  "GET /page": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return PageClient.getPage(access, ref, {
      sessions: num1(params, "sessions"),
      ledger: num1(params, "ledger"),
      tokens: params.get("tokens") === "1",
      spentSince: num1(params, "spent_since"),
    });
  },
  "GET /notice": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    return PlanClient.getNotice(access, ref);
  },
  "GET /notices": (f: AnyFixture, sent: Sent[]) => {
    const access = account(f, sent);
    const ref = refOf(f);
    const params = paramsOf(f);
    return PlanClient.listNotices(access, ref, {
      before: num(params, "before"),
      limit: num(params, "limit"),
    });
  },
  "POST /service/join": (f: Fixture<Join.AnswerBody, unknown>, sent: Sent[]) =>
    JoinClient.serviceJoin(service(f, sent), f.body),
  "POST /service/rate/charge": (
    f: Fixture<
      { readonly meter: Rate.Meter; readonly credential: string },
      unknown
    >,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.chargeSeal(access, f.body);
  },
  "POST /service/credential/leaked": (
    f: Fixture<Credential.LeakedBody, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.endLeaked(access, f.body);
  },
  "POST /service/credentials/verify": (
    f: Fixture<Credential.ServiceVerifyBody, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.verifyCredential(access, f.body);
  },
  "POST /service/acceptance/agents": (
    f: Fixture<Service.AcceptanceAgentBody, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.createAcceptanceAgent(access, f.body);
  },
  "GET /service/signin/info": (f: AnyFixture, sent: Sent[]) => {
    const access = service(f, sent);
    return ServiceClient.getSignInInfo(access);
  },
  "GET /service/signin/settings": (f: AnyFixture, sent: Sent[]) => {
    const access = service(f, sent);
    return ServiceClient.getSignInSettings(access);
  },
  "PUT /service/signin/settings": (
    f: Fixture<Service.SignInPolicyChange, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.setSignInPolicy(access, f.body);
  },
  "PUT /service/signin/instance": (
    f: Fixture<Service.InstanceName, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.setInstanceName(access, f.body);
  },
  "POST /service/github/page": (
    f: Fixture<AsTheApp.Page, unknown>,
    sent: Sent[],
  ) => AsTheApp.getPage(streamService(f, sent), f.body),
  "GET /service/version": (f: AnyFixture, sent: Sent[]) => {
    const access = service(f, sent);
    return ServiceClient.getVersion(access);
  },
  "GET /service/stuck": (f: AnyFixture, sent: Sent[]) =>
    ServiceClient.getStuck(service(f, sent)),
  "PUT /service/version": (
    f: Fixture<Service.InstanceVersionChange, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.setVersionReading(access, f.body);
  },
  "POST /service/signin/invites": (
    f: Fixture<Service.InviteBody, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.createInvite(access, f.body);
  },
  "DELETE /service/signin/invites/:email": (f: AnyFixture, sent: Sent[]) => {
    const access = service(f, sent);
    return ServiceClient.deleteInvite(access, arg(f, 0));
  },
  "POST /service/signin/links": (
    f: Fixture<Service.SignInLinkBody, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.createSignInLink(access, f.body);
  },
  "DELETE /service/signin/links/:login": (f: AnyFixture, sent: Sent[]) => {
    const access = service(f, sent);
    return ServiceClient.deleteSignInLink(access, arg(f, 0));
  },
  "GET /service/site-admin": (f: AnyFixture, sent: Sent[]) => {
    const access = service(f, sent);
    return ServiceClient.checkSiteAdmin(access);
  },
  "GET /service/signin/accounts/:login/identities": (
    f: AnyFixture,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.listIdentitiesOf(access, arg(f, 0));
  },
  "GET /service/signin/identities": (f: AnyFixture, sent: Sent[]) => {
    const access = service(f, sent);
    return ServiceClient.listIdentities(access);
  },
  "POST /service/signin/identities/:provider/:subject/keep": (
    f: AnyFixture,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.keepIdentity(access, arg(f, 0), arg(f, 1));
  },
  "DELETE /service/signin/identities/:provider/:subject": (
    f: AnyFixture,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.unlinkIdentity(access, arg(f, 0), arg(f, 1));
  },
  "POST /service/accounts": (
    f: Fixture<Service.AccountCreateBody, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.registerAccount(access, f.body);
  },
  "GET /service/oauth/request": (f: AnyFixture, sent: Sent[]) => {
    const access = service(f, sent);
    const params = paramsOf(f);
    return ServiceClient.getOAuthRequest(access, { req: str1(params, "req") });
  },
  "POST /service/oauth/consent": (
    f: Fixture<Service.OAuthConsent, unknown>,
    sent: Sent[],
  ) => {
    const access = service(f, sent);
    return ServiceClient.consentOAuth(access, f.body);
  },
  "GET /service/connections": (f: AnyFixture, sent: Sent[]) => {
    const access = service(f, sent);
    return ServiceClient.listConnections(access);
  },
  "DELETE /service/connections/:id": (f: AnyFixture, sent: Sent[]) => {
    const access = service(f, sent);
    return ServiceClient.disconnect(access, arg(f, 0));
  },
} satisfies Readonly<
  Record<string, (f: never, sent: Sent[]) => Promise<unknown>>
>;

export { CALLS };
