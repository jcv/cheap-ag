import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { hermeticHome, homeEnv, tempRepo } from "./harness.js";

/** Config validation for keys that only the user config may set. */

function setup(user: object, repoConfig?: object) {
  const h = hermeticHome({});
  const file = join(h.home, "config", "cheapag", "config.json");
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(user));
  for (const [key, value] of Object.entries(homeEnv(h.home))) if (key.startsWith("XDG_")) vi.stubEnv(key, value);
  const repo = tempRepo();
  onTestFinished(() => { vi.unstubAllEnvs(); repo.cleanup(); });
  if (repoConfig) writeFileSync(join(repo.dir, "cheapag.json"), JSON.stringify(repoConfig));
  return { dir: repo.dir, file };
}

test("preset: a user config preset loads, an unknown one names the allowed values, a repo cannot set it", () => {
  expect(loadConfig(setup({ preset: "balanced" }).dir).preset).toBe("balanced");
  expect(() => loadConfig(setup({ preset: "fast" }).dir)).toThrow("preset must be one of cheapest, balanced, strongest");
  expect(() => loadConfig(setup({}, { preset: "balanced" }).dir)).toThrow(/preset can only be set in .*config\.json/);
});

test("models.variants: a map of full model names to efforts loads; a non-string effort is refused", () => {
  const variants = { "opencode-go/deepseek-v4.1-flash": "high", "opencode-go/glm-5.3": "max" };
  expect(loadConfig(setup({ models: { variants } }).dir).models.variants).toEqual(variants);
  expect(() => loadConfig(setup({ models: { variants: { "opencode-go/glm-5.3": 2 } } }).dir))
    .toThrow('models.variants must map provider/model names to an effort, e.g. {"opencode-go/deepseek-v4.1-flash": "high"}');
});

test("tiers and judgeEnabled stay optional, merge across user and repo config, and validate their values", () => {
  expect(loadConfig(setup({}).dir)).toMatchObject({ judgeEnabled: true });
  expect(loadConfig(setup({}).dir).tiers).toBeUndefined();
  const merged = setup(
    { tiers: { light: { effort: "high", reproByTurns: 8, maxTurns: 31 } }, judgeEnabled: false },
    { tiers: { light: { model: "opencode-go/qwen3.7-plus", maxTurns: 12 }, hard: { effort: "max" } } },
  );
  expect(loadConfig(merged.dir)).toMatchObject({
    judgeEnabled: false,
    tiers: {
      light: { model: "opencode-go/qwen3.7-plus", effort: "high", reproByTurns: 8, maxTurns: 12 },
      hard: { effort: "max" },
    },
  });
  expect(() => loadConfig(setup({ judgeEnabled: "no" }).dir)).toThrow("judgeEnabled must be true or false");
  expect(() => loadConfig(setup({ tiers: { light: { effort: "extreme" } } }).dir)).toThrow("tiers.light.effort must be one of low, medium, high, max");
  expect(() => loadConfig(setup({ tiers: { standard: { maxTurns: 0 } } }).dir)).toThrow("tiers.standard.maxTurns must be a positive whole number");
  expect(() => loadConfig(setup({ tiers: { hrad: { effort: "max" } } }).dir)).toThrow("tiers.hrad is not a tier; use light, standard, hard");
  expect(() => loadConfig(setup({ tiers: { hard: { max_turns: 90 } } }).dir)).toThrow("tiers.hard.max_turns is not a setting; use model, effort, reproByTurns, maxTurns");
  expect(() => loadConfig(setup({ tiers: { hard: { model: "qwen3.7-plus" } } }).dir)).toThrow("tiers.hard.model must be a provider/model name");
});

test("on_blocked_command: ask is the default; deny stays; anything else is named", () => {
  expect(loadConfig(setup({}).dir).on_blocked_command).toBe("ask");
  expect(loadConfig(setup({ on_blocked_command: "deny" }).dir).on_blocked_command).toBe("deny");
  expect(() => loadConfig(setup({ on_blocked_command: "bogus" }).dir)).toThrow("on_blocked_command must be one of ask, deny");
});

test("takeover: ask is the default; sonnet and self stay; an unknown mode names all three", () => {
  expect(loadConfig(setup({}).dir).takeover).toBe("ask");
  expect(loadConfig(setup({ takeover: "sonnet" }).dir).takeover).toBe("sonnet");
  expect(loadConfig(setup({ takeover: "self" }).dir).takeover).toBe("self");
  expect(() => loadConfig(setup({ takeover: "bogus" }).dir)).toThrow("takeover must be one of sonnet, self, ask");
});
