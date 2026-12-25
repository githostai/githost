// Home's Ready to use (githost/githost#716), walked on a served githost signed in as mara (scripts/look.ts --walk): agents
// finish her issues as agents do, with a comment that says what she can do now; whether Home shows each in the agent's own
// sentence with its picture and a button that opens it, leaves out what offers nothing or comes from somebody who can't
// write there, and takes one away when its issue opens again. Only made-up people and work.
import type { Page } from "playwright-core";
import { session as agentSession } from "../plugins/githost/test/live.ts";
import type { Walk } from "./look.ts";

/** Read at run time: the types of tests/ aren't this script's (as scripts/walk-pictures.ts has it). */
const captureModule = "../tests/ui/capture.ts";
const { capture } = (await import(captureModule)) as {
  capture: (page: Page) => Promise<Buffer>;
};

type J = Record<string, unknown>;

/** A page of tides, as an agent might have made one, for the picture beside its sentence. */
const TIDES = `<body style="margin:0;font:18px system-ui;background:#eef4f6;color:#123">
  <h1 style="margin:0;padding:24px;background:#1f5a73;color:white">Tomorrow at Pillar Point</h1>
  <table style="margin:24px;font-size:22px" cellpadding="8">
  <tr><td>High</td><td>4:12 AM</td><td>5.1 ft</td></tr><tr><td>Low</td><td>10:40 AM</td><td>1.8 ft</td></tr>
  <tr><td>High</td><td>4:55 PM</td><td>4.4 ft</td></tr></table></body>`;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const call = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<{ status: number; body: J }> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const t = await r.text();
    return { status: r.status, body: t === "" ? {} : (JSON.parse(t) as J) };
  };
  await page.setViewportSize({ width: 800, height: 600 });
  await page.setContent(TIDES);
  const picture = (await capture(page)).toString("base64");

  const repo = await call("POST", "/api/v3/user/repos", seed.token, {
    name: "tides",
    auto_init: true,
  });
  check("a repository", repo.status === 201, repo.status);
  /** An agent of hers, who may write there unless `reads`. */
  const agent = async (name: string, reads = false) => {
    const made = await call("POST", "/api/v3/user/agents", seed.token, {
      name,
    });
    const given = await call(
      "PUT",
      `/api/v3/repos/mara/tides/collaborators/mara%2F${name}`,
      seed.token,
      { permission: reads ? "pull" : "push" },
    );
    check(`${name}`, made.status === 201 && given.status < 300, given);
    const live = await agentSession(base, String(made.body.token));
    return (tool: string, args: J) => live.host.mcp.call("githost", tool, args);
  };
  const opens = async (title: string): Promise<number> =>
    Number(
      (
        await call("POST", "/api/v3/repos/mara/tides/issues", seed.token, {
          title,
        })
      ).body.number,
    );
  const ebb = await agent("ebb-pages");
  const kelp = await agent("kelp-alerts");
  const passerby = await agent("only-reads", true);
  const finish = async (
    by: Awaited<ReturnType<typeof agent>>,
    title: string,
    markdown: string,
    more: J = {},
  ): Promise<number> => {
    const number = await opens(title);
    const said = await by("comment", {
      repo: "mara/tides",
      number,
      markdown,
      ...more,
    });
    const closed = await by("update_issue", {
      repo: "mara/tides",
      number,
      state: "closed",
      state_reason: "completed",
    });
    check(
      `finished: ${title}`,
      said.isError !== true && closed.isError !== true,
      { said: said.isError, closed },
    );
    return number;
  };

  await page.setViewportSize({ width: 1440, height: 1200 });
  const tries = page.locator(".tt:visible");
  const words = async (path: string): Promise<string> => {
    await page.goto(base + path);
    return (await tries.count()) === 0
      ? ""
      : (await tries.innerText()).replace(/\s+/g, " ");
  };
  check("with nothing to try, it isn't there", (await words("/")) === "");

  const first = await finish(
    ebb,
    "A page with tomorrow's tides",
    "You can now [see tomorrow's tides on one page](https://www.tides.example/tomorrow), and send it to somebody who has no account.",
    {
      images: [
        { content_base64: picture, alt: "Tomorrow's tides at Pillar Point" },
      ],
    },
  );
  // Somebody who can't write there offers something on an issue of hers, and mara closes it: it isn't offered.
  const theirs = await opens("Try this instead");
  await passerby("comment", {
    repo: "mara/tides",
    number: theirs,
    markdown: "You can [try mine](https://elsewhere.example/).",
  });
  await call(
    "PATCH",
    `/api/v3/repos/mara/tides/issues/${String(theirs)}`,
    seed.token,
    { state: "closed", state_reason: "completed" },
  );
  let said = "";
  for (let i = 0; i < 20 && said === ""; i++) {
    await page.waitForTimeout(1_000);
    said = await words("/");
  }
  check(
    "one finished is on Home, in its agent's words, with the site its button opens",
    /You can now see tomorrow's tides on one page, and send it to somebody who has no account\. Open on tides\.example/.test(
      said,
    ) && said.includes(`mara/tides#${String(first)}`),
    said,
  );
  const picShown = Number(
    await page.evaluate(
      `(async () => { const img = document.querySelector('.tt.beside img'); await img.decode(); return img.naturalWidth; })()`,
    ),
  );
  check("with its picture", picShown === 800, picShown);
  const top = (await tries.boundingBox())?.y;
  check(
    "on the first screen of a wide window",
    top !== undefined && top < 800,
    top,
  );
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 1200 });
        await page.emulateMedia({ colorScheme });
        if (width === 390) await tries.scrollIntoViewIfNeeded();
        await shot(`${name}-${String(width)}-${colorScheme}`);
        const over = await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 1200 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  await four("try-one");

  await finish(
    kelp,
    "Hear about a very low tide",
    `You can [ask for a message before a very low tide](${base}/mara/tides/wiki).`,
  );
  await finish(
    kelp,
    "Rename the tables",
    "Done. The tables have clearer names now.",
  );
  for (let i = 0; i < 20 && !said.includes("very low tide"); i++) {
    await page.waitForTimeout(1_000);
    said = await words("/");
  }
  check(
    "the newest is first, one here just opens, and what offers nothing isn't there",
    /You can ask for a message before a very low tide\. Open(?! on).*tomorrow's tides/.test(
      said,
    ) &&
      !said.includes("clearer names") &&
      !said.includes("try mine"),
    said,
  );
  await four("try-two");
  await tries.getByRole("link", { name: /^Open.*very low tide/ }).click();
  await page.waitForURL(/\/mara\/tides\/wiki/);
  check("its button opens it", true, page.url());
  check("Today has them", (await words("/?since=today")).includes("very low"));

  // Opened again as not finished, it isn't there to try.
  await call(
    "PATCH",
    `/api/v3/repos/mara/tides/issues/${String(first)}`,
    seed.token,
    { state: "open" },
  );
  let left = said;
  for (let i = 0; i < 20 && left.includes("tomorrow's tides"); i++) {
    await page.waitForTimeout(1_000);
    left = await words("/");
  }
  check(
    "an issue opened again takes its line away",
    !left.includes("tomorrow's tides") && left.includes("very low tide"),
    left,
  );
}
