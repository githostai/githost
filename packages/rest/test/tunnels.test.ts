import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { codespaceName, getOwnCodespace } from "../src/codespaces.ts";
import { BOUNDS, tunnelCall, tunnelTokenOf } from "../src/tunnels.ts";
import {
  AGENT,
  MONA,
  OWN_CODESPACE,
  OWN_TUNNEL_PORTS,
  TUNNEL_CONNECT,
  TUNNEL_PORTS,
  mona,
  stranger,
  total,
  world,
} from "./fakes.ts";

const status = (e: unknown): number | undefined =>
  e instanceof HttpError ? e.status : undefined;

const NAME = codespaceName({ id: AGENT, owner: "mona", name: "helper" });
const AUTH = "Tunnel " + TUNNEL_PORTS;

void describe("a codespace's connection", () => {
  void it("carries its tunnel on this origin when gh asks ?internal=true", async () => {
    const { deps, counts } = world(mona);
    const c = await getOwnCodespace(deps, NAME, true);
    assert.deepEqual(c.connection, {
      tunnelProperties: {
        connectAccessToken: TUNNEL_CONNECT,
        managePortsAccessToken: TUNNEL_PORTS,
        serviceUri: "https://githost.test/",
        tunnelId: NAME,
        clusterId: "githost",
        domain: "githost.test",
      },
    });
    assert.ok(total(counts) <= 4);
    const plain = await getOwnCodespace(world(mona).deps, NAME);
    assert.equal("connection" in plain, false);
  });
});

void describe("the Dev Tunnels management API", () => {
  void it("reads `Authorization: Tunnel <token>` and nothing else", () => {
    assert.equal(tunnelTokenOf("Tunnel abc"), "abc");
    assert.equal(tunnelTokenOf("Bearer abc"), undefined);
    assert.equal(tunnelTokenOf(null), undefined);
  });

  void it("answers the tunnel with its relay, on its ports token alone, within its bound", async () => {
    // Whoever calls: the token is the credential.
    const { deps, counts } = world(stranger);
    const t = await tunnelCall(deps, "GET", [NAME], AUTH, undefined);
    assert.equal(t.status, 200);
    assert.deepEqual(t.body, {
      tunnelId: NAME,
      clusterId: "githost",
      domain: "githost.test",
      name: NAME,
      endpoints: [
        {
          hostId: String(AGENT),
          connectionMode: "TunnelRelay",
          clientRelayUri:
            "wss://githost.test/-/machine/tunnel?agent=mona%2Fhelper",
        },
      ],
      ports: [],
    });
    assert.ok(total(counts) <= BOUNDS.tunnelCall);
  });

  void it("refuses another token, no token, and a name whose words aren't its agent's", async () => {
    const { deps } = world(stranger);
    await assert.rejects(
      tunnelCall(deps, "GET", [NAME], "Tunnel " + TUNNEL_CONNECT, undefined),
      (e) => status(e) === 404,
    );
    await assert.rejects(
      tunnelCall(deps, "GET", [NAME], "Bearer " + TUNNEL_PORTS, undefined),
      (e) => status(e) === 401,
    );
    const other = codespaceName({ id: AGENT, owner: "mona", name: "other" });
    await assert.rejects(
      tunnelCall(deps, "GET", [other], AUTH, undefined),
      (e) => status(e) === 404,
    );
    await assert.rejects(
      tunnelCall(deps, "DELETE", [NAME], AUTH, undefined),
      (e) => status(e) === 405,
    );
  });

  void it("lists what listens in the machine, each private, as gh reads it", async () => {
    const { deps, counts } = world(stranger);
    const call = (path: string[]) =>
      tunnelCall(deps, "GET", [NAME, ...path], AUTH, undefined);
    const vite = {
      tunnelId: NAME,
      clusterId: "githost",
      portNumber: 5173,
      protocol: "auto",
      labels: ["UserForwardedPort"],
      description: "node",
      // gh panics on a port without it.
      accessControl: { entries: [] },
    };
    assert.deepEqual((await call(["ports"])).body, {
      value: [{ ...vite, portNumber: 3000, description: "" }, vite],
    });
    assert.equal(total(counts), 1);
    assert.deepEqual((await call(["ports", "5173"])).body, vite);
    await assert.rejects(call(["ports", "8080"]), (e) => status(e) === 404);
  });

  void it("answers gh's own port without asking the machine", async () => {
    const { deps, counts } = world(stranger);
    // What each call to the agent's Account asked: its `ports` flag.
    const asked: unknown[] = [];
    const domain = deps.auth.AccountDomain;
    const watched = {
      ...deps,
      auth: {
        ...deps.auth,
        AccountDomain: {
          getByName: (name: string) => {
            const inner = domain.getByName(name);
            return {
              fetch: (...[input, init]: Parameters<typeof inner.fetch>) => {
                const sent = init?.body;
                if (typeof sent === "string")
                  asked.push(Reflect.get(Object(JSON.parse(sent)), "ports"));
                return inner.fetch(input, init);
              },
            };
          },
        },
      },
    };
    const answer = await tunnelCall(
      watched,
      "GET",
      [NAME, "ports", "16634"],
      AUTH,
      undefined,
    );
    assert.deepEqual(answer.body, {
      tunnelId: NAME,
      clusterId: "githost",
      portNumber: 16634,
      protocol: "auto",
      labels: ["InternalPort"],
      description: "",
      accessControl: { entries: [] },
    });
    assert.deepEqual(asked, [false]);
    assert.equal(total(counts), 1);
  });

  void it("asks a person's own codespace's Account, the one its token names, which decides", async () => {
    const { deps, counts } = world(stranger);
    const auth = "Tunnel " + OWN_TUNNEL_PORTS;
    const t = await tunnelCall(deps, "GET", [OWN_CODESPACE], auth, undefined);
    assert.deepEqual(t.body, {
      tunnelId: OWN_CODESPACE,
      clusterId: "githost",
      domain: "githost.test",
      name: OWN_CODESPACE,
      endpoints: [
        {
          hostId: String(MONA),
          connectionMode: "TunnelRelay",
          clientRelayUri:
            "wss://githost.test/-/machine/tunnel?codespace=" + OWN_CODESPACE,
        },
      ],
      ports: [],
    });
    assert.equal(total(counts), 1);
    const ports = await tunnelCall(
      deps,
      "GET",
      [OWN_CODESPACE, "ports"],
      auth,
      undefined,
    );
    assert.deepEqual(ports.body, {
      value: [
        {
          tunnelId: OWN_CODESPACE,
          clusterId: "githost",
          portNumber: 8000,
          protocol: "auto",
          labels: ["UserForwardedPort"],
          description: "python3",
          accessControl: { entries: [] },
        },
      ],
    });
    assert.equal(
      (
        await tunnelCall(
          deps,
          "GET",
          [OWN_CODESPACE, "ports", "16634"],
          auth,
          undefined,
        )
      ).status,
      200,
    );
    // Another codespace's name, an agent's token, or no token that names an Account: not found.
    for (const [name, token] of [
      ["harbor-fedcba9876543210", OWN_TUNNEL_PORTS],
      [OWN_CODESPACE, TUNNEL_PORTS],
      [OWN_CODESPACE, "ght1.x.y"],
    ] as const)
      await assert.rejects(
        tunnelCall(deps, "GET", [name], "Tunnel " + token, undefined),
        (e) => status(e) === 404,
      );
  });

  void it("keeps no ports: a create echoes, a delete is done", async () => {
    const { deps } = world(stranger);
    const call = (method: string, path: string[], body?: unknown) =>
      tunnelCall(deps, method, [NAME, ...path], AUTH, body);
    assert.deepEqual(
      (await call("PUT", ["ports", "8080"], { protocol: "auto" })).body,
      {
        protocol: "auto",
        portNumber: 8080,
        tunnelId: NAME,
        clusterId: "githost",
      },
    );
    assert.deepEqual((await call("POST", ["ports"], { portNumber: 22 })).body, {
      portNumber: 22,
      tunnelId: NAME,
      clusterId: "githost",
    });
    assert.equal((await call("DELETE", ["ports", "8080"])).status, 200);
    await assert.rejects(call("PUT", ["ports", "0"]), (e) => status(e) === 404);
  });

  void it("refuses a port for anyone else, and takes gh's `private`", async () => {
    const { deps } = world(stranger);
    const put = (entry: Record<string, unknown>) =>
      tunnelCall(deps, "PUT", [NAME, "ports", "5173"], AUTH, {
        accessControl: { entries: [entry] },
      });
    // As gh's visibilityToAccessControlEntries writes public, org and private.
    const org = { type: "Organizations", subjects: ["1"] };
    for (const entry of [
      { type: "Anonymous", subjects: [], scopes: ["connect"] },
      { ...org, provider: "github", scopes: ["connect"] },
    ])
      await assert.rejects(put(entry), (e) => status(e) === 403);
    assert.equal((await put({ ...org, scopes: [], isDeny: true })).status, 200);
  });
});
