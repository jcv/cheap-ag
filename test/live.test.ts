import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { createOpencodeClient, type Event } from "@opencode-ai/sdk/v2";
import { expect, onTestFinished, test } from "vitest";
import { opencodeBinary, opencodeEnvironment } from "../src/opencode.js";
import { killProcessGroup } from "../src/platform.js";
import { callText, slow, startServer, tempRepo } from "./harness.js";

/**
 * Opt-in live checks against the real bundled OpenCode and a real model. They cost money:
 *   CHEAPAG_LIVE=1 OPENROUTER_API_KEY=… npx vitest run test/live.test.ts --silent=false
 * The product never reads that variable (ADR-0004): the harness seeds it as a saved login in the hermetic store.
 * Each test prints what it observed and spent, for the ticket ledger.
 */
const key = process.env.OPENROUTER_API_KEY;
const live = test.skipIf(!process.env.CHEAPAG_LIVE || !key);
/** The delegate and judge checks also run direct against DeepSeek when DEEPSEEK_API_KEY is set, to compare spend by path. */
const PROVIDER_KEYS = { openrouter: key, deepseek: process.env.DEEPSEEK_API_KEY };
const liveProviders = (Object.entries(PROVIDER_KEYS) as [string, string | undefined][]).filter(([, k]) => process.env.CHEAPAG_LIVE && k);
const perProvider = liveProviders.length ? test.each(liveProviders) : test.skip.each([["none", undefined]]);

perProvider("a one-step delegate on %s lands OK, uncommitted", async (provider, providerKey) => {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  mkdirSync(join(repo.dir, ".plan"));
  writeFileSync(join(repo.dir, ".plan", "live.md"), [
    "# Live smoke",
    "## 1 greeting file",
    "files: hello.txt",
    "do: create hello.txt containing exactly the line: hello from cheapag",
    "done-when: `grep -qx \"hello from cheapag\" hello.txt` succeeds",
    "",
  ].join("\n"));
  const server = await startServer({ cwd: repo.dir, logins: { [provider]: providerKey! }, allow: [] });
  onTestFinished(server.close);

  const progress: string[] = [];
  const result = await server.client.callTool({ name: "delegate", arguments: { plan: ".plan/live.md", steps: "1" } }, undefined, {
    onprogress: (p) => void progress.push(p.message ?? ""),
    timeout: 300_000,
  });
  const text = (result.content as { text: string }[])[0].text;
  console.log(`LIVE ${provider} delegate block:\n${text}\nprogress: ${JSON.stringify(progress)}`);
  const spend = join(server.home, "state", "cheapag", "spend.jsonl");
  console.log(`LIVE ${provider} delegate spend ledger: ${existsSync(spend) ? readFileSync(spend, "utf8").trim() : "(none)"}`);
  expect(text).toMatch(/^OK j[0-9a-z]{4} step=1 .* tests=pass /);
  const reported = !text.includes("worker did not report");
  expect(readFileSync(join(repo.dir, "hello.txt"), "utf8").trim()).toBe("hello from cheapag");
  expect(repo.git("log", "--oneline").trim().split("\n")).toHaveLength(1);
  expect(repo.git("status", "--porcelain", "--", "hello.txt")).toBe("?? hello.txt\n");

  // protocol facts ticket 03 inferred from the SDK types, as observed on the real server
  const job = text.match(/^OK (j[0-9a-z]{4})/)![1];
  // a settled job's log is compressed (ticket 49)
  const log = join(repo.dir, ".cheapag", "jobs", job, "events.jsonl");
  const events = (existsSync(log) ? readFileSync(log, "utf8") : gunzipSync(readFileSync(`${log}.gz`)).toString("utf8")).trim().split("\n").map((l) => JSON.parse(l) as Event);
  const costs = new Map<string, number[]>();
  for (const e of events) if (e.type === "message.updated" && e.properties.info.role === "assistant") costs.set(e.properties.info.id, [...(costs.get(e.properties.info.id) ?? []), e.properties.info.cost]);
  const finish = events.find((e) => e.type === "message.part.updated" && e.properties.part.type === "tool" && e.properties.part.tool === "finish" && e.properties.part.state.status === "completed");
  const calls = events.flatMap((e) => (e.type === "message.part.updated" && e.properties.part.type === "tool" && e.properties.part.state.status !== "pending" && e.properties.part.state.status !== "running" ? [`${e.properties.part.tool}:${e.properties.part.state.status}:${JSON.stringify(e.properties.part.state.input).slice(0, 80)}`] : []));
  console.log(`LIVE tool calls: ${JSON.stringify([...new Set(calls)])}`);
  console.log(`LIVE message.updated cost series per assistant message: ${JSON.stringify([...costs.values()])}`);
  console.log(`LIVE finish part state.input: ${JSON.stringify(finish && (finish.properties as any).part.state.input)}`);
  console.log(`LIVE event types: ${JSON.stringify([...new Set(events.map((e) => e.type))])}`);
  // a real model sometimes just stops after checking its work; the placeholder covers that, so this is logged, not
  // asserted. That `finish` is allowed at all is pinned in delegate.test.ts.
  console.log(`LIVE worker called finish: ${reported}`);
}, slow(300_000));

perProvider("the pre-flight judge on %s: sandboxed StructuredOutput verdicts, latency, fail-open rate and spend", async (provider, providerKey) => {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  mkdirSync(join(repo.dir, ".plan"));
  const tasks = [
    "## 1 typo\nfiles: README.md\ndo: fix the typo 'fixtrue' in README.md\ndone-when: `test -f README.md`",
    "## 1 flag\nfiles: src/cli.ts\ndo: add a --verbose flag to the CLI argument parser and print parsed options when it is set\ndone-when: `test -f src/cli.ts`",
    "## 1 cache\nfiles: src/store.ts, src/cache.ts, src/api.ts\ndo: replace the in-memory store with a write-through LRU cache shared across API handlers, keeping reads consistent under concurrent writes\ndone-when: `test -f src/cache.ts`",
  ];
  const server = await startServer({ cwd: repo.dir, logins: { [provider]: providerKey! }, allow: [] });
  onTestFinished(server.close);
  const ledger = join(server.home, "state", "cheapag", "spend.jsonl");
  const lines = () => (existsSync(ledger) ? readFileSync(ledger, "utf8").trim().split("\n").filter(Boolean) : []);
  const observed: { route: any; ms: number; judgeSpend: string[] }[] = [];
  for (const [i, body] of tasks.entries()) {
    writeFileSync(join(repo.dir, ".plan", `judge${i}.md`), `# Judge ${i}\n${body}\n`);
    await new Promise((r) => setTimeout(r, 1_000)); // a cancelled job's own spend lands before the mark
    const mark = lines().length;
    const started = Date.now();
    const text = await callText(server.client, "delegate", { plan: `.plan/judge${i}.md`, steps: "1", wait: false });
    const job = text.match(/(j[0-9a-z]{4})/)![1];
    const request = join(repo.dir, ".cheapag", "jobs", job, "request.json");
    let route: any;
    while (!route && Date.now() - started < 60_000) {
      await new Promise((r) => setTimeout(r, 100));
      route = existsSync(request) ? JSON.parse(readFileSync(request, "utf8")).route : undefined;
    }
    // the judge's spend is in the ledger before its route is written, and the worker has not run yet
    observed.push({ route, ms: Date.now() - started, judgeSpend: lines().slice(mark) });
    await callText(server.client, "jobs", { action: "cancel", job }).catch(() => "");
  }
  console.log(`LIVE ${provider} judge routes: ${JSON.stringify(observed)}`);
  console.log(`LIVE ${provider} spend ledger after cancels: ${lines().join("\n") || "(none)"}`);
  for (const o of observed) expect(o.route).toBeDefined();
  // at least one real verdict: StructuredOutput works under the judge's deny-all ruleset
  expect(observed.some((o) => o.route.source === "judge")).toBe(true);
}, slow(300_000));

live("abort on a real session: observed event sequence", async () => {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  const server = await startServer({ cwd: repo.dir, logins: { openrouter: key! }, allow: [] });
  onTestFinished(server.close);
  expect(await callText(server.client, "ping")).toMatch(/^OK .* provider=openrouter via=login preset=\w+$/);

  // a second, test-owned OpenCode on the config ping just generated, so the test holds the password
  const config = join(repo.dir, ".cheapag", "opencode");
  const opencode = spawn(opencodeBinary(), ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    detached: true,
    // same hermetic credential store the server uses
    env: { ...process.env, XDG_DATA_HOME: join(server.home, "data"), OPENCODE_SERVER_PASSWORD: "live", ...opencodeEnvironment(config, process.env) },
  });
  onTestFinished(() => killProcessGroup(opencode.pid, "SIGKILL"));
  const url = await new Promise<string>((resolve, reject) => {
    opencode.stdout.on("data", (d) => {
      const m = String(d).match(/(http:\/\/\S+)/);
      if (m) resolve(m[1]);
    });
    opencode.on("error", reject);
    opencode.on("exit", (code) => reject(new Error(`opencode serve exited (${code}) before listening`)));
  });
  const client = createOpencodeClient({ baseUrl: url, directory: repo.dir, headers: { authorization: `Basic ${Buffer.from("opencode:live").toString("base64")}` } });
  const { stream } = await client.event.subscribe({ directory: repo.dir });
  await stream.next();
  const session = (await client.session.create({ directory: repo.dir, agent: "cheapag-worker", model: { providerID: "openrouter", id: "deepseek/deepseek-v4.1-flash" } })).data!;
  await client.session.promptAsync({ sessionID: session.id, directory: repo.dir, parts: [{ type: "text", text: "Write a 400-word story about a lighthouse. Do not use tools." }] });

  const seen: string[] = [];
  let aborted = false;
  for await (const raw of stream) {
    const e = raw as Event;
    if ((e.properties as { sessionID?: string }).sessionID !== session.id) continue;
    seen.push(e.type === "session.status" ? `session.status:${e.properties.status.type}` : e.type === "session.error" ? `session.error:${(e.properties.error as any)?.name}` : e.type);
    if (!aborted && e.type === "message.part.updated") {
      aborted = true;
      seen.push("--abort--");
      await client.session.abort({ sessionID: session.id, directory: repo.dir });
    }
    if (aborted && e.type === "session.idle") break;
  }
  console.log(`LIVE abort sequence: ${JSON.stringify(seen.filter((t, i) => t !== seen[i - 1] || !t.startsWith("message.part")))}`);
  expect(seen).toContain("session.idle");
}, slow(120_000));

live("a worker question → BLOCKED; after a long wait a free-text reply resumes the same session and lands", async () => {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  mkdirSync(join(repo.dir, ".plan"));
  writeFileSync(join(repo.dir, ".plan", "ask.md"), [
    "# Live question",
    "## 1 named greeting",
    "files: greeting.txt",
    "do: BEFORE writing anything, use the question tool to ask which name to greet, with the options Ada and Linus.",
    "  Then create greeting.txt containing exactly: hello <name>",
    "done-when: `test -s greeting.txt`",
    "",
  ].join("\n"));
  const server = await startServer({ cwd: repo.dir, logins: { openrouter: key! }, allow: [] });
  onTestFinished(server.close);
  const call = async (name: string, args: Record<string, string>) =>
    ((await server.client.callTool({ name, arguments: args }, undefined, { timeout: 300_000 })).content as { text: string }[])[0].text;

  const blocked = await call("delegate", { plan: ".plan/ask.md", steps: "1" });
  console.log(`LIVE blocked block:\n${blocked}`);
  expect(blocked).toMatch(/^BLOCKED j[0-9a-z]{4} step=1 /);
  const job = blocked.match(/^BLOCKED (j[0-9a-z]{4})/)![1];
  await new Promise((r) => setTimeout(r, 30_000)); // an idle event stream held open across a slow answer
  const done = await call("reply", { job, answer: "Grace" }); // free text, not one of the options
  console.log(`LIVE after reply:\n${done}`);
  expect(done).toMatch(new RegExp(`^OK ${job} step=1 .* tests=pass `));
  expect(readFileSync(join(repo.dir, "greeting.txt"), "utf8").trim()).toBe("hello Grace");
}, slow(300_000));

live("research answers from the main checkout with refs, read-only", async () => {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, "src", "auth.ts"), "export function login(user: string) {\n  return user === \"admin\";\n}\n");
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "auth");
  const before = repo.git("status", "--porcelain", "--untracked-files=all");
  const server = await startServer({ cwd: repo.dir, logins: { openrouter: key! }, allow: [] });
  onTestFinished(server.close);
  const text = ((await server.client.callTool({ name: "research", arguments: { question: "Where is the login function defined, and what does it return?" } }, undefined, { timeout: 300_000 })).content as { text: string }[])[0].text;
  console.log(`LIVE research block:\n${text}`);
  expect(text).toMatch(/^(ANSWER|UNSURE) r[0-9a-z]{4} /);
  expect(text).toContain("src/auth.ts");
  expect(repo.git("status", "--porcelain", "--untracked-files=all")).toBe(before); // read-only (.cheapag is excluded)
}, slow(300_000));

live("a landing conflict on a real model: one redo in the same session (worktree recreated) → OK redo=1, or CONFLICT", async () => {
  const repo = tempRepo(); // README.md is tracked: "# fixture"
  onTestFinished(repo.cleanup);
  mkdirSync(join(repo.dir, ".plan"));
  writeFileSync(join(repo.dir, ".plan", "redo.md"), [
    "# Live redo",
    "## 1 title",
    "files: README.md",
    "do: replace the first line of README.md with exactly: # Cheap Agent",
    "done-when: `grep -q 'Cheap Agent' README.md` succeeds",
    "",
  ].join("\n"));
  const server = await startServer({ cwd: repo.dir, logins: { openrouter: key! }, allow: [] });
  onTestFinished(server.close);
  const pending = server.client.callTool({ name: "delegate", arguments: { plan: ".plan/redo.md", steps: "1" } }, undefined, { timeout: 300_000 });
  // the developer edits the same line in the main checkout once the worker has made its change, before it lands
  const worktrees = join(repo.dir, ".cheapag", "worktrees");
  await new Promise<void>((resolve) => {
    const poll = setInterval(() => {
      const [job] = existsSync(worktrees) ? readdirSync(worktrees) : [];
      if (job && readFileSync(join(worktrees, job, "README.md"), "utf8").includes("Cheap Agent")) {
        clearInterval(poll);
        writeFileSync(join(repo.dir, "README.md"), "# Mine\n");
        resolve();
      }
    }, 20);
  });
  const text = ((await pending).content as { text: string }[])[0].text;
  console.log(`LIVE redo block:\n${text}`);
  expect(text).toMatch(/^(OK j[0-9a-z]{4} .* redo=1|CONFLICT j[0-9a-z]{4} )/);
  if (text.startsWith("CONFLICT")) expect(readFileSync(join(repo.dir, "README.md"), "utf8")).toBe("# Mine\n"); // untouched
}, slow(300_000));
