// Typed calls to the proposal aspect, at a person's own object, each one subrequest.
import type * as Account from "../account/account.ts";
import * as Client from "../client.ts";
import type * as Proposal from "./proposal.ts";

const at = (id: string): string => "/proposals/" + Client.segment(id);

/** `POST /proposals`: something to start, for its person to look at and press. */
async function createProposal(
  access: Client.AccountAccess,
  person: Account.Ref,
  ask: Proposal.Ask,
): Promise<Proposal.View> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    "/proposals",
    { json: ask },
  );
  return response.json<Proposal.View>();
}

/** `GET /proposals/:id`: one, and how far its start got. */
async function getProposal(
  access: Client.AccountAccess,
  person: Account.Ref,
  id: string,
): Promise<Proposal.View> {
  const response = await Client.callAccount(
    access,
    person,
    "GET",
    at(id),
    null,
  );
  return response.json<Proposal.View>();
}

/** `GET /proposals`: starts pressed and never finished, newest first. */
async function unfinishedProposals(
  access: Client.AccountAccess,
  person: Account.Ref,
): Promise<readonly Proposal.View[]> {
  const response = await Client.callAccount(
    access,
    person,
    "GET",
    "/proposals",
    null,
  );
  return response.json<readonly Proposal.View[]>();
}

/** `PUT /proposals/:id`: change what's asked, until it's pressed. */
async function changeProposal(
  access: Client.AccountAccess,
  person: Account.Ref,
  id: string,
  body: Proposal.ChangeBody,
): Promise<Proposal.View> {
  const response = await Client.callAccount(access, person, "PUT", at(id), {
    json: body,
  });
  return response.json<Proposal.View>();
}

/** `PUT /proposals/:id/plan`: the press, or pressing again. */
async function pressProposal(
  access: Client.AccountAccess,
  person: Account.Ref,
  id: string,
  body: Proposal.PressBody,
): Promise<Proposal.Pressed> {
  const response = await Client.callAccount(
    access,
    person,
    "PUT",
    at(id) + "/plan",
    { json: body },
  );
  return response.json<Proposal.Pressed>();
}

/** `POST /proposals/:id/made`: what the request holding the start just made. */
async function madeProposal(
  access: Client.AccountAccess,
  person: Account.Ref,
  id: string,
  body: Proposal.MadeBody,
): Promise<Proposal.View> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    at(id) + "/made",
    { json: body },
  );
  return response.json<Proposal.View>();
}

export {
  changeProposal,
  createProposal,
  getProposal,
  madeProposal,
  pressProposal,
  unfinishedProposals,
};
