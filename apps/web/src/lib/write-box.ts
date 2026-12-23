// The box that writes to an agent (components/agents/WriteBox.astro), made to work in place: its tabs
// switch without a load, ⌘ or Ctrl + Enter sends, and what's typed is kept in the browser tab
// (lib/write-draft.ts). A list that opens a box in a row calls it for the one it put there
// (components/agents/AgentsSaid.astro).
import { cameBack, justDone } from "./came-back";
import { newSendId, SEND_ID } from "./sent";
import * as Draft from "./write-draft";

/** Forget what was typed to `login` in a list: it was sent. */
export const forgetRow = (login: string): void => {
  try {
    Draft.drop(sessionStorage, `row:${login}`);
  } catch {
    // Storage refused: nothing was kept.
  }
};

/** Make `box` work; nothing the second time. */
export function bindWriteBox(box: HTMLElement): void {
  const form = box.querySelector<HTMLFormElement>("[data-write-form]");
  const text = box.querySelector<HTMLTextAreaElement>("textarea[data-write]");
  if (form === null || text === null || box.dataset["bound"] === "") return;
  box.dataset["bound"] = "";
  const tabs = [...box.querySelectorAll<HTMLAnchorElement>("[data-write-tab]")];
  const panel = box.querySelector<HTMLElement>("[data-write-panel]");
  const current = () =>
    tabs.find((t) => t.getAttribute("aria-selected") === "true")?.dataset[
      "writeTab"
    ] ?? "message";
  // Switch in place: the chosen tab's fields, line and button show; the other's are left out of the post.
  const show = (which: string) => {
    for (const t of tabs) {
      const on = t.dataset["writeTab"] === which;
      t.setAttribute("aria-selected", on ? "true" : "false");
      t.tabIndex = on ? 0 : -1;
      if (on) panel?.setAttribute("aria-labelledby", t.id);
    }
    for (const el of box.querySelectorAll<HTMLElement>("[data-for]")) {
      const on = el.dataset["for"] === which;
      el.hidden = !on;
      if (el instanceof HTMLFieldSetElement) el.disabled = !on;
    }
    text.placeholder =
      text.dataset[
        which === "message" ? "placeholderMessage" : "placeholderComment"
      ] ?? "";
    text.labels[0]!.textContent =
      which === "message" ? "Your message" : "Your comment";
  };
  tabs.forEach((t, i) => {
    t.tabIndex = t.getAttribute("aria-selected") === "true" ? 0 : -1;
    t.addEventListener("click", (e) => {
      e.preventDefault();
      show(t.dataset["writeTab"] ?? "message");
      text.focus();
    });
    // Arrow keys move between the tabs, as a tablist's do.
    t.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      const next =
        tabs[
          (i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length
        ]!;
      show(next.dataset["writeTab"] ?? "message");
      next.focus();
    });
  });
  // ⌘ or Ctrl + Enter sends with the shown tab's button.
  text.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey)) return;
    e.preventDefault();
    const btn = [
      ...form.querySelectorAll<HTMLButtonElement>('button[name="action"]'),
    ].find((b) => b.closest<HTMLElement>("[data-for]")?.hidden !== true);
    form.requestSubmit(btn);
  });
  // What was typed stays in this browser tab until it's sent (?done=, which forgets it): left, refused, or sent and
  // never answered, it fills the box again on the tab it was written in, with its id, so it still goes once.
  const key = box.dataset["writeKey"] ?? location.pathname;
  const inRow = box.dataset["writeKey"] !== undefined;
  // Who's writing: the account this page's header is signed in as (components/AppHeader.astro).
  const login =
    document.querySelector<HTMLElement>("[data-signout]")?.dataset["signout"];
  if (login === undefined) return;
  const title = form.querySelector<HTMLInputElement>("input[name=title]");
  const id = form.querySelector<HTMLInputElement>(`input[name="${SEND_ID}"]`);
  try {
    if (!inRow && justDone()) Draft.drop(sessionStorage, key);
    else if (text.value === "") {
      const kept = Draft.kept(sessionStorage, key, login);
      if (kept !== undefined) {
        if (tabs.some((t) => t.dataset["writeTab"] === kept.tab))
          show(kept.tab);
        text.value = kept.text;
        if (title !== null) title.value = kept.title;
        if (id !== null && kept.id !== undefined) id.value = kept.id;
      }
    }
    /** Storage refused what they typed last: that it isn't kept says nothing of whether it was sent. */
    let unkept = false;
    const keep = () => {
      const titled = title?.value ?? "";
      try {
        if (text.value === "" && titled === "") Draft.drop(sessionStorage, key);
        else
          Draft.keep(sessionStorage, key, {
            login,
            text: text.value,
            title: titled,
            tab: current(),
            id: id?.value,
          });
        unkept = false;
      } catch {
        unkept = true;
      }
    };
    // What's typed outlasts leaving the page, closing the box in a list, or opening another's, until it's sent.
    form.addEventListener("input", keep);
    form.addEventListener("submit", keep);
    // Back to this page once what it sent is done: the browser puts those words in the box again. They go, and the
    // next ones are another message. Words that weren't sent are kept, and stay.
    window.addEventListener("pageshow", (e) => {
      if (
        !(e.persisted || cameBack()) ||
        unkept ||
        Draft.kept(sessionStorage, key, login) !== undefined
      )
        return;
      text.value = text.defaultValue;
      if (title !== null) title.value = title.defaultValue;
      if (id !== null) id.value = newSendId();
    });
  } catch {
    // Storage refused (a private window): the box works, without putting words back.
  }
}
