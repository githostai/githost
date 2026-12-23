// Every request to a Repo, a Tenant or an Inbox ends by watching for a write its storage is slow to confirm
// (githost#771): while one is, the object answers nobody, and only that line in the log says why.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([
  ["Repo", env.RepoDomain],
  ["Tenant", env.TenantDomain],
  ["Inbox", env.InboxDomain],
] as const)(
  "a %s whose storage is slow to confirm a write says so, and goes on answering meanwhile",
  async (what, objects) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runInDurableObject(
      objects.getByName(`slow-writes-${what}`),
      async (instance, state) => {
        let confirm = (): void => {};
        const sync = vi.spyOn(state.storage, "sync").mockReturnValue(
          new Promise<void>((done) => {
            confirm = done;
          }),
        );
        const clock = vi.spyOn(Date, "now");
        const began = Date.now();
        clock.mockImplementation(() => began);
        const ask = async () =>
          (await instance.fetch(new Request("https://object/nothing"))).status;
        // Nobody waits for the watching itself.
        expect(await ask()).toBeGreaterThanOrEqual(400);
        expect(await ask()).toBeGreaterThanOrEqual(400);
        expect(sync).toHaveBeenCalledTimes(1);
        clock.mockImplementation(() => began + 20_000);
        confirm();
        await vi.waitFor(() => {
          expect(warn.mock.calls.flat().map(String)).toContain(
            `${what} slow-writes-${what}: its storage took 20.0 s to confirm a write, and every answer it had waited for that`,
          );
        });
      },
    );
  },
);
