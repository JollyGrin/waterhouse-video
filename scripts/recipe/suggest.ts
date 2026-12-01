/**
 * Suggestions (#64): a teammate's change to an interview, worked out exactly (raw times)
 * and saved as one new file; Dean accepts or rejects each one.
 *
 * A suggestion file never changes after it's made, and a teammate's branch only ever adds
 * one: so teammates never get in each other's way, and Dean picks each change on its own.
 * Accepting applies it to the recipe (edit.json, reels/) and records the verdict in
 * reviewed.json; rejecting records the verdict only.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../template-media";
import { gather, type Found } from "./branches";
import { git } from "./pin";
import { buildDecisions, locateRaw } from "./render";
import {
  applyChange,
  cleanRangeToRaw,
  cleanToEdit,
  clock,
  describe,
  editToClean,
  editVersion,
  fileProblems,
  keptWords,
  localWords,
  phraseSpan,
  rawSpanToClean,
  rawToClean,
  readReviewed,
  readSession,
  sessionDir,
  snapEdge,
  timeline,
  TIMES,
  transcriptFile,
  transcriptWords,
  writeReviewed,
  writeSession,
  type Change,
  type RawWord,
  type Session,
  type Suggestion,
} from "./recipe";

/** Today on this computer, yyyy-mm-dd. */
export const today = () => new Date().toLocaleDateString("sv-SE");
export const who = (root = ROOT) => git(["config", "user.name"], root).out || "someone";
export const nameSlug = (n: string) => n.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 20) || "someone";

/**
 * This computer's words for the interview (raw time), building them when needed: from the
 * transcript if there is one, else from the raw recording (transcribed once). null when
 * neither is here: then a suggestion can only be a note, or a cut by edit time.
 */
export function wordsFor(s: Session, opts: { recording?: string; root?: string; need?: boolean } = {}): RawWord[] | null {
  const root = opts.root ?? ROOT;
  const have = localWords(s.id, root);
  if (have && !opts.recording) return have;
  let raw: string | null = null;
  try {
    raw = locateRaw(s, opts.recording, root);
  } catch (err) {
    if (!existsSync(transcriptFile(s.id, root))) {
      if (opts.need) throw err;
      return null;
    }
  }
  buildDecisions(s, raw, root);
  return localWords(s.id, root);
}

export type SuggestInput = {
  id: string;
  by?: string;
  why: string;
  /** A cut, in edit time. */
  cut?: [number, number];
  reel?: string;
  /** reel: which clip (1-based) to swap or take out; none = add one. */
  replace?: number;
  remove?: number;
  add?: boolean;
  /** reel: the new clip as an edit-time range, or by its first (and last) words. */
  edit?: [number, number];
  phrase?: string;
  until?: string;
  /** Edit time to pick the right one when the words come up more than once. */
  near?: number;
  shot?: string;
  /** A caption fix: "Marlo=Marlowe", every occurrence, or only the one at `at` (edit time). */
  fix?: string;
  at?: number;
  note?: string;
  recording?: string;
  root?: string;
  dryRun?: boolean;
};

/** Raw pieces for an edit-time range, edges moved into pauses when the words are here. */
function editRangeToRaw(s: Session, range: [number, number], words: RawWord[] | null): { raw: [number, number][]; snapped: boolean } {
  const tm = timeline(s.edit);
  const [a, b] = range.map((t) => editToClean(s.edit, t));
  if (a < 0) throw new Error(`${clock(range[0])} is still the intro (the interview starts at ${clock(s.edit.edit_offset_s)} of the edit)`);
  if (b > tm.total + 0.05) throw new Error(`the edit is only ${clock(cleanToEdit(s.edit, tm.total))} long`);
  const { raw, inserts } = cleanRangeToRaw(tm, a, Math.min(b, tm.total));
  if (!raw.length) throw new Error(`${clock(range[0])}–${clock(range[1])} of the edit is ${inserts ? "an inserted clip or title card" : "nothing"}: nothing of the interview to change`);
  if (!words) return { raw, snapped: false };
  const kept = keptWords(tm, words);
  raw[0][0] = snapEdge(raw[0][0], kept);
  raw[raw.length - 1][1] = snapEdge(raw[raw.length - 1][1], kept);
  return { raw: raw.filter(([x, y]) => y - x > 0.01), snapped: true };
}

/** A cut ends what plays at its start and starts it again at its end: the edges snap the other way round. */
function cutRaw(s: Session, range: [number, number], words: RawWord[] | null): { raw: [number, number][]; snapped: boolean } {
  const tm = timeline(s.edit);
  const [a, b] = range.map((t) => editToClean(s.edit, t));
  if (a < 0) throw new Error(`${clock(range[0])} is still the intro (the interview starts at ${clock(s.edit.edit_offset_s)} of the edit)`);
  const { raw } = cleanRangeToRaw(tm, a, Math.min(b, tm.total));
  if (!raw.length) throw new Error(`${clock(range[0])}–${clock(range[1])} of the edit has nothing of the interview to cut`);
  if (!words) return { raw, snapped: false };
  const kept = keptWords(tm, words);
  raw[0][0] = snapEdge(raw[0][0], kept);
  raw[raw.length - 1][1] = snapEdge(raw[raw.length - 1][1], kept);
  return { raw: raw.filter(([x, y]) => y - x > 0.01), snapped: true };
}

export function buildChange(s: Session, input: SuggestInput, words: RawWord[] | null): Change {
  const kinds = [input.cut, input.reel, input.fix, input.note].filter((x) => x !== undefined).length;
  if (kinds !== 1) throw new Error("a suggestion is one thing: a cut, a reel change, a caption fix or a note");
  if (input.note !== undefined) return { type: "note" };

  if (input.cut) return { type: "cut", ...cutRaw(s, input.cut, words) };

  if (input.fix) {
    const m = input.fix.match(/^\s*([^=]+?)\s*=\s*([^=]+?)\s*$/);
    if (!m) throw new Error(`"${input.fix}": say the fix as wrong=right, like Marlo=Marlowe`);
    const [, from, to] = m;
    if (input.at === undefined) return { type: "word", from, to };
    if (!words) throw new Error("to fix one word at a time I need the words (the raw recording); without it the fix can be for every occurrence");
    const tm = timeline(s.edit);
    const near = editToClean(s.edit, input.at);
    const rx = new RegExp(`^\\W*${from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\W*$`, "i");
    const hits = keptWords(tm, words)
      .filter((w) => rx.test(w.word))
      .map((w) => ({ w, d: Math.abs((rawToClean(tm, w.start, "start") ?? Infinity) - near) }))
      .sort((x, y) => x.d - y.d);
    if (!hits.length || hits[0].d > 10) throw new Error(`there's no "${from}" in the captions near ${clock(input.at)} of the edit`);
    return { type: "word", from, to, raw: hits[0].w.start };
  }

  // a reel change
  const slug = input.reel!;
  const r = s.reels[slug];
  if (!r) throw new Error(`"${s.id}" has no reel "${slug}" (it has: ${Object.keys(s.reels).join(", ") || "none"})`);
  const clip = (n: number) => {
    if (!(n >= 1 && n <= r.spans.length)) throw new Error(`reel "${slug}" has clips 1 to ${r.spans.length}`);
    return r.spans[n - 1];
  };
  if ([input.replace !== undefined, input.remove !== undefined, !!input.add].filter(Boolean).length !== 1)
    throw new Error("for a reel, say which: swap a clip (--replace <clip>), add one (--add) or take one out (--remove <clip>)");
  if (input.remove !== undefined) return { type: "reel-remove", reel: slug, old: clip(input.remove).raw };
  let raw: [number, number];
  let snapped: boolean;
  if (input.phrase) {
    if (!words) throw new Error("finding the bit by its words needs the raw recording (or its transcript) on this computer");
    const tm = timeline(s.edit);
    const near = input.near === undefined ? undefined : editToClean(s.edit, input.near);
    const kept = keptWords(tm, words);
    // nearRaw: the raw time at that point of the edit
    const nearRaw = near === undefined ? undefined : cleanRangeToRaw(tm, Math.max(0, near), Math.max(0, near) + 0.01).raw[0]?.[0];
    const [a, b] = phraseSpan(kept, input.phrase, input.until, nearRaw);
    raw = [snapEdge(a, kept), snapEdge(b, kept)];
    snapped = true;
  } else if (input.edit) {
    const got = editRangeToRaw(s, input.edit, words);
    if (got.raw.length !== 1 && !got.raw.every((p, i) => i === 0 || p[0] >= got.raw[i - 1][1])) throw new Error("that part of the edit isn't one piece of the interview");
    raw = [got.raw[0][0], got.raw[got.raw.length - 1][1]];
    snapped = got.snapped;
  } else throw new Error("which bit? give it as a time range of the edit, or by its first (and last) words");
  const shot = input.shot ?? (input.replace !== undefined ? clip(input.replace).shot : undefined);
  if (input.replace !== undefined) return { type: "reel-replace", reel: slug, old: clip(input.replace).raw, raw, ...(shot ? { shot } : {}), snapped };
  return { type: "reel-add", reel: slug, raw, ...(shot ? { shot } : {}), snapped };
}

/** Works out the change, checks it applies and holds nothing private, saves the suggestion file. */
export function suggest(input: SuggestInput): { sug: Suggestion; file: string; effect: string } {
  const root = input.root ?? ROOT;
  const s = readSession(input.id, root);
  const needWords = !!(input.phrase || input.at !== undefined);
  const words = input.note !== undefined && !needWords ? null : wordsFor(s, { recording: input.recording, root, need: needWords });
  const change = buildChange(s, input, words);
  const after = applyChange(s, change); // throws if it doesn't fit
  const by = input.by ?? who(root);
  const what = input.note !== undefined ? input.note.trim() : describe(s, change);
  const date = today();
  const dir = join(sessionDir(s.id, root), "suggestions");
  let n = 1;
  const idOf = (k: number) => `${date.replace(/-/g, "")}-${nameSlug(by)}-${k}`;
  while (existsSync(join(dir, `${idOf(n)}.json`))) n++;
  const sug: Suggestion = { _times: TIMES, id: idOf(n), by, on: date, what, why: input.why.trim(), change, base: editVersion(s.edit) };
  const file = join(dir, `${sug.id}.json`);
  const problems = fileProblems(`sessions/${s.id}/suggestions/${sug.id}.json`, JSON.stringify(sug), transcriptWords(s.id, root));
  if (problems.length) throw new Error(`Not saved:\n  ${problems.join("\n  ")}`);
  if (!input.dryRun) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify(sug, null, 1) + "\n");
  }
  return { sug, file, effect: effect(s, after) };
}

/** What a change does to the edit's length and the reels, in plain words. */
export function effect(before: Session, after: Session): string {
  const len = (x: Session) => timeline(x.edit).total;
  const parts: string[] = [];
  const d = len(after) - len(before);
  if (Math.abs(d) > 0.01) parts.push(`the edit goes from ${clock(cleanToEdit(before.edit, len(before)))} to ${clock(cleanToEdit(after.edit, len(after)))}`);
  // a reel plays its spans as the edit has them, so a cut can shorten a reel too
  const reelLen = (x: Session, slug: string) => {
    const tm = timeline(x.edit);
    return (x.reels[slug]?.spans ?? []).reduce((n, sp) => {
      const [a, b] = rawSpanToClean(tm, sp.raw);
      return n + b - a;
    }, 0);
  };
  for (const slug of Object.keys(after.reels)) {
    const a = reelLen(after, slug);
    const b = reelLen(before, slug);
    if (Math.abs(a - b) > 0.05 || JSON.stringify(after.reels[slug].spans) !== JSON.stringify(before.reels[slug]?.spans))
      parts.push(`reel "${slug}" goes from ${b.toFixed(1)} s to ${a.toFixed(1)} s`);
  }
  if (after.edit.word_fixes.length !== before.edit.word_fixes.length) parts.push("the captions change");
  return parts.length ? parts.join("; ") : "no change to the recipe (a note)";
}

/** A change worked out without the words (a teammate without the raw): its edges moved into pauses now, if the words are here. */
export function snapLate(s: Session, change: Change, words: RawWord[] | null): Change {
  if (!words || !("snapped" in change) || change.snapped) return change;
  const kept = keptWords(timeline(s.edit), words);
  if (change.type === "cut") {
    const raw = change.raw.map((r) => [...r] as [number, number]);
    raw[0][0] = snapEdge(raw[0][0], kept);
    raw[raw.length - 1][1] = snapEdge(raw[raw.length - 1][1], kept);
    return { ...change, raw, snapped: true };
  }
  return { ...change, raw: [snapEdge(change.raw[0], kept), snapEdge(change.raw[1], kept)], snapped: true };
}

/** One suggestion as Dean reads it. */
export function line(f: Found, n?: number): string {
  const by = `${f.sug.by}, ${f.sug.on}`;
  const where = f.pr ? ` [pull request #${f.pr.number}]` : f.where.includes("here") ? "" : ` [on ${f.where.filter((w) => w !== "main").join(", ") || "the shared version"}]`;
  return `${n !== undefined ? `${n}. ` : ""}${f.sug.what}. Why: ${f.sug.why} (${by}; ${f.sug.id})${where}${f.differs ? " (changed after it was made: check it)" : ""}`;
}

/** Accept or reject suggestions by id, in order; accepted ones are applied to the recipe. */
export function decide(
  id: string,
  ids: string[],
  status: "accepted" | "rejected",
  opts: { by?: string; why?: string; root?: string; fetch?: boolean; recording?: string } = {},
): string[] {
  const root = opts.root ?? ROOT;
  const { found } = gather(id, { root, fetch: opts.fetch });
  const byId = new Map(found.map((f) => [f.sug.id, f]));
  const reviewed = readReviewed(id, root);
  let s = readSession(id, root);
  // a change worked out without the words gets its edges moved into pauses here: build them if the raw is here
  const unsnapped = status === "accepted" && ids.some((sid) => {
    const c = byId.get(sid)?.sug.change;
    return !!c && "snapped" in c && !c.snapped;
  });
  const words = unsnapped ? wordsFor(s, { recording: opts.recording, root }) : localWords(id, root);
  const out: string[] = [];
  for (const sid of ids) {
    const f = byId.get(sid);
    if (!f) throw new Error(`there's no suggestion "${sid}" for ${id} (bun run recipe suggestions ${id} lists them)`);
    if (reviewed[sid]) throw new Error(`${sid} was ${reviewed[sid].status} already (${reviewed[sid].on})`);
    if (status === "accepted") {
      const change = snapLate(s, f.sug.change, words);
      try {
        s = applyChange(s, change);
      } catch (err) {
        throw new Error(`${sid} can't be applied: ${err instanceof Error ? err.message : err}. Nothing was changed.`);
      }
      if ("snapped" in change && !change.snapped)
        out.push(`${sid}: worked out without the words, and they aren't on this computer either: its edges weren't moved into pauses, check the render`);
      if (f.sug.base !== editVersion(readSession(id, root).edit))
        out.push(`${sid}: made against an earlier version of the edit (its times are of that one; the change still points at the same moment)`);
    }
    reviewed[sid] = { status, by: opts.by ?? who(root), on: today(), ...(opts.why ? { why: opts.why } : {}) };
    // the suggestion file comes along, so the shared version keeps what was decided on
    const file = join(sessionDir(id, root), "suggestions", f.file);
    if (!existsSync(file)) {
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, JSON.stringify(f.sug, null, 1) + "\n");
    } else if (readFileSync(file, "utf8").trim() !== JSON.stringify(f.sug, null, 1)) out.push(`${sid}: kept this computer's copy of the file`);
    out.push(`${status === "accepted" ? "Accepted" : "Rejected"}: ${f.sug.what} (${f.sug.by})`);
  }
  if (status === "accepted") writeSession(s);
  writeReviewed(id, reviewed, root);
  return out;
}
