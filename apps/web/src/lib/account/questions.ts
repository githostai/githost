// What an agent asks to run, read and answered from its page (githost/githost#841). auth decides who may (questions'
// own check): somebody who may type where the agent runs. Anyone else's page has no question on it.
import type * as Question from "@githost/auth/question";
import * as QuestionClient from "@githost/auth/question-client";
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import {
  goesWith,
  shownOf,
  stillAsked,
  type Asked,
  type StillAsked,
  type Written,
} from "./asked-to-run";
import { repliesIn } from "./own-question";
import { agentNamed, onAccount } from "./sessions";

/** An answer's words run to this many characters (auth's MAX_WORDS). */
const WORDS_MAX = 10_000;

/** Its questions (1 call); null for a reader who may not answer them. */
const listOf = (s: Services, agent: number): Promise<Question.List | null> =>
  onAccount(s, "auth questions", (a) =>
    QuestionClient.listQuestions(a, { accountId: agent }),
  ).catch((e: unknown) => {
    if (e instanceof HttpError && e.status < 500) return null;
    throw e;
  });

/** What it asked in the conversation that goes with it when it's deleted, said (1 call); null for nothing. */
async function askedThere(
  s: Services,
  agent: number,
  session: string,
  short: string,
): Promise<string | null> {
  const list = await listOf(s, agent);
  return list === null ? null : goesWith(list.open, session, s.viewerId, short);
}

/**
 * What it still asks for, where Done is offered or was just pressed (1 call). None for a reader who may not answer, and
 * none where that can't be read: Done then closes none of them, and they stay on its person's list.
 */
const askedBeside = (
  s: Services,
  agent: number,
): Promise<readonly StillAsked[]> =>
  listOf(s, agent)
    .then((list) => (list === null ? [] : stillAsked(list)))
    .catch((e: unknown) => {
      console.error(failureLine("questions beside Done: couldn't be read", e));
      return [];
    });

/** The question its page shows (1 call); null for none, or none for this reader. */
async function askedOf(
  s: Services,
  agent: number,
  at: URL,
  offline: boolean,
  now: number,
  notes: readonly Written[],
): Promise<Asked | null> {
  const list = await listOf(s, agent);
  if (list === null) return null;
  return shownOf(
    list,
    at.searchParams.get("question"),
    { id: s.viewerId, tried: at.searchParams.get("tried") === "1" },
    offline,
    now,
    notes,
  );
}

/**
 * An answer pressed on the page (2 calls): the address's query to go back to, which names the question, so the page
 * that follows says what became of it. Null where the form isn't one.
 */
async function answerAsked(
  s: Services,
  login: string,
  form: FormData,
): Promise<Readonly<Record<string, string>> | null> {
  const id = form.get("question");
  const pressed = form.get("answer");
  if (
    typeof id !== "string" ||
    id === "" ||
    (pressed !== "allow" &&
      pressed !== "refuse" &&
      pressed !== "reply" &&
      pressed !== "back")
  )
    return null;
  const digest = form.get("read");
  const typed = form.get("words");
  const words = typeof typed === "string" ? typed.trim() : "";
  const answer: Question.Press =
    pressed === "allow" ? "yes" : pressed === "refuse" ? "no" : pressed;
  const given = answer === "reply" ? repliesIn(form) : null;
  if (answer === "reply" && given === null) return null;
  if (given !== null && given.missing !== null)
    return {
      question: id,
      failed:
        given.replies.length === 1
          ? "Nothing was sent: choose one, or write your own answer."
          : `Nothing was sent: question ${String(given.missing + 1)} has no answer yet.`,
    };
  if (words.length > WORDS_MAX)
    return {
      question: id,
      failed: `Nothing was sent: that's more than ${WORDS_MAX.toLocaleString("en-US")} characters.`,
    };
  const agent = await agentNamed(s, login);
  try {
    await onAccount(s, "auth answer question", (a) =>
      QuestionClient.answerQuestion(a, { accountId: agent.id }, id, {
        digest: typeof digest === "string" ? digest : "",
        answer,
        words: answer === "no" && words !== "" ? words : null,
        replies: given?.replies ?? null,
      }),
    );
    return { question: id };
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    // Somebody's answer was first, it's over, or it asks something else now: the question itself says which.
    // Stopped since the page was read: its page says so too, in the same words.
    if (e.type === "suspended")
      return {
        question: id,
        failed: `Nothing was allowed: ${agent.name} is stopped. Once it's started again, you can allow this here.`,
      };
    if (e.type === "sign-in")
      return { question: id, failed: `Nothing was allowed: ${e.message}.` };
    if (e.status === 409) return { question: id, tried: "1" };
    if (e.status === 404)
      return { failed: "That question isn't kept any more. Nothing was sent." };
    if (e.status < 500)
      return { question: id, failed: `Nothing was sent: ${e.message}.` };
    throw e;
  }
}

export { answerAsked, askedBeside, askedOf, askedThere };
