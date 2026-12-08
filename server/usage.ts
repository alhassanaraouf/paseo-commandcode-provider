import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

// Paseo 0.8 validates type-only SDK imports too. Its server entry already exists there.
type UsageSource = Parameters<PluginServerContext["registerUsageSource"]>[0];
type UsageScope = Parameters<UsageSource["discover"]>[0];
type UsageReport = Awaited<ReturnType<UsageSource["fetch"]>>;
type AvailableReport = Extract<UsageReport, { status: "available" }>;

const input = z.object({ login: z.string() }).strict();
const auth = z.object({ apiKey: z.string().trim().min(1) });
const identity = z.object({
  user: z.object({ id: z.string().min(1), userName: z.string().nullish() }),
  org: z.object({ id: z.string().min(1), login: z.string().nullish() }).nullish(),
});
const amount = z.number().nonnegative();
const quota = z.object({ used: amount, cap: amount, resetAt: z.number().nullish() });
const credits = z.object({
  credits: z
    .object({
      monthlyCredits: amount.nullish(),
      purchasedCredits: amount.nullish(),
      freeCredits: amount.nullish(),
    })
    .nullable(),
  windowLimits: z
    .object({ limited: z.boolean(), fiveHour: quota.nullish(), weekly: quota.nullish() })
    .nullish(),
});

interface Login {
  origin: string;
  dir: string;
  suffix: string;
  envKey?: string;
}

function sessionLogin(scope: UsageScope): Login | undefined {
  if (scope.kind === "session" && scope.provider !== "commandcode") return;
  const launch = scope.launch;
  if (!launch || launch.args.length !== 1 || launch.args[0] !== "acp") return;
  // A wrapper can select its own login or API server.
  const binary = path.win32.basename(launch.command).replace(/\.(exe|cmd|bat)$/i, "");
  if (!["commandcode", "command-code", "cmdc", "cmd"].includes(binary.toLowerCase())) return;
  const env = scope.kind === "session" ? { ...launch.env, ...scope.env } : launch.env;
  const home = process.platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME;
  if (
    !home ||
    !path.isAbsolute(home) ||
    ["1", "true"].includes(env.CMD_LOCAL_ONLY)
  )
    return;
  if (
    env.COMMANDCODE_API_ENV === "local" ||
    (env.COMMANDCODE_SANDBOX === "true" && env.COMMANDCODE_API_URL)
  )
    return;
  const staging = env.COMMANDCODE_API_ENV === "staging";
  return {
    dir: path.join(home, ".commandcode"),
    suffix: staging ? ".staging.json" : ".json",
    origin: staging ? "https://staging-api.commandcode.ai" : "https://api.commandcode.ai",
    envKey: env.COMMAND_CODE_API_KEY?.trim(),
  };
}

async function readStore(file: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    // A JSON parser error can quote the credential near the invalid character.
    throw new Error(`Could not parse Command Code's ${path.basename(file)}`);
  }
}

async function readKey(login: Login) {
  const config = await readStore(path.join(login.dir, "config" + login.suffix));
  if (z.object({ localOnly: z.boolean().optional() }).parse(config).localOnly) return;
  if (login.envKey) return login.envKey;
  return auth.safeParse(await readStore(path.join(login.dir, "auth" + login.suffix))).data?.apiKey;
}

function hash(...parts: string[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function locator(login: Login, key: string) {
  return hash(login.origin, login.dir, login.envKey ? "env" : "file", key);
}

class BillingError extends Error {
  constructor(readonly status: number) {
    super(`Command Code billing returned HTTP ${status}`);
  }
}

function report(data: z.infer<typeof credits>): UsageReport {
  const windows: AvailableReport["windows"] = [];
  for (const [key, id, label, shortLabel, durationSeconds] of [
    ["fiveHour", "five_hour", "5-hour limit", "5h", 18_000],
    ["weekly", "weekly", "Weekly", "wk", 604_800],
  ] as const) {
    const q = data.windowLimits?.[key];
    if (!data.windowLimits?.limited || !q || !q.cap) continue;
    const usedPct = Math.min(100, (100 * q.used) / q.cap);
    const reset = q.resetAt && q.resetAt > 0 ? new Date(q.resetAt) : null;
    windows.push({
      id,
      label,
      shortLabel,
      durationSeconds,
      summary: true,
      usedPct,
      remainingPct: 100 - usedPct,
      resetsAt: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : null,
    });
  }
  const balances: NonNullable<AvailableReport["balances"]> = [];
  for (const [key, id, label] of [
    ["monthlyCredits", "monthly_credits", "Monthly credits"],
    ["purchasedCredits", "purchased_credits", "Purchased credits"],
    ["freeCredits", "free_credits", "Free credits"],
  ] as const) {
    const remaining = data.credits?.[key];
    if (remaining != null) balances.push({ id, label, unit: "credits", remaining });
  }
  return windows.length || balances.length
    ? { status: "available", windows, balances }
    : {
        status: "unavailable",
        problem: { kind: "no_quota", detail: "Command Code returned no limits or credits." },
      };
}

export function commandcodeUsage(fetchApi: typeof fetch = fetch): UsageSource {
  // Only the plugin process retains a launch-only credential. File credentials are re-read on fetch.
  const logins = new Map<
    string,
    { login: Login; account?: string; label?: string; retryAfter?: number }
  >();
  async function get(url: URL, key: string) {
    const res = await fetchApi(url.href, {
      headers: { Authorization: "Bearer " + key },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new BillingError(res.status);
    return res.json();
  }
  async function whoami(login: Login, key: string) {
    const { user, org } = identity.parse(
      await get(new URL("/v1/whoami?limits=1", login.origin), key),
    );
    return {
      id: hash(login.origin, org ? "org" : "user", org?.id ?? user.id),
      label: (org ? org.login : user.userName) ?? undefined,
      orgId: org?.id,
    };
  }
  return {
    id: "commandcode-account",
    label: "Command Code",
    icon: "icon.svg",
    provider: "commandcode",
    input,
    async discover(scope) {
      const login = sessionLogin(scope);
      if (!login) return [];
      const key = await readKey(login);
      if (!key) return [];
      const id = locator(login, key);
      const entry = logins.get(id) ?? { login };
      // Newer hosts request offline discovery when routing live observations.
      if ("offline" in scope && scope.offline && !entry.account) return [];
      if (!entry.account && (!entry.retryAfter || entry.retryAfter <= Date.now())) {
        try {
          const account = await whoami(login, key);
          entry.account = account.id;
          entry.label = account.label;
        } catch {
          entry.retryAfter = Date.now() + 30_000;
        }
      }
      logins.delete(id);
      if (logins.size >= 128) logins.delete(logins.keys().next().value!);
      logins.set(id, entry);
      return [
        {
          key: entry.account ?? id,
          label: entry.label,
          harness: "Command Code",
          input: { login: id },
        },
      ];
    },
    async fetch(value) {
      const { login: id } = input.parse(value);
      const entry = logins.get(id);
      const key = entry && (await readKey(entry.login));
      if (!entry || !key || locator(entry.login, key) !== id)
        throw new Error("Command Code login changed. Refresh Usage.");
      try {
        const account = await whoami(entry.login, key);
        if (entry.account && entry.account !== account.id) {
          logins.delete(id);
          throw new Error("Command Code billing account changed. Refresh Usage.");
        }
        const url = new URL("/v1/billing/credits", entry.login.origin);
        if (account.orgId) url.searchParams.set("orgId", account.orgId);
        return report(credits.parse(await get(url, key)));
      } catch (error) {
        if (error instanceof BillingError && (error.status === 401 || error.status === 403)) {
          return {
            status: "unavailable",
            problem: { kind: "rejected", status: error.status, refreshedBy: "commandcode" },
          };
        }
        throw error;
      }
    },
  };
}
