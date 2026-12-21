// The propose_program view: what they asked for, what Start would make and the most it can spend, and
// one button to its page on githost, where they can change it and start it. The view starts nothing itself.
import { connect, type Bridge, type ToolResult } from "./bridge.ts";
import { el, link, said, say, text } from "./view-kit.ts";

const root = document.getElementById("app");

const TITLE: Record<string, string> = {
  open: "Ready for you to start",
  starting: "Starting",
  stopped: "Stopped partway",
  started: "Started",
  expired: "This has run out",
};

const GO: Record<string, string> = {
  open: "Look it over and start",
  starting: "See how far it got",
  stopped: "Put it right and go on",
  started: "See how it's going",
};

/** Whose Claude it would use, started from the chat. */
const CLAUDE: Record<string, string> = {
  plan: "On your Claude plan",
  "api-key": "Billed to the API key you keep on githost",
};

const usd = (v: unknown): string => {
  const n = typeof v === "number" ? v : 0;
  return "$" + (Number.isInteger(n) ? String(n) : n.toFixed(2));
};

/** A fact of it: what it is, then its value. */
function fact(name: string, value: string, more = ""): HTMLElement[] {
  const dd = el("dd", "", value);
  if (more !== "") dd.append(el("span", "pg-more", more));
  return [el("dt", "", name), dd];
}

function show(host: Bridge, r: ToolResult): void {
  if (root === null) return;
  const s = r.structuredContent;
  if (r.isError === true || s === undefined || text(s.state) === "") {
    say(root, said(r, "githost couldn't write this down."));
    return;
  }
  const state = text(s.state);
  const parts: HTMLElement[] = [
    el("h1", "", TITLE[state] ?? "A program"),
    el("p", "pg-words", text(s.words)),
  ];
  const understood = text(s.understood);
  if (understood !== "") {
    const more = el("details", "pg-under");
    more.append(
      el("summary", "", "What Claude understood"),
      el("p", "pg-words", understood),
    );
    parts.push(more);
  }
  const facts = el("dl", "pg-facts");
  facts.append(
    ...fact(
      "Repository",
      text(s.repository),
      text(s.visibility) === "public"
        ? "public: anyone can read it"
        : "private",
    ),
    ...fact("Lead", text(s.lead)),
    ...fact(
      "Most it can spend",
      usd(s.budget_usd),
      "for it and every agent it starts",
    ),
  );
  const claude = CLAUDE[text(s.claude)];
  if (claude !== undefined) facts.append(...fact("Claude", claude));
  parts.push(facts);
  const go = GO[state];
  if (go !== undefined) parts.push(link(host, go, text(s.page), "btn pg-go"));
  if (state === "open")
    parts.push(
      el(
        "p",
        "muted small",
        "Nothing is made until you start it. You can change any of it on githost first.",
      ),
    );
  root.replaceChildren(...parts);
}

say(root, "Writing it down…");
void connect("githost-program", "1.0.0").then((host) => {
  host.onToolResult = (r) => show(host, r);
});
