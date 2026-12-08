import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { UsageScope } from "@getpaseo/plugin/server/usage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server";
import { commandcodeUsage } from "../server/usage";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "commandcode-usage-"));
  await mkdir(path.join(home, ".commandcode"));
});
afterEach(() => rm(home, { recursive: true, force: true }));

const launch = (env = {}, command = "commandcode", args = ["acp"]) => ({
  command,
  args,
  env: { HOME: home, USERPROFILE: home, ...env },
});
const session = (env = {}): UsageScope => ({
  kind: "session",
  provider: "commandcode",
  launch: launch(),
  env,
});
const store = (name: string, data: object) =>
  writeFile(path.join(home, ".commandcode", name), JSON.stringify(data));
const reset = Date.UTC(2027, 0, 1);
const creditData = {
  credits: { monthlyCredits: 12, purchasedCredits: 0, freeCredits: 3 },
  windowLimits: {
    limited: true,
    fiveHour: { used: 2, cap: 8, resetAt: reset },
    weekly: { used: 1, cap: 10 },
  },
};

function billing(options: { personal?: boolean; rejected?: boolean; data?: object } = {}) {
  const get = vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    expect(init?.redirect).toBe("error");
    expect(init?.method ?? "GET").toBe("GET");
    const key = new Headers(init?.headers).get("Authorization");
    expect(key).toMatch(/^Bearer fixture-/);
    if (options.rejected) return new Response(null, { status: 401 });
    if (u.pathname === "/v1/whoami") {
      const other = key === "Bearer fixture-other";
      return Response.json({
        user: { id: other ? "other" : "primary" },
        org: options.personal || other ? null : { id: "team", login: "Team" },
      });
    }
    expect(u.pathname).toBe("/v1/billing/credits");
    expect(u.searchParams.get("orgId")).toBe(
      options.personal || key === "Bearer fixture-other" ? null : "team",
    );
    return Response.json(options.data ?? creditData);
  });
  return { source: commandcodeUsage((url, init) => get(String(url), init)), get };
}

describe("account usage", () => {
  it("keeps provider registration available to hosts without a usage API", () => {
    const server = { registerProvider: vi.fn(), registerSettings: vi.fn() };
    contribute(server as unknown as Parameters<typeof contribute>[0]);
    const [provider] = server.registerProvider.mock.calls[0];
    expect(provider.id).toBe("commandcode");
    expect(provider.command[1]).toBe("acp");
  });

  it("uses the billed organization in both scopes and includes zero balances and reset times", async () => {
    await store("auth.json", { apiKey: "fixture-file" });
    const { source } = billing();
    const [host] = await source.discover({ kind: "global", launch: launch() });
    const [agent] = await source.discover(session());
    expect(agent).toEqual(host);
    expect(agent.label).toBe("Team");
    expect(JSON.stringify(agent)).not.toContain("fixture-file");
    expect(await source.fetch(agent.input)).toMatchObject({
      status: "available",
      windows: [
        { id: "five_hour", usedPct: 25, remainingPct: 75, resetsAt: new Date(reset).toISOString() },
        { id: "weekly", usedPct: 10, remainingPct: 90, resetsAt: null },
      ],
      balances: [
        { id: "monthly_credits", remaining: 12 },
        { id: "purchased_credits", remaining: 0 },
        { id: "free_credits", remaining: 3 },
      ],
    });
  });

  it("keeps session credentials separate and refuses stale inputs after file rotation", async () => {
    await store("auth.json", { apiKey: "fixture-file" });
    const { source } = billing();
    const [file] = await source.discover(session());
    const [env] = await source.discover(session({ COMMAND_CODE_API_KEY: "fixture-other" }));
    expect(env.key).not.toBe(file.key);
    expect(JSON.stringify(env)).not.toContain("fixture-other");
    await source.fetch(env.input);
    await store("auth.json", { apiKey: "fixture-new" });
    await expect(source.fetch(file.input)).rejects.toThrow("login changed");
    const [rotated] = await source.discover(session());
    expect(rotated.key).toBe(file.key);
  });

  it("skips unrelated, wrapped, local-only, unscoped and offline launches", async () => {
    await store("auth.json", { apiKey: "fixture-file" });
    const { source, get } = billing();
    for (const scope of [
      { kind: "global" },
      { ...session(), provider: "pi" },
      { ...session(), launch: launch({}, "/opt/bin/my-wrapper") },
      { ...session(), launch: launch({}, "commandcode", ["--local-only", "acp"]) },
      session({ CMD_LOCAL_ONLY: "true" }),
      session({ COMMANDCODE_API_ENV: "local" }),
      session({ COMMANDCODE_SANDBOX: "true", COMMANDCODE_API_URL: "https://example.invalid" }),
      { ...session(), offline: true },
    ] as UsageScope[])
      expect(await source.discover(scope)).toEqual([]);
    await store("config.json", { localOnly: true });
    expect(await source.discover(session())).toEqual([]);
    expect(get).not.toHaveBeenCalled();
  });

  it("uses the staging login and endpoint together", async () => {
    await store("auth.staging.json", { apiKey: "fixture-staging" });
    const { source, get } = billing({ personal: true });
    expect(await source.discover(session())).toEqual([]);
    const [account] = await source.discover(session({ COMMANDCODE_API_ENV: "staging" }));
    await source.fetch(account.input);
    expect(
      get.mock.calls.every(([url]) => new URL(url).origin === "https://staging-api.commandcode.ai"),
    ).toBe(true);
  });

  it("reports a rejected login and distinguishes absent quota from a zero balance", async () => {
    const scope = session({ COMMAND_CODE_API_KEY: "fixture-env" });
    const { source: rejected } = billing({ rejected: true });
    const [bad] = await rejected.discover(scope);
    expect(await rejected.fetch(bad.input)).toMatchObject({
      status: "unavailable",
      problem: { kind: "rejected", status: 401 },
    });
    const { source } = billing({ data: { credits: null, windowLimits: { limited: false } } });
    const [account] = await source.discover(scope);
    expect(await source.fetch(account.input)).toMatchObject({
      status: "unavailable",
      problem: { kind: "no_quota" },
    });
  });
});
