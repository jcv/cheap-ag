import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { startFakeOpencode, type Action, type FakeProvider } from "./fake-opencode.js";
import { allowRepo, callText, homeEnv, startServer, tempRepo, type Logins } from "./harness.js";
import { loadConfig } from "../src/config.js";
import { PROVIDERS } from "../src/credentials.js";
import { parsePlan } from "../src/plan.js";
import { clock, effectiveModels, fullRoute, modelName, PRESETS, presetOf, resolveWorkerRoute, routeModels, tierModel, type Difficulty, type ModelsConfig } from "../src/routing.js";
import { instructions } from "../src/server.js";

/** Model routing through the MCP seam: provider limits, fallbacks, the allowlist, escalation skip, spend and billing. */

const PLAN = (doneWhen = "hello is written") => `# Hello\n\n## 1 hello\nfiles: hello.txt\ndo: write hello.txt\ndone-when: ${doneWhen}\n`;
const EDIT: Action = { edit: "hello.txt", content: "hi\n" };
const FINISH: Action = { finish: { summary: "wrote hello", risks: [], review: [], missing: [] } };
const GO_LIMIT = (next?: number): Action => ({
  retry: { reason: "account_rate_limit", message: "5h usage limit reached. It will reset in 2 hours 14 minutes. To continue using this model now, enable usage from your available balance", next },
});

async function scenario(opts: { scripts: Action[][]; logins?: Logins; allow?: string[]; doneWhen?: string; ledger?: { model: string; costUsd: number }[]; env?: Record<string, string>; providers?: FakeProvider[] }) {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  writeFileSync(join(repo.dir, "plan.md"), PLAN(opts.doneWhen));
  const fake = await startFakeOpencode({ providers: opts.providers });
  onTestFinished(fake.close);
  for (const s of opts.scripts) fake.script(...s);
  const server = await startServer({ cwd: repo.dir, env: { CHEAPAG_OPENCODE_URL: fake.url, ...opts.env }, logins: opts.logins ?? { "opencode-go": "k" }, allow: opts.allow ?? [] });
  onTestFinished(server.close);
  // the user-wide spend ledger lives in the (hermetic) XDG state dir
  const ledger = join(server.home, "state", "cheapag", "spend.jsonl");
  if (opts.ledger) {
    mkdirSync(join(ledger, ".."), { recursive: true });
    writeFileSync(ledger, opts.ledger.map((e) => JSON.stringify({ at: new Date(Date.now() - 60_000).toISOString(), ...e }) + "\n").join(""));
  }
  const delegate = (model?: string) => callText(server.client, "delegate", { plan: "plan.md", steps: "1", ...(model && { model }) });
  const record = (text: string) => JSON.parse(readFileSync(join(repo.dir, ".cheapag", "jobs", text.match(/^\w+ (j[0-9a-z]{4}) /)![1], "result.json"), "utf8"));
  const models = () => fake.recorded.prompts.map((p) => p.model?.modelID);
  return { repo, fake, server, delegate, record, models, ledger };
}

test("a Go limit: aborted at once, the same session continues on the next fallback, model= in the headline; not a cap stop", async () => {
  const { repo, fake, delegate, record, models } = await scenario({ scripts: [[{ tool: "read" }, GO_LIMIT()], [EDIT, { tool: "write" }, FINISH]] });
  const started = Date.now();
  const text = await delegate();
  expect(Date.now() - started).toBeLessThan(10_000); // the hour-long retry is never waited out
  expect(text.split("\n")[0]).toMatch(/^OK j\w{4} step=1 files=1 \+1\/-0 tests=none turns=3 cost=\$0\.000 model=opencode-go\/qwen3\.7-plus$/);
  expect(readFileSync(join(repo.dir, "hello.txt"), "utf8")).toBe("hi\n");
  const session = fake.recorded.sessions[0].id;
  expect(fake.recorded.sessions).toHaveLength(1);
  expect(fake.recorded.aborts).toEqual([session]);
  expect(fake.recorded.prompts.map((p) => p.sessionID)).toEqual([session, session]);
  expect(fake.recorded.prompts[1].model).toEqual({ providerID: "opencode-go", modelID: "qwen3.7-plus" });
  expect(models()).toEqual([undefined, "qwen3.7-plus"]);
  expect(record(text).models).toEqual({ requested: "opencode-go/deepseek-v4.1-flash", final: "opencode-go/qwen3.7-plus", fallbacks: ["opencode-go/qwen3.7-plus"], escalated: false });
});

test("every allowed model capped → BUDGET with the Go window and the provider's reset time; the allowlist keeps GLM and Kimi out", async () => {
  const reset = Date.now() + 2 * 3_600_000;
  const { repo, delegate, models } = await scenario({ allow: ["--zdr-only"], scripts: [[EDIT, { tool: "write" }, GO_LIMIT(reset + 600_000)], [GO_LIMIT(reset)]] });
  const text = await delegate();
  const job = text.match(/^BUDGET (j\w{4}) /)![1];
  expect(text.split("\n")[0]).toBe(`BUDGET ${job} step=1 files=1 +1/-0 tests=none turns=1 cost=$0.000 model=opencode-go/qwen3.7-plus`);
  // the earliest reset among the capped models
  expect(text).toContain(`\nreason: Go 5h window exhausted for deepseek-v4.1-flash, qwen3.7-plus (resets ~${clock(reset)})\n`);
  expect(text).toContain(`\nworktree: .cheapag/worktrees/${job}/\n`);
  expect(models()).toEqual([undefined, "qwen3.7-plus"]); // glm-5.3 and kimi-k3 are not zero-retention: never tried
  expect(existsSync(join(repo.dir, "hello.txt"))).toBe(false);
});

test("an explicit allowlist: the fallback skips models it does not name", async () => {
  const { delegate, models } = await scenario({
    allow: ["--models", "opencode-go/deepseek-v4.1-flash,opencode-go/kimi-k3"],
    scripts: [[GO_LIMIT()], [EDIT, FINISH]],
  });
  expect(await delegate()).toMatch(/^OK j\w{4} .* model=opencode-go\/kimi-k3\n/);
  expect(models()).toEqual([undefined, "kimi-k3"]);
});

test("escalation is skipped near its tracked cap (tried: says why); escalation_skip_at in the config raises the bar", async () => {
  // V4 Pro's Go cap is $15/month, $3 per 5 h: $2.55 is 85%
  const { repo, fake, delegate, models } = await scenario({ doneWhen: "`test -f never-there`", scripts: [[FINISH]], ledger: [{ model: "opencode-go/deepseek-v4-pro", costUsd: 2.55 }] });
  const text = await delegate();
  expect(text.split("\n")[0]).toMatch(/^FAIL j\w{4} step=1 .* fix=2$/);
  expect(text).toContain("\n  - esc: skipped, deepseek-v4-pro at 85% of its tracked 5h cap ($3.00)\n");
  expect(models()).not.toContain("deepseek-v4-pro");

  writeFileSync(join(repo.dir, "cheapag.json"), JSON.stringify({ escalation_skip_at: 0.9 }));
  fake.script(FINISH);
  const again = await delegate();
  expect(again.split("\n")[0]).toMatch(/ fix=2 esc=1 model=opencode-go\/deepseek-v4-pro$/);
  expect(models().at(-1)).toBe("deepseek-v4-pro");
});

test("spend is recorded per model in the user-wide ledger; past a Go window's cap the job shows billing=zen", async () => {
  // Flash's 5h window is $16 (20% of $80): already past it, yet the model kept answering
  const { delegate, ledger } = await scenario({ scripts: [[EDIT, { usage: { cost: 0.02 } }, FINISH]], ledger: [{ model: "opencode-go/deepseek-v4.1-flash", costUsd: 16 }] });
  const text = await delegate();
  expect(text.split("\n")[0]).toMatch(/^OK j\w{4} .* cost=\$0\.020 billing=zen$/);
  const last = JSON.parse(readFileSync(ledger, "utf8").trim().split("\n").at(-1)!);
  expect(last).toMatchObject({ model: "opencode-go/deepseek-v4.1-flash", costUsd: 0.02 });
});

test("a job well inside its windows shows no billing token", async () => {
  const { delegate } = await scenario({ scripts: [[EDIT, { usage: { cost: 0.02 } }, FINISH]] });
  expect((await delegate()).split("\n")[0]).toMatch(/cost=\$0\.020$/);
});

test("OpenRouter out of credits (402) → BUDGET, with no fallback since every model draws on the same credit", async () => {
  const { delegate, models } = await scenario({
    logins: { openrouter: "sk-or-v1-testkeytestkeytestkey" },
    scripts: [[{ error: { name: "APIError", message: "Insufficient credits. Add more using https://openrouter.ai/settings/credits", statusCode: 402 } }]],
  });
  const text = await delegate();
  expect(text.split("\n")[0]).toMatch(/^BUDGET j\w{4} step=1 /);
  expect(text).toContain("\nreason: OpenRouter credits exhausted\n");
  expect(models()).toEqual([undefined]);
});

test("an OpenRouter rate limit (429, no Go reason) takes the same abort-and-fallback path", async () => {
  const { fake, delegate, models } = await scenario({
    logins: { openrouter: "sk-or-v1-testkeytestkeytestkey" },
    scripts: [[{ retry: { message: "Rate limit exceeded: free-models-per-min" } }], [EDIT, FINISH]],
  });
  expect(await delegate()).toMatch(/^OK j\w{4} .* model=openrouter\/qwen\/qwen3\.7-plus\n/);
  expect(models()).toEqual([undefined, "qwen/qwen3.7-plus"]);
  expect(fake.recorded.aborts).toHaveLength(1);
});

test("an OpenRouter rate limit on every allowed model → BUDGET naming the provider and the retry time", async () => {
  const { delegate } = await scenario({
    logins: { openrouter: "sk-or-v1-testkeytestkeytestkey" },
    allow: ["--models", "openrouter/deepseek/deepseek-v4.1-flash"],
    scripts: [[{ retry: { message: "Rate limit exceeded" } }]],
  });
  expect(await delegate()).toMatch(/\nreason: OpenRouter rate limit on every allowed model: deepseek\/deepseek-v4\.1-flash \(retry ~[^)]*\d\d:\d\d\)\n/);
});

test("a transient retry on Go (no limit reason, a quick backoff) is not a limit: no abort, no fallback, same model", async () => {
  const { delegate, fake, models } = await scenario({
    scripts: [[{ tool: "read" }, { retry: { message: "Overloaded", next: Date.now() + 2_000, recoverAfter: 300 } }, EDIT, { tool: "write" }, FINISH]],
  });
  const text = await delegate();
  expect(text.split("\n")[0]).toMatch(/^OK j\w{4} step=1 .* cost=\$0\.000$/); // no model= token
  expect(fake.recorded.aborts).toEqual([]);
  expect(models()).toEqual([undefined]);
});

const OVERLOADED: Action = { error: { name: "APIError", message: "Upstream request failed: [overloaded] the server is overloaded; retry shortly" } };

test("a capacity error is retried once in a forked session on the same model, then lands OK", async () => {
  const { delegate, fake } = await scenario({ scripts: [[OVERLOADED], [EDIT, FINISH]] });
  const text = await delegate();
  expect(text.split("\n")[0]).toMatch(/^OK j\w{4} step=1 .* cost=\$0\.000$/); // no model= token: still the same model
  expect(fake.recorded.forks).toHaveLength(1);
  const [first, second] = fake.recorded.prompts;
  expect(second.sessionID).toBe(fake.recorded.forks[0].to);
  expect(second.sessionID).not.toBe(first.sessionID);
  expect(JSON.stringify(second.parts)).toContain("The previous attempt hit a provider capacity error");
  expect(second.model).toEqual(first.model);
});

test("a capacity error that repeats after the fork ends PROVIDER: the model and the others named, no fallback; nothing lands", async () => {
  const { repo, delegate, fake, record } = await scenario({
    allow: ["--models", "opencode-go/deepseek-v4.1-flash,opencode-go/qwen3.7-plus"],
    scripts: [[OVERLOADED], [OVERLOADED], [OVERLOADED]],
  });
  const text = await delegate();
  expect(text.split("\n")[0]).toMatch(/^PROVIDER j\w{4} step=1 /);
  expect(record(text).status).toBe("PROVIDER");
  expect(text).toContain("deepseek-v4.1-flash is failing (last error: ");
  expect(text).toContain("other models: qwen3.7-plus");
  expect(text).toContain("next: ask the user: continue with Claude");
  expect(fake.recorded.prompts).toHaveLength(2);
  expect(fake.recorded.forks).toHaveLength(1);
  expect(existsSync(join(repo.dir, "hello.txt"))).toBe(false);
});

test("delegate model: runs the job on that allowed model (bare or full id); an unknown one is refused naming the allowed ids", async () => {
  const { delegate, fake } = await scenario({ scripts: [[EDIT, FINISH]] });
  expect(await delegate("qwen3.7-plus")).toMatch(/^OK .* model=opencode-go\/qwen3\.7-plus/);
  expect(fake.recorded.sessions.map((s) => s.model?.id)).toEqual(["qwen3.7-plus"]); // the session itself starts on it
  const refused = await delegate("gpt-9");
  expect(refused).toMatch(/^FAIL reason: model gpt-9 is not allowed here; allowed: deepseek-v4\.1-flash, .*; run \/cheapag:allow to add it/);
  expect(fake.recorded.sessions).toHaveLength(1);
});

test("delegate tier/model/effort overrides skip the judge and reach the worker and route summary", async () => {
  const { fake, server, record } = await scenario({ scripts: [[EDIT, FINISH]] });
  const { tools } = await server.client.listTools();
  const schema = tools.find((t) => t.name === "delegate")!.inputSchema.properties!;
  expect(schema.tier).toMatchObject({ type: "string", enum: ["light", "standard", "hard"] });
  expect(schema.effort).toMatchObject({ type: "string", enum: ["low", "medium", "high", "max"] });
  expect(schema.model).toMatchObject({ type: "string" });

  const text = await callText(server.client, "delegate", { plan: "plan.md", steps: "1", tier: "hard", model: "qwen3.7-plus", effort: "max" });
  expect(text).toContain("summary: [route: opencode-go/qwen3.7-plus@max (hard, override)] wrote hello\n");
  expect(fake.recorded.judgeSessions).toEqual([]);
  expect(fake.recorded.sessions[0].model).toEqual({ providerID: "opencode-go", id: "qwen3.7-plus" });
  expect(fake.recorded.prompts[0].variant).toBe("max");
  expect(record(text).route).toEqual({ tier: "hard", model: "opencode-go/qwen3.7-plus", effort: "max", reproByTurns: 90, maxTurns: 75, source: "override" });
});

test.each([
  { tier: "light", maxTurns: 25 },
  { tier: "standard", maxTurns: 25 },
  { tier: "hard", maxTurns: 75 },
] as const)("a $tier judge verdict selects its route; with no effort set, none is sent", async ({ tier, maxTurns }) => {
  const { repo, fake, server, record } = await scenario({ scripts: [[EDIT, FINISH]] });
  fake.scriptFor(">>> CHEAPAG TASK TIER", { structured: { tier } });
  const text = await callText(server.client, "delegate", { plan: "plan.md", steps: "1" });
  expect(text).toContain(`summary: [route: opencode-go/deepseek-v4.1-flash (${tier}, judge)] wrote hello\n`);
  expect(fake.recorded.judgeSessions).toHaveLength(1);
  expect(fake.recorded.judgePrompts[0]).toMatchObject({ agent: "cheapag-judge", format: { type: "json_schema" } });
  expect(fake.recorded.prompts[0].variant).toBeUndefined();
  expect(record(text).route).toEqual({
    tier, maxTurns, reproByTurns: maxTurns === 75 ? 90 : 30, source: "judge", model: "opencode-go/deepseek-v4.1-flash",
    judgeUsage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheRead: 0, costUsd: 0 },
  });
  // sandboxed: no tool but StructuredOutput, in an empty folder of its own, and its session removed after the verdict
  const judge = fake.recorded.judgeSessions[0];
  expect(judge.permission).toEqual([{ permission: "*", pattern: "*", action: "deny" }, { permission: "StructuredOutput", pattern: "*", action: "allow" }]);
  expect(judge.directory).not.toBe(repo.dir);
  expect(judge.directory).toMatch(/cheapag-judge-/);
  await expect.poll(() => fake.recorded.deleted).toContain(judge.id);
});

test("the judge asks for effort low when the catalog offers it, and its cost counts toward the job and the ledger", async () => {
  const providers: FakeProvider[] = [{ id: "opencode-go", models: [{ id: "deepseek-v4.1-flash", name: "Flash", toolcall: true, input: 0.1, output: 0.2, context: 128_000, variants: ["low", "high"] }] }];
  const { fake, server, record, ledger } = await scenario({ scripts: [[EDIT, FINISH]], providers });
  fake.scriptFor(">>> CHEAPAG TASK TIER", { usage: { cost: 0.25 } }, { structured: { tier: "light" } });
  const text = await callText(server.client, "delegate", { plan: "plan.md", steps: "1" });
  expect(fake.recorded.judgePrompts[0].variant).toBe("low");
  expect(fake.recorded.prompts[0].variant).toBeUndefined();
  expect(record(text).usage.costUsd).toBeGreaterThanOrEqual(0.25);
  expect(text.split("\n")[0]).toMatch(/ cost=\$0\.2\d\d/);
  expect(readFileSync(ledger, "utf8")).toContain('"costUsd":0.25');
});

test("a model's configured variant survives routing; an explicit effort replaces it, and one the catalog lacks fails the job", async () => {
  const providers: FakeProvider[] = [{ id: "opencode-go", models: [{ id: "deepseek-v4.1-flash", name: "Flash", toolcall: true, input: 0.1, output: 0.2, context: 128_000, variants: ["high", "max"] }] }];
  const { repo, fake, server, record } = await scenario({ scripts: [[EDIT, FINISH], [EDIT, FINISH]], providers });
  writeFileSync(join(repo.dir, "cheapag.json"), JSON.stringify({ models: { variants: { "opencode-go/deepseek-v4.1-flash": "high" } } }));
  const pinned = await callText(server.client, "delegate", { plan: "plan.md", steps: "1" });
  expect(fake.recorded.prompts[0].variant).toBe("high");
  expect(pinned).toContain("[route: opencode-go/deepseek-v4.1-flash@high (standard, judge)]");
  expect(record(pinned).route).toMatchObject({ effort: "high", source: "judge" });

  const explicit = await callText(server.client, "delegate", { plan: "plan.md", steps: "1", effort: "max" });
  expect(fake.recorded.prompts.at(-1)!.variant).toBe("max");
  expect(explicit).toContain("@max (standard, override)]");

  const missing = await callText(server.client, "delegate", { plan: "plan.md", steps: "1", effort: "low" });
  expect(missing).toMatch(/^FAIL /);
  expect(missing).toContain("opencode-go/deepseek-v4.1-flash has no effort low; it has: high, max");
  expect(fake.recorded.prompts).toHaveLength(2);
});

test("turn budgets and model come from one basis: a step's difficulty beats the call's tier, the call's tier beats its difficulty", async () => {
  const { repo, fake, server, record } = await scenario({ scripts: [[EDIT, FINISH], [EDIT, FINISH]] });
  const delegate = (args: Record<string, unknown>) => callText(server.client, "delegate", { plan: "plan.md", steps: "1", ...args });

  const light = await delegate({ tier: "light", difficulty: "hard" });
  expect(record(light).route).toMatchObject({ tier: "light", maxTurns: 25, reproByTurns: 30, source: "override" });
  expect(fake.recorded.sessions[0].model).toEqual({ providerID: "opencode-go", id: "deepseek-v4.1-flash" });

  writeFileSync(join(repo.dir, "plan.md"), PLAN().replace("done-when:", "difficulty: hard\ndone-when:"));
  const hard = await delegate({ tier: "light" });
  expect(record(hard).route).toMatchObject({ tier: "hard", maxTurns: 75, reproByTurns: 90, source: "override" });
  expect(record(hard).difficulty).toBe("hard");
  expect(fake.recorded.judgeSessions).toEqual([]);
});

test("a tiers model the repo's consent does not allow fails the job by name, never runs on the default", async () => {
  const { repo, fake, server } = await scenario({ scripts: [[EDIT, FINISH]] });
  writeFileSync(join(repo.dir, "cheapag.json"), JSON.stringify({ tiers: { hard: { model: "opencode-go/not-allowed" } } }));
  const text = await callText(server.client, "delegate", { plan: "plan.md", steps: "1", tier: "hard" });
  expect(text).toMatch(/^FAIL /);
  expect(text).toContain("tiers.hard.model opencode-go/not-allowed is not allowed here");
  expect(fake.recorded.sessions).toEqual([]);
});

test.each([
  { name: "malformed JSON", actions: [{ text: "not JSON" }] as Action[], judge: "unparsed" },
  { name: "judge error", actions: [{ error: { name: "APIError", message: "judge unavailable" } }] as Action[], judge: "error" },
  { name: "timeout", actions: [{ wait: 3_000 }] as Action[], judge: "timeout" },
])("a judge $name fails open to the standard default route, and says why on the record", async ({ actions, judge }) => {
  const { fake, server, record } = await scenario({ scripts: [[EDIT, FINISH]], env: { CHEAPAG_JUDGE_MS: "500" } });
  fake.scriptFor(">>> CHEAPAG TASK TIER", ...actions);
  const text = await callText(server.client, "delegate", { plan: "plan.md", steps: "1" });
  expect(text).toContain("summary: [route: opencode-go/deepseek-v4.1-flash (standard, default)] wrote hello\n");
  expect(record(text).route).toMatchObject({ tier: "standard", source: "default", maxTurns: 25, reproByTurns: 30, judge });
  expect(fake.recorded.prompts).toHaveLength(1);
});

test("judgeEnabled false skips the judge and uses the standard default route", async () => {
  const { repo, fake, server } = await scenario({ scripts: [[EDIT, FINISH]] });
  writeFileSync(join(repo.dir, "cheapag.json"), JSON.stringify({ judgeEnabled: false }));
  const text = await callText(server.client, "delegate", { plan: "plan.md", steps: "1" });
  expect(text).toContain("(standard, default)");
  expect(fake.recorded.judgeSessions).toEqual([]);
});

test("a 401 error ends FAIL after one prompt: no fork, no fallback", async () => {
  const { delegate, fake } = await scenario({
    scripts: [[{ error: { name: "APIError", message: "invalid api key", statusCode: 401 } }]],
  });
  const text = await delegate();
  expect(text.split("\n")[0]).toMatch(/^FAIL j\w{4} step=1 /);
  expect(text).toContain("reason: worker error: invalid api key");
  expect(fake.recorded.prompts).toHaveLength(1);
  expect(fake.recorded.forks).toEqual([]);
});

test("a BUDGET whose retry time is only OpenCode's short backoff quotes the provider's own text instead", async () => {
  const { delegate } = await scenario({
    logins: { openrouter: "sk-or-v1-testkeytestkeytestkey" },
    allow: ["--models", "openrouter/deepseek/deepseek-v4.1-flash"],
    scripts: [[{ retry: { message: "Rate limit exceeded: free-models-per-day. Resets tomorrow", next: Date.now() + 5_000 } }]],
  });
  expect(await delegate()).toMatch(/\nreason: OpenRouter rate limit on every allowed model: deepseek\/deepseek-v4\.1-flash \(retry Rate limit exceeded: free-models-per-day\. Resets tomorrow\)\n/);
});

test("config models override the role defaults; a model for another provider is ignored", async () => {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  writeFileSync(join(repo.dir, "plan.md"), PLAN());
  writeFileSync(join(repo.dir, "cheapag.json"), JSON.stringify({ models: { implement: "opencode-go/glm-5.3", fallback: ["opencode-go/kimi-k3"], escalation: "openrouter/x/y" } }));
  const fake = await startFakeOpencode();
  onTestFinished(fake.close);
  const server = await startServer({ cwd: repo.dir, env: { CHEAPAG_OPENCODE_URL: fake.url }, logins: { "opencode-go": "k" } });
  onTestFinished(server.close);
  const text = await callText(server.client, "delegate", { plan: "plan.md", steps: "1" });
  expect(text).toContain("send: code from this repo → OpenCode Go: glm-5.3, qwen3.8-flash, deepseek-v4-pro (+fallbacks kimi-k3, deepseek-v4.1-flash)\n");
});

test("config models: the job runs on the configured implement model; a malformed models entry is a FAIL before any job", async () => {
  const { repo, fake, server, delegate } = await scenario({ scripts: [[EDIT, FINISH]] });
  writeFileSync(join(repo.dir, "cheapag.json"), JSON.stringify({ models: { implement: "opencode-go/glm-5.3" } }));
  expect(await delegate()).toMatch(/^OK /); // same provider: another model never asks for consent again
  expect(fake.recorded.sessions[0].model).toEqual({ providerID: "opencode-go", id: "glm-5.3" });

  writeFileSync(join(repo.dir, "cheapag.json"), JSON.stringify({ models: { fallback: "opencode-go/kimi-k3" } }));
  expect(await delegate()).toMatch(/^FAIL reason: .*cheapag\.json: models\.fallback must be a list of provider\/model names$/);
});

test("resolveWorkerRoute: tier config over the job's budget, then the caller's model and effort; no effort unless one is set", () => {
  const budget = { maxTurns: 25, reproByTurns: 30 };
  expect(resolveWorkerRoute({ tier: "light", source: "judge", budget })).toEqual({ tier: "light", maxTurns: 25, reproByTurns: 30, source: "judge" });
  expect(resolveWorkerRoute({
    tier: "standard", source: "judge", budget,
    configTiers: { standard: { model: "opencode-go/qwen3.7-plus", effort: "high", maxTurns: 41 } },
  })).toEqual({ tier: "standard", model: "opencode-go/qwen3.7-plus", effort: "high", maxTurns: 41, reproByTurns: 30, source: "judge" });
  expect(resolveWorkerRoute({
    tier: "hard", source: "override", model: "opencode-go/kimi-k3", effort: "max", budget,
    configTiers: { hard: { model: "opencode-go/glm-5.3", effort: "low", reproByTurns: 7, maxTurns: 42 } },
  })).toEqual({ tier: "hard", model: "opencode-go/kimi-k3", effort: "max", reproByTurns: 7, maxTurns: 42, source: "override" });
});

// ---- ticket 26: difficulty routing ----

test("tierModel: hard → models.hard ?? models.medium ?? implement; medium → models.medium ?? implement; easy or no hint → implement", () => {
  const ids = (models: ModelsConfig) => {
    const r = fullRoute("opencode-go", models);
    return [undefined, "easy", "medium", "hard"].map((d) => tierModel(r, d as Difficulty | undefined).id);
  };
  const flash = "deepseek-v4.1-flash";
  expect(ids({})).toEqual([flash, flash, flash, flash]); // no default tier model: the GLM-5.3 gain in 25 did not hold on the hard tier
  expect(ids({ medium: "opencode-go/glm-5.3" })).toEqual([flash, flash, "glm-5.3", "glm-5.3"]);
  expect(ids({ medium: "opencode-go/glm-5.3", hard: "opencode-go/kimi-k3" })).toEqual([flash, flash, "glm-5.3", "kimi-k3"]);
  expect(ids({ hard: "openrouter/x/y" })).toEqual([flash, flash, flash, flash]); // another provider's: ignored
  // the tier models are models the route may send code to, so consent (the CONSENT block, cheapag allow) names them
  expect(routeModels(fullRoute("opencode-go", { hard: "opencode-go/minimax-m3" })).map(modelName)).toContain("opencode-go/minimax-m3");
});

test("models.variants: a full model name's effort becomes the WorkerModel's variant; a model without an entry has none", () => {
  const route = fullRoute("opencode-go", { implement: "opencode-go/glm-5.3", variants: { "opencode-go/glm-5.3": "high" } });
  expect(route.implement.variant).toBe("high");
  expect(route.fallbacks.find((m) => m.id === "qwen3.7-plus")!.variant).toBeUndefined();
  expect(route.research!.variant).toBeUndefined();
  expect(fullRoute("opencode-go", { implement: "opencode-go/glm-5.3" }).implement.variant).toBeUndefined();
});

test("plan steps accept difficulty:; any other value is a plan error", () => {
  const plan = (d: string) => `# P\n## 1 a\nfiles: a.txt\ndone-when: done\ndifficulty: ${d}\n`;
  expect(parsePlan(plan("hard")).steps[0].fields.difficulty).toBe("hard");
  expect(() => parsePlan(plan("tricky"))).toThrow("step 1 (line 2): difficulty: must be easy, medium, hard or left out");
});

test("config: models.medium and models.hard take provider/model names; hard_tasks is delegate, self or sonnet (default delegate)", () => {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  const load = (config: object) => {
    writeFileSync(join(repo.dir, "cheapag.json"), JSON.stringify(config));
    return loadConfig(repo.dir);
  };
  expect(load({}).hard_tasks).toBe("delegate");
  expect(load({ models: { medium: "opencode-go/glm-5.3", hard: "opencode-go/kimi-k3" }, hard_tasks: "sonnet" }))
    .toMatchObject({ models: { medium: "opencode-go/glm-5.3", hard: "opencode-go/kimi-k3" }, hard_tasks: "sonnet" });
  expect(() => load({ models: { medium: "glm-5.3" } })).toThrow("models.medium must be a provider/model name");
  expect(() => load({ models: { hard: 3 } })).toThrow("models.hard must be a provider/model name");
  expect(() => load({ hard_tasks: "opus" })).toThrow("hard_tasks must be one of delegate, self, sonnet");
});

test("server instructions: one hint sentence, and hard_tasks adds its rule; every variant stays under the 4,096-character cut", () => {
  const hint = "Pass difficulty from the issue: time a new engineer needs to fix and test it, easy < 15 min, medium < 1 h, hard > 1 h.";
  const [delegate, self, sonnet] = (["delegate", "self", "sonnet"] as const).map((h) => instructions(h));
  for (const text of [delegate, self, sonnet]) {
    expect(text).toContain(hint);
    expect(text.length).toBeLessThan(4096);
  }
  expect(delegate).toContain(`${hint}\n`);
  expect(self).toContain(`${hint} For a hard task, do it yourself instead of delegating.\n`);
  expect(sonnet).toContain(`${hint} For a hard task, use your Agent tool with model: sonnet to implement it instead of delegating.\n`);
});

test("a difficulty hint routes the job to its tier model: model= in the headline, the hint on the record; a step's own key wins", async () => {
  const { repo, fake, server, record } = await scenario({ scripts: [[EDIT, FINISH], [EDIT, FINISH], [EDIT, FINISH]] });
  const { tools } = await server.client.listTools();
  expect(tools.find((t) => t.name === "delegate")!.inputSchema.properties!.difficulty).toMatchObject({ type: "string", enum: ["easy", "medium", "hard"] });
  writeFileSync(join(repo.dir, "cheapag.json"), JSON.stringify({ models: { medium: "opencode-go/glm-5.3" } }));
  allowRepo(repo.dir, homeEnv(server.home)); // a tier model changes the route, so consent is given again (ticket 27)
  const delegate = (args: Record<string, unknown>) => callText(server.client, "delegate", { plan: "plan.md", steps: "1", ...args });

  const medium = await delegate({ difficulty: "medium" });
  expect(medium.split("\n")[0]).toMatch(/^OK j\w{4} step=1 .* model=opencode-go\/glm-5\.3$/);
  expect(fake.recorded.sessions[0].model).toEqual({ providerID: "opencode-go", id: "glm-5.3" });
  expect(record(medium)).toMatchObject({ difficulty: "medium", models: { requested: "opencode-go/deepseek-v4.1-flash", final: "opencode-go/glm-5.3" } });

  const easy = await delegate({ difficulty: "easy" });
  expect(easy.split("\n")[0]).not.toContain("model=");
  expect(fake.recorded.sessions[1].model).toEqual({ providerID: "opencode-go", id: "deepseek-v4.1-flash" });

  // a plan step rated hard, no models.hard: the medium model, whatever the call said
  writeFileSync(join(repo.dir, "plan.md"), PLAN().replace("done-when:", "difficulty: hard\ndone-when:"));
  const hard = await delegate({ difficulty: "easy" });
  expect(hard.split("\n")[0]).toMatch(/ model=opencode-go\/glm-5\.3$/);
  expect(record(hard).difficulty).toBe("hard");
});

test("consent covers the tier models: the CONSENT block names them; one the allowlist leaves out runs its tier on the implement model", async () => {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  writeFileSync(join(repo.dir, "plan.md"), PLAN());
  writeFileSync(join(repo.dir, "cheapag.json"), JSON.stringify({ models: { hard: "opencode-go/kimi-k3" }, hard_tasks: "self" }));
  const fake = await startFakeOpencode();
  onTestFinished(fake.close);
  const unapproved = await startServer({ cwd: repo.dir, env: { CHEAPAG_OPENCODE_URL: fake.url }, logins: { "opencode-go": "k" } });
  onTestFinished(unapproved.close);
  // the repo's hard_tasks reaches the instructions, read at startup
  expect(unapproved.client.getInstructions()).toContain("For a hard task, do it yourself instead of delegating.");
  expect(await callText(unapproved.client, "delegate", { plan: "plan.md", steps: "1", difficulty: "hard" })).toContain("send: code from this repo → OpenCode Go: deepseek-v4.1-flash, kimi-k3, ");

  fake.script(EDIT, FINISH);
  const server = await startServer({ cwd: repo.dir, env: { CHEAPAG_OPENCODE_URL: fake.url }, logins: { "opencode-go": "k" }, allow: ["--models", "opencode-go/deepseek-v4.1-flash"] });
  onTestFinished(server.close);
  const text = await callText(server.client, "delegate", { plan: "plan.md", steps: "1", difficulty: "hard" });
  expect(text.split("\n")[0]).toMatch(/^OK .* cost=\$0\.000$/);
  expect(fake.recorded.sessions[0].model).toEqual({ providerID: "opencode-go", id: "deepseek-v4.1-flash" });
});

// ---- commandcode presets and role defaults ----

test("commandcode presets: cheapest and balanced implement on Flash, strongest on V4 Pro; roles default Flash with V4 Pro escalation", () => {
  const implement = (models: ModelsConfig) => modelName(fullRoute("commandcode", models).implement);
  expect(implement(PRESETS.commandcode.cheapest)).toBe("commandcode/deepseek/deepseek-v4.1-flash");
  expect(implement(PRESETS.commandcode.balanced)).toBe("commandcode/deepseek/deepseek-v4.1-flash");
  expect(implement(PRESETS.commandcode.strongest)).toBe("commandcode/deepseek/deepseek-v4-pro");

  const route = fullRoute("commandcode");
  expect(modelName(route.implement)).toBe("commandcode/deepseek/deepseek-v4.1-flash");
  expect(modelName(route.research!)).toBe("commandcode/deepseek/deepseek-v4.1-flash");
  expect(modelName(route.escalation!)).toBe("commandcode/deepseek/deepseek-v4-pro");
});

// ---- opencode (Zen) presets and role defaults ----

test("Ollama is listed 4th, after DeepSeek; the hosted providers keep their relative order, and the custom endpoint stays last", () => {
  expect(PROVIDERS.map((p) => p.id)).toEqual(["opencode-go", "openrouter", "deepseek", "ollama", "commandcode", "opencode", "local"]);
});

test("opencode (Zen) presets: cheapest and balanced implement on Flash, strongest on GLM; roles default Flash with V4 Pro escalation and no Go-only fallback", () => {
  const implement = (models: ModelsConfig) => modelName(fullRoute("opencode", models).implement);
  expect(implement(PRESETS.opencode.cheapest)).toBe("opencode/deepseek-v4.1-flash");
  expect(implement(PRESETS.opencode.balanced)).toBe("opencode/deepseek-v4.1-flash");
  expect(implement(PRESETS.opencode.strongest)).toBe("opencode/glm-5.3");
  expect(presetOf("opencode", PRESETS.opencode.strongest)).toBe("strongest");
  expect(presetOf("opencode", { implement: "opencode/kimi-k3" })).toBe("custom");

  const route = fullRoute("opencode");
  expect(modelName(route.escalation!)).toBe("opencode/deepseek-v4-pro");
  expect(modelName(route.research!)).toBe("opencode/qwen3.8-flash");
  expect(routeModels(route).map(modelName)).not.toContain("opencode/qwen3.7-plus");
  expect(routeModels(route).every((m) => m.providerID === "opencode")).toBe(true);
  expect(modelName(fullRoute("opencode", { implement: "opencode-go/glm-5.3" }).implement)).toBe("opencode/deepseek-v4.1-flash");
});

test("effectiveModels: the preset's models, with an explicit models role winning", () => {
  expect(effectiveModels("opencode-go", { preset: "strongest", models: {} })).toEqual(PRESETS["opencode-go"].strongest);
  expect(effectiveModels("opencode-go", { models: { medium: "opencode-go/glm-5.3" } })).toEqual({ medium: "opencode-go/glm-5.3" });
  expect(effectiveModels("opencode-go", { preset: "strongest", models: { implement: "opencode-go/kimi-k3" } }))
    .toEqual({ implement: "opencode-go/kimi-k3", medium: PRESETS["opencode-go"].strongest.medium });
});
