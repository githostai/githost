// What an agent asks to run, read and answered from its page (githost/githost#841). auth decides who may (questions'
// own check): somebody who may type where the agent runs. Anyone else's page has no question on it.
import type * as Question from "@githost/auth/question";
import * as QuestionClient from "@githost/auth/question-client";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import { shownOf, type Asked } from "./asked-to-run";
import { agentNamed, onAccount } from "./sessions";

/** The address's word for the oldest that waits, in place of a question's id. */
const NEXT = "next";
/** An answer's words run to this many characters (auth's MAX_WORDS). */
const WORDS_MAX = 10_000;

/** The question its page shows (1 call); null for none, or none for this reader. */
async function askedOf(
  s: Services,
  agent: number,
  at: URL,
  offline: boolean,
  now: number,
): Promise<Asked | null> {
  const list = await onAccount(s, "auth questions", (a) =>
    QuestionClient.listQuestions(a, { accountId: agent }),
  ).catch((e: unknown) => {
    if (e instanceof HttpError && e.status < 500) return null;
    throw e;
  });
  if (list === null) return null;
  const named = at.searchParams.get("question");
  return shownOf(
    list,
    named === NEXT ? null : named,
    { id: s.viewerId, tried: at.searchParams.get("tried") === "1" },
    offline,
    now,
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
    (pressed !== "allow" && pressed !== "refuse")
  )
    return null;
  const digest = form.get("read");
  const typed = form.get("words");
  const words = typeof typed === "string" ? typed.trim() : "";
  const answer: Question.Answer = pressed === "allow" ? "yes" : "no";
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
      }),
    );
    return { question: id };
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    // Somebody's answer was first, it's over, or it asks something else now: the question itself says which.
    if (e.status === 409) return { question: id, tried: "1" };
    if (e.status === 404)
      return { failed: "That question isn't kept any more. Nothing was sent." };
    if (e.status < 500)
      return { question: id, failed: `Nothing was sent: ${e.message}.` };
    throw e;
  }
}

export { answerAsked, askedOf };
