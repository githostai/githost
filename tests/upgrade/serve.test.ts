import { rejects } from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import { listenFree } from "../port.ts";
import { letGo } from "./serve.ts";

void test("a port something still holds is waited for, and named once that takes too long", async () => {
  const srv = createServer();
  const port = await listenFree(srv);
  await rejects(
    letGo(port, 100),
    new RegExp(`port ${String(port)} is still held`),
  );
  setTimeout(() => srv.close(), 150);
  await letGo(port, 10_000);
});
