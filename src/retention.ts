// Retention (AGT-2872): what a submitted review leaves under $PRVIEW_HOME (its worktree, a full copy of the PR's code;
// its state; every submitted document, private ignore notes included) does not stay forever. A review is pruned once
// it is done with and older than the window, 30 days unless `retention_days` (or $PRVIEW_RETENTION_DAYS) says
// otherwise; 0 keeps everything. Done with means one of:
//   - its last submit went through and nothing has been saved to it since (build.ts `submitted`): the review goes
//     (worktree, fetched refs, state) and so does its history; the age is that submit's time;
//   - `prview done` already removed it: its kept history goes, the age being its newest submission's.
// A review never submitted, opened again after its submit, or whose last submit failed is in progress: never pruned.
// The automatic pass runs at most once a day, from a command that works on reviews; `prview prune` runs it on demand.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { all, Fail, home, remove } from "./build.ts";
import { purgeHistory, slugs, submissionsFor } from "./history.ts";

export const DEFAULT_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const stampPath = () => join(home(), "prune.json");

/** The window in days: $PRVIEW_RETENTION_DAYS, else the config's retention_days, else 30. 0 keeps everything. */
export function retentionDays(configured: number | undefined, env: Record<string, string | undefined> = process.env): number {
  const raw = env.PRVIEW_RETENTION_DAYS;
  if (raw !== undefined && raw.trim() !== "") {
    if (!/^\d+$/.test(raw.trim()) || Number(raw) > 36500) throw new Fail("PRVIEW_RETENTION_DAYS must be a whole number of days from 0 to 36500 (0 keeps submitted reviews forever)");
    return Number(raw);
  }
  return configured ?? DEFAULT_RETENTION_DAYS;
}

/** One thing a prune removed (or, in a dry run, would remove). */
export type Pruned = { slug: string; review: boolean; submissions: number; at: string };

/**
 * Removes every review done with before `olderThanDays` days ago (0: any age) and its history; with `dryRun`, only lists
 * them. `keep` names a review to leave alone whatever its age (the one the command is about to open). Never throws for
 * one review: a review that cannot be removed is left for the next pass.
 */
export function prune(olderThanDays: number, opts: { now?: number; dryRun?: boolean; keep?: string } = {}): Pruned[] {
  const cutoff = (opts.now ?? Date.now()) - olderThanDays * DAY_MS;
  const old = (iso: string | undefined) => { const t = iso ? Date.parse(iso) : NaN; return !Number.isNaN(t) && t < cutoff; };
  const out: Pruned[] = [];
  const live = new Set<string>();
  for (const r of all()) {
    live.add(r.slug);
    if (r.slug === opts.keep || !old(r.submitted)) continue;
    // Unattended deletes only what prview made: a state file named for its slug, a worktree inside $PRVIEW_HOME.
    if (!existsSync(join(home(), `${r.slug}.json`)) || !resolve(r.worktree).startsWith(resolve(home()) + sep)) continue;
    const n = submissionsFor(r.slug).length;
    if (!opts.dryRun) {
      try { remove(r.slug); } catch { continue; }
      // The review is gone either way; history that cannot go now is an orphan the next pass takes.
      try { purgeHistory(r.slug); } catch {}
    }
    out.push({ slug: r.slug, review: true, submissions: n, at: r.submitted! });
  }
  for (const slug of slugs()) {
    // A review still on disk (in progress, or unreadable) keeps its history: a re-review reads it.
    if (live.has(slug) || slug === opts.keep || existsSync(join(home(), `${slug}.json`))) continue;
    let kept: ReturnType<typeof submissionsFor>;
    try { kept = submissionsFor(slug); } catch { continue; } // a name prview never wrote
    const newest = kept[0]?.at;
    if (!kept.length || !old(newest)) continue;
    if (!opts.dryRun) { try { purgeHistory(slug); } catch { continue; } }
    out.push({ slug, review: false, submissions: kept.length, at: newest! });
  }
  return out;
}

/** `2 reviews and 3 submissions`, for a one-line account of a prune. */
export function prunedText(p: Pruned[]): string {
  const reviews = p.filter((x) => x.review).length, subs = p.reduce((n, x) => n + x.submissions, 0);
  const s = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  return [reviews ? s(reviews, "review") : "", subs ? s(subs, "kept submission") : ""].filter(Boolean).join(" and ") || "nothing";
}

/**
 * The automatic pass: at most once a day (prune.json in $PRVIEW_HOME holds when it last ran), never with retention 0,
 * never when there is no $PRVIEW_HOME yet. What it removed, for the caller to mention; never throws.
 */
export function autoPrune(configured: () => number | undefined, opts: { now?: number; keep?: string; env?: Record<string, string | undefined> } = {}): { days: number; pruned: Pruned[] } | null {
  try {
    if (!existsSync(home())) return null;
    const now = opts.now ?? Date.now();
    try {
      const last = JSON.parse(readFileSync(stampPath(), "utf8"))?.checked;
      if (typeof last === "number" && last <= now && now - last < DAY_MS) return null;
    } catch {}
    const days = retentionDays(configured(), opts.env);
    const tmp = `${stampPath()}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ checked: now }));
    renameSync(tmp, stampPath());
    if (days === 0) return null;
    return { days, pruned: prune(days, { now, keep: opts.keep }) };
  } catch { return null; }
}
