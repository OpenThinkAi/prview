import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDiff } from "../src/diff.ts";
import { SCHEMA, type Doc } from "../src/document.ts";
import { done, historyDir, submissionsFor } from "../src/history.ts";
import { submit, type HookRunner } from "../src/submit.ts";
import { load, save, type Review } from "../src/build.ts";
import { autoPrune, prune, retentionDays } from "../src/retention.ts";
import { ConfigError, parseConfig } from "../src/config.ts";

// Retention (AGT-2872): reviews done with and older than the window go, worktree and history; in-progress ones never do.
// $PRVIEW_HOME is a scratch directory; nothing is posted (no platform on the target).
let tmp = "", saved: string | undefined;
const H = () => join(tmp, "home");
beforeAll(() => { saved = process.env.PRVIEW_HOME; tmp = mkdtempSync(join(tmpdir(), "prview-retention-")); process.env.PRVIEW_HOME = H(); });
afterAll(() => { rmSync(tmp, { recursive: true, force: true }); if (saved === undefined) delete process.env.PRVIEW_HOME; else process.env.PRVIEW_HOME = saved; });

const files = parseDiff("");
const noHook: HookRunner = () => { throw new Error("the hook must not run"); };
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const daysAgo = (d: number) => new Date(NOW - d * DAY);

function review(slug: string): Review {
  const worktree = join(H(), slug);
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, "code.ts"), "the PR's code");
  const doc: Doc = {
    schema: SCHEMA, target: { repo: "o/r", base: "a".repeat(40), head: "b".repeat(40), title: "A change", body: "", label: "main..x" },
    plan: { summary: "", chapters: [], mechanical: [], by: "files" }, findings: [],
    human: { comments: [], visited: [], verdict: "approve" },
  };
  return { slug, repo: tmp, worktree, context: 3, created: "now", pos: { item: 0, line: 0 }, doc };
}
async function submitted(slug: string, ago: number): Promise<Review> {
  const r = review(slug);
  const res = await submit(r, files, { allowHook: false, hook: noHook, now: () => daysAgo(ago) });
  expect(res.ok).toBe(true);
  return r;
}

test("a submit that went through marks the review done with; any later save (opening it again) clears the mark", async () => {
  const r = await submitted("mark", 1);
  expect(load("mark").submitted).toBe(daysAgo(1).toISOString());
  save(load("mark"));
  expect(load("mark").submitted).toBeUndefined();
});

test("prune removes old submitted reviews (worktree, state, history) and old history of reviews already done; keeps in-progress ones", async () => {
  await submitted("old-sub", 40);
  await submitted("new-sub", 5);
  const reopened = await submitted("reopened", 40);
  save(reopened); // opened again after the submit: in progress
  save(review("never-submitted")); // never submitted
  await submitted("old-done", 45); done("old-done", false); // done: history kept, its newest submission 45 days old
  await submitted("new-done", 3); done("new-done", false);

  // A dry run lists, removes nothing.
  const dry = prune(30, { now: NOW, dryRun: true });
  expect(dry.map((p) => p.slug).sort()).toEqual(["old-done", "old-sub"]);
  expect(existsSync(join(H(), "old-sub.json"))).toBe(true);

  const p = prune(30, { now: NOW });
  expect(p.map((x) => [x.slug, x.review, x.submissions]).sort()).toEqual([["old-done", false, 1], ["old-sub", true, 1]]);
  expect(existsSync(join(H(), "old-sub.json"))).toBe(false);
  expect(existsSync(join(H(), "old-sub"))).toBe(false); // the worktree
  expect(existsSync(historyDir("old-sub"))).toBe(false);
  expect(existsSync(historyDir("old-done"))).toBe(false);
  // Kept: recent, in progress, never submitted.
  for (const s of ["new-sub", "reopened", "never-submitted"]) expect(existsSync(join(H(), `${s}.json`)), s).toBe(true);
  expect(submissionsFor("reopened")).toHaveLength(1);
  expect(submissionsFor("new-done")).toHaveLength(1);
  // --older-than 0: any age, still never an in-progress review; `keep` spares the named one.
  expect(prune(0, { now: NOW, keep: "new-sub" }).map((x) => x.slug)).toEqual(["new-done"]);
  expect(prune(0, { now: NOW }).map((x) => x.slug)).toEqual(["new-sub"]);
  expect(existsSync(join(H(), "reopened.json"))).toBe(true);
  expect(existsSync(join(H(), "never-submitted.json"))).toBe(true);
});

test("the automatic pass: 30 days by default, at most once a day, and 0 turns it off", async () => {
  rmSync(join(H(), "prune.json"), { force: true });
  await submitted("auto-a", 31);
  expect(autoPrune(() => 0, { now: NOW, env: {} })).toBeNull(); // retention_days = 0: kept forever
  expect(existsSync(join(H(), "auto-a.json"))).toBe(true);
  rmSync(join(H(), "prune.json"));
  expect(autoPrune(() => undefined, { now: NOW, env: { PRVIEW_RETENTION_DAYS: "0" } })).toBeNull(); // the env says 0
  expect(existsSync(join(H(), "auto-a.json"))).toBe(true);
  rmSync(join(H(), "prune.json"));
  const r = autoPrune(() => undefined, { now: NOW, env: {} });
  expect(r?.days).toBe(30);
  expect(r?.pruned.map((x) => x.slug)).toEqual(["auto-a"]);
  expect(JSON.parse(readFileSync(join(H(), "prune.json"), "utf8")).checked).toBe(NOW);
  // Within a day it does not run again.
  await submitted("auto-b", 60);
  expect(autoPrune(() => undefined, { now: NOW + DAY / 2, env: {} })).toBeNull();
  expect(existsSync(join(H(), "auto-b.json"))).toBe(true);
  expect(autoPrune(() => undefined, { now: NOW + DAY, env: {} })?.pruned.map((x) => x.slug)).toEqual(["auto-b"]);
});

test("the window: $PRVIEW_RETENTION_DAYS, else retention_days, else 30; bad values are refused", () => {
  expect(retentionDays(undefined, {})).toBe(30);
  expect(retentionDays(7, {})).toBe(7);
  expect(retentionDays(7, { PRVIEW_RETENTION_DAYS: "0" })).toBe(0);
  expect(() => retentionDays(7, { PRVIEW_RETENTION_DAYS: "-1" })).toThrow("PRVIEW_RETENTION_DAYS");
  expect(() => retentionDays(7, { PRVIEW_RETENTION_DAYS: "a week" })).toThrow("PRVIEW_RETENTION_DAYS");
  expect(parseConfig("retention_days = 0\n", null).retentionDays).toBe(0);
  expect(parseConfig("retention_days = 14\n", null).retentionDays).toBe(14);
  expect(parseConfig("", null).retentionDays).toBeUndefined();
  expect(() => parseConfig('retention_days = "30"\n', null)).toThrow(ConfigError);
  expect(() => parseConfig("retention_days = -3\n", null)).toThrow(ConfigError);
});

test("done says where the history is kept and for how long", async () => {
  await submitted("said", 1);
  expect(done("said", false, 0)).toContain(`kept 1 submission in ${historyDir("said")}, kept until removed (retention_days = 0)`);
});

test("done leaves the window out when it is not known (a config prview cannot read)", async () => {
  await submitted("unsaid", 1);
  expect(done("unsaid", false)).toBe(`removed unsaid · kept 1 submission in ${historyDir("unsaid")} (prview done --purge unsaid removes it now)`);
});

test("the automatic pass skips, and tries again next time, when the window cannot be read", async () => {
  rmSync(join(H(), "prune.json"), { force: true });
  await submitted("bad-config", 90);
  expect(autoPrune(() => { throw new ConfigError("config line 1: nope"); }, { now: NOW + 3 * DAY, env: {} })).toBeNull();
  expect(existsSync(join(H(), "prune.json"))).toBe(false);
  expect(existsSync(join(H(), "bad-config.json"))).toBe(true);
});

test("the pass never deletes a worktree outside $PRVIEW_HOME", async () => {
  const r = await submitted("outside", 90);
  const elsewhere = mkdtempSync(join(tmp, "elsewhere-"));
  writeFileSync(join(H(), "outside.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(H(), "outside.json"), "utf8")), worktree: elsewhere }));
  expect(prune(30, { now: NOW }).map((x) => x.slug)).not.toContain("outside");
  expect(existsSync(elsewhere)).toBe(true);
  expect(existsSync(join(H(), "outside.json"))).toBe(true);
  void r;
});
