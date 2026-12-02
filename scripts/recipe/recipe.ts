/**
 * An interview's recipe (#64): everything needed to render its edit and its reels again
 * from the raw recording, committed to the public repo, so it holds nothing private.
 *
 *   sessions/<id>/recording.json        the raw recording's identity (pin.ts PinnedRecording)
 *   sessions/<id>/edit.json             the edit (written by sesh-recipe export, longform/src/sesh_edit/recipe.py)
 *   sessions/<id>/reels/<slug>.json     one per reel (ReelRecipe below)
 *   sessions/<id>/suggestions/<s>.json  one per suggestion from the team, never changed after (Suggestion)
 *   sessions/<id>/reviewed.json         Dean's verdicts: accepted or rejected, by suggestion
 *   sessions/<id>/private/              gitignored: the transcript, the Dropbox link, where the raw is here
 *
 * Renders and the full decisions go to out/sessions/<id>/ (gitignored).
 *
 * Times are explicit everywhere (field names end in _raw, and every file says so in `_times`):
 *   raw   = seconds into the raw recording's picture: what the recipe stores, so a change to
 *           one part of the edit never moves another part or a reel;
 *   clean = seconds into the clean cut (the keep segments played in order, inserts between);
 *   edit  = seconds into the finished edit = clean + edit_offset_s (cold open, if any, and intro first).
 * Teammates give edit times (they watch the edit) or words ("the bit where he says..."); this
 * file turns both into raw times. Never by adding an offset: through the edit's timeline.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { ROOT } from "../template-media";
import { findPhrase, TimeMap } from "../reel/sesh";
import type { Crop } from "../../src/reel/crop";
import type { CleanSpec, PinnedRecording } from "./pin";

export const FORMAT = 1;
export const TIMES =
  "raw = seconds into the raw recording's picture (every *_raw, spans' raw); clean = seconds into the clean cut; " +
  "edit = clean + the edit's edit_offset_s (the finished edit: cold open, if any, and intro first)";

/* ---------- the files ---------- */

export type Insert = {
  kind: "clip" | "card";
  /** Before the keep segment that starts here (raw); null = at the end. */
  before_raw: number | null;
  dur_s: number;
  fade_s: number;
  /** clip: its file name (found on each computer), where in it to start, its level. */
  file?: string;
  bytes?: number;
  start?: number;
  gain_db?: number;
  video_fade_out_s?: number;
  /** card: the title card's text. */
  text?: string;
  /** Only in the local copy a render makes: where the clip is on this computer. */
  path?: string;
};

/** A caption fix: every whole-word `from` (case ignored), or only the one starting at `raw`. */
export type WordFix = { from: string; to: string; raw?: number };

export type EditRecipe = {
  _about: string;
  _times: string;
  format: number;
  /** edit time − clean time. */
  edit_offset_s: number;
  /** The sound lags the picture by this much: audio time = raw + av_offset_s. */
  av_offset_s: number;
  take_start_audio_s: number;
  /** The keep segments, raw, in the order they play. */
  keep_raw: [number, number][];
  inserts: Insert[];
  intro: ({ file: string; open_s: number; custom?: boolean; path?: string } & Record<string, unknown>) | null;
  audio: Record<string, unknown>;
  params: Record<string, unknown> & { fillers: string[] };
  style: Record<string, unknown> | null;
  word_fixes: WordFix[];
  /** Which transcript the captions were made from (its fingerprint, never its words). */
  transcript: { words: number; sha256: string } | null;
  /** The code and intro this exact recipe was last rendered with; null once it changes. */
  rendered: { code: { commit: string; dirty: boolean } | null; intro_digest: string | null } | null;
  /**
   * The timeline of the edit as last rendered, kept from the first accepted cut until the next
   * render: that's the edit people watch, so their edit times are read against it.
   */
  as_rendered?: Timeline;
  /** The "coming up" cold open (#66): highlights in raw time; absent without one. */
  cold_open?: { highlights: ColdOpenHighlight[] };
};

export type ColdOpenPhrase = { t: number; text: string };
export type ColdOpenHighlight = {
  raw: [number, number];
  /** Omitted while it's kept private (it named the guest): in private/private.json then. */
  topic?: string;
  /** Where the topic's chapter starts, if given by hand (else the highlight's own start). */
  chapter_raw?: number;
  /** The censored words it bleeps (f***ing, ...), to notice a transcript that bleeps differently. */
  bleeps: string[];
  /** Caption text corrected by hand; otherwise it comes from the transcript. */
  phrases?: ColdOpenPhrase[];
};

export type Timeline = Pick<EditRecipe, "keep_raw" | "inserts" | "edit_offset_s">;

export type ReelSpan = { raw: [number, number]; shot?: string };
/** make-reel's WordFix, keyed on the word's raw time. */
export type ReelWordFix = { raw: number; match?: string; w?: string; at_raw?: number; d?: number; drop?: boolean };

export type ReelRecipe = {
  _about: string;
  _times: string;
  format: number;
  slug: string;
  title: string;
  /** Omitted while the guest's name isn't public: it's in private/private.json then. */
  artist?: string;
  episodeLabel: string;
  cta: string;
  intro?: string;
  outro?: string;
  banner?: string;
  /** The clean cut its crops are measured in (sesh-edit's own, or an upscale). */
  clean: CleanSpec;
  shots?: Record<string, Crop>;
  floorY?: number;
  spans: ReelSpan[];
  wordFixes?: ReelWordFix[];
  rendered: { commit: string; dirty: boolean } | null;
};

export type Change =
  | { type: "cut"; raw: [number, number][]; snapped: boolean }
  | { type: "reel-replace"; reel: string; old: [number, number]; raw: [number, number]; shot?: string; snapped: boolean }
  | { type: "reel-add"; reel: string; raw: [number, number]; shot?: string; snapped: boolean }
  | { type: "reel-remove"; reel: string; old: [number, number] }
  | { type: "word"; from: string; to: string; raw?: number }
  | { type: "note" };

export type Suggestion = {
  _times?: string;
  id: string;
  by: string;
  /** yyyy-mm-dd */
  on: string;
  /** The change in plain words, as the person saw it (edit times). */
  what: string;
  why: string;
  change: Change;
  /** The edit it was worked out against (editVersion): its edit times refer to that one. */
  base: string;
};

export type Verdict = { status: "accepted" | "rejected"; by: string; on: string; why?: string };
export type Reviewed = Record<string, Verdict>;

export type Session = {
  id: string;
  dir: string;
  recording: PinnedRecording;
  edit: EditRecipe;
  reels: Record<string, ReelRecipe>;
};

/** Private, per computer (sessions/<id>/private/private.json, gitignored). */
export type PrivateInfo = {
  /** Where the raw recording is on this computer. */
  raw?: string;
  /** The Dropbox link it was uploaded to. */
  link?: string;
  /** The guest's name while it isn't public (reels without an "artist"). */
  artist?: string;
  /** Inserted clips and a custom intro: file name -> where it is on this computer. */
  files?: Record<string, string>;
  /** Cold open parts that can't be public, by highlight number (1, 2): a topic naming a private
   * guest, caption text corrected by hand that quotes the interview. */
  cold_open?: Record<string, { topic?: string; phrases?: ColdOpenPhrase[] }>;
};

export const SESSION_ID = /^[a-z0-9][a-z0-9-]{2,60}$/;
export const SLUG = /^[a-z0-9][a-z0-9-]{1,60}$/;

export const sessionsRoot = (root = ROOT) => join(root, "sessions");
export const sessionDir = (id: string, root = ROOT) => join(sessionsRoot(root), id);
export const privateDir = (id: string, root = ROOT) => join(sessionDir(id, root), "private");
export const transcriptFile = (id: string, root = ROOT) => join(privateDir(id, root), "transcript.json");
export const outDir = (id: string, root = ROOT) => join(root, "out", "sessions", id);
/** The full decisions this computer builds from the recipe and the transcript (words included: private). */
export const localDecisions = (id: string, root = ROOT) => join(outDir(id, root), `${id}.decisions.json`);

const readJson = <T>(p: string): T => JSON.parse(readFileSync(p, "utf8")) as T;
const writeJson = (p: string, v: unknown) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, JSON.stringify(v, null, 1) + "\n");
};

export function listSessions(root = ROOT): string[] {
  const dir = sessionsRoot(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => SESSION_ID.test(n) && existsSync(join(dir, n, "edit.json")))
    .sort();
}

export function readSession(id: string, root = ROOT): Session {
  const dir = sessionDir(id, root);
  if (!SESSION_ID.test(id) || !existsSync(join(dir, "edit.json"))) {
    const known = listSessions(root);
    throw new Error(`there's no interview "${id}"${known.length ? ` (there are: ${known.join(", ")})` : " (no interviews have a recipe yet)"}`);
  }
  const edit = readJson<EditRecipe>(join(dir, "edit.json"));
  if (edit.format !== FORMAT) throw new Error(`${id}'s recipe is format ${edit.format}; this checkout reads ${FORMAT}: get the latest work`);
  const reels: Record<string, ReelRecipe> = {};
  const rd = join(dir, "reels");
  if (existsSync(rd))
    for (const n of readdirSync(rd).sort())
      if (n.endsWith(".json")) {
        const r = readJson<ReelRecipe>(join(rd, n));
        reels[r.slug] = r;
      }
  return { id, dir, recording: readJson<PinnedRecording>(join(dir, "recording.json")), edit, reels };
}

/** Writes the recipe files (not suggestions or verdicts). Reels not in `s.reels` are removed. */
export function writeSession(s: Session) {
  writeJson(join(s.dir, "recording.json"), s.recording);
  writeJson(join(s.dir, "edit.json"), s.edit);
  const rd = join(s.dir, "reels");
  if (existsSync(rd)) for (const n of readdirSync(rd)) if (n.endsWith(".json") && !s.reels[n.replace(/\.json$/, "")]) rmSync(join(rd, n));
  for (const r of Object.values(s.reels)) writeJson(join(rd, `${r.slug}.json`), r);
}

export function readPrivate(id: string, root = ROOT): PrivateInfo {
  const p = join(privateDir(id, root), "private.json");
  return existsSync(p) ? readJson<PrivateInfo>(p) : {};
}

export function writePrivate(id: string, info: PrivateInfo, root = ROOT) {
  writeJson(join(privateDir(id, root), "private.json"), info);
}

export function readSuggestions(id: string, root = ROOT): { file: string; sug: Suggestion }[] {
  const d = join(sessionDir(id, root), "suggestions");
  if (!existsSync(d)) return [];
  return readdirSync(d)
    .filter((n) => n.endsWith(".json"))
    .sort()
    .map((n) => ({ file: n, sug: readJson<Suggestion>(join(d, n)) }));
}

export function readReviewed(id: string, root = ROOT): Reviewed {
  const p = join(sessionDir(id, root), "reviewed.json");
  return existsSync(p) ? readJson<Reviewed>(p) : {};
}

export function writeReviewed(id: string, r: Reviewed, root = ROOT) {
  writeJson(join(sessionDir(id, root), "reviewed.json"), r);
}

/** The edit as people have watched it: the last render's timeline, if the recipe changed since. */
export function watched(edit: EditRecipe): EditRecipe {
  return edit.as_rendered ? { ...edit, ...edit.as_rendered } : edit;
}

/** A short fingerprint of the edit's timeline (keep segments, inserts, intro offset): what edit times refer to. */
export function editVersion(edit: EditRecipe): string {
  const what = JSON.stringify([edit.keep_raw, edit.inserts.map((i) => [i.kind, i.before_raw, i.dur_s]), edit.edit_offset_s]);
  return createHash("sha256").update(what).digest("hex").slice(0, 12);
}

/* ---------- the timeline: raw <-> clean <-> edit ---------- */

/**
 * Where an insert goes (recipe.py insert_index): before the keep segment that starts at its
 * anchor; if a cut took that start away, before the one that now starts first after it in
 * the recording, whatever its place in the play order.
 */
export function insertIndex(keeps: [number, number][], beforeRaw: number | null): number {
  if (beforeRaw === null) return keeps.length;
  const exact = keeps.findIndex(([s]) => Math.abs(s - beforeRaw) < 1e-6);
  if (exact >= 0) return exact;
  let best = -1;
  keeps.forEach(([s], i) => {
    if (s > beforeRaw && (best < 0 || s < keeps[best][0])) best = i;
  });
  return best < 0 ? keeps.length : best;
}

export function timeline(edit: Pick<EditRecipe, "keep_raw" | "inserts">): TimeMap {
  return new TimeMap(
    edit.keep_raw,
    edit.inserts.map((i) => ({ kind: i.kind, before: insertIndex(edit.keep_raw, i.before_raw), dur_s: i.dur_s })),
  );
}

export const editToClean = (edit: EditRecipe, t: number) => t - edit.edit_offset_s;
export const cleanToEdit = (edit: EditRecipe, t: number) => t + edit.edit_offset_s;

/** The raw pieces shown between clean times a and b, in play order; inserts inside are counted, not included. */
export function cleanRangeToRaw(tm: TimeMap, a: number, b: number): { raw: [number, number][]; inserts: number } {
  const raw: [number, number][] = [];
  let inserts = 0;
  tm.items.forEach((it, i) => {
    const lo = Math.max(a, tm.cum[i]);
    const hi = Math.min(b, tm.cum[i + 1]);
    if (hi - lo <= 1e-6) return;
    if (it.kind !== "main") inserts++;
    else raw.push([round4(it.start + lo - tm.cum[i]), round4(it.start + hi - tm.cum[i])]);
  });
  return { raw, inserts };
}

/**
 * Clean time of a raw time. `start` side: inside a keep segment, or else the start of the next
 * one in raw order (t was cut). `end` side: inside one, or the end of the previous one. null if none.
 */
export function rawToClean(tm: TimeMap, t: number, side: "start" | "end"): number | null {
  let near: { clean: number; dist: number } | null = null;
  for (let i = 0; i < tm.items.length; i++) {
    const it = tm.items[i];
    if (it.kind !== "main") continue;
    if (side === "start" ? it.start <= t && t < it.end : it.start < t && t <= it.end) return tm.cum[i] + t - it.start;
    const dist = side === "start" ? it.start - t : t - it.end;
    if (dist >= 0 && (!near || dist < near.dist)) near = { clean: side === "start" ? tm.cum[i] : tm.cum[i + 1], dist };
  }
  return near?.clean ?? null;
}

/** A raw span as one clean span; throws when the edit no longer plays it in one piece. */
export function rawSpanToClean(tm: TimeMap, span: [number, number]): [number, number] {
  const a = rawToClean(tm, span[0], "start");
  const b = rawToClean(tm, span[1], "end");
  if (a === null || b === null || b - a < 0.05) throw new Error(`${clock(span[0])}–${clock(span[1])} of the raw recording isn't in the edit any more`);
  const back = cleanRangeToRaw(tm, a, b);
  const outside = back.raw.some(([s, e]) => s < span[0] - 1e-3 || e > span[1] + 1e-3);
  if (outside || back.inserts) throw new Error(`${clock(span[0])}–${clock(span[1])} of the raw recording doesn't play as one piece in the edit`);
  return [round4(a), round4(b)];
}

/** The raw time at clean time t: of the item starting there (`start`) or ending there (`end`). */
export function cleanToRaw(tm: TimeMap, t: number, side: "start" | "end"): number {
  const at = side === "start" ? t + 1e-7 : t - 1e-7;
  const i = tm.cum.findIndex((c, k) => k < tm.items.length && c <= at && at < tm.cum[k + 1]);
  const it = tm.items[i];
  if (i < 0 || it.kind !== "main") throw new Error(`clean time ${t.toFixed(2)} isn't in the interview (it's in ${i < 0 ? "no part" : `a ${it.kind}`})`);
  return round4(it.start + t - tm.cum[i]);
}

/* ---------- words (private, on this computer) ---------- */

export type RawWord = { word: string; start: number; end: number };

/** The caption words this computer built from the recipe and the transcript (raw time), or null. */
export function localWords(id: string, root = ROOT): RawWord[] | null {
  const p = localDecisions(id, root);
  if (!existsSync(p)) return null;
  const d = readJson<{ caption_words?: RawWord[] }>(p);
  return Array.isArray(d.caption_words) ? d.caption_words : null;
}

/** Only the words the edit plays (a word belongs to the keep segment its start is in, 30 ms tolerance, as captions do). */
export function keptWords(tm: TimeMap, words: RawWord[]): RawWord[] {
  return words.filter((w) => tm.segmentOf(w.start, 0.03) !== null).sort((a, b) => a.start - b.start);
}

/** Padding kept around the words at an edge we move to a pause. */
export const EDGE_PAD = 0.12;

/**
 * Keep an edge out of the words, so nothing is cut mid-word: an edge inside a word moves to
 * its nearer end, and an edge in a pause stays at least EDGE_PAD from the words on either
 * side (a pause shorter than that is split in the middle).
 */
export function snapEdge(t: number, words: RawWord[]): number {
  if (!words.length) return t;
  let k = words.findIndex((w) => w.end > t); // first word not over yet
  if (k >= 0 && words[k].start < t) {
    // inside a word: to its nearer end
    if (t - words[k].start < words[k].end - t) t = words[k].start;
    else (t = words[k].end), (k = k + 1 < words.length ? k + 1 : -1);
  }
  const prev = k < 0 ? words[words.length - 1] : words[k - 1];
  const next = k < 0 ? undefined : words[k];
  const lo = prev ? prev.end + EDGE_PAD : -Infinity;
  const hi = next ? next.start - EDGE_PAD : Infinity;
  if (lo > hi) return round3((prev!.end + next!.start) / 2);
  return round3(Math.max(0, Math.min(hi, Math.max(lo, t))));
}

/** The words come up more than once: `at` is where each one starts (raw). */
export class AmbiguousPhrase extends Error {
  constructor(readonly at: number[]) {
    super(`those words come up ${at.length} times`);
  }
}

/** The raw span of the words from `phrase` up to the end of `until` (or the phrase alone), nearest `nearRaw`. */
export function phraseSpan(words: RawWord[], phrase: string, until?: string, nearRaw?: number): [number, number] {
  const cw = words.map((w) => ({ t: w.start, d: w.end - w.start, w: w.word, br: false }));
  const hits = findPhrase(cw, phrase, nearRaw);
  const hit = hits[0];
  if (!hit) throw new Error(`couldn't find those words in the edit (matching ignores case and punctuation: try fewer, or other, words)`);
  if (hits.length > 1 && nearRaw === undefined) throw new AmbiguousPhrase(hits.map((h) => h.start));
  if (!until) return [hit.start, hit.end];
  const end = findPhrase(cw.slice(hit.index), until)[0];
  if (!end) throw new Error(`found the start, but not the end words after it`);
  return [hit.start, end.end];
}

/* ---------- changes ---------- */

/** Raw ranges taken out of the keep segments. */
export function cutKeeps(keeps: [number, number][], ranges: [number, number][]): [number, number][] {
  let segs = keeps.map(([s, e]) => [s, e] as [number, number]);
  for (const [cs, ce] of ranges) {
    const next: [number, number][] = [];
    for (const [s, e] of segs) {
      if (e <= cs || s >= ce) next.push([s, e]);
      else {
        if (s < cs) next.push([s, cs]);
        if (e > ce) next.push([ce, e]);
      }
    }
    segs = next;
  }
  return segs.filter(([s, e]) => e - s > 0.01).map(([s, e]) => [round4(s), round4(e)]);
}

const sameSpan = (a: [number, number], b: [number, number]) => Math.abs(a[0] - b[0]) < 0.01 && Math.abs(a[1] - b[1]) < 0.01;

/**
 * The session with `change` applied: a copy, the original untouched. Throws, in plain words,
 * when it no longer fits (the bit was cut already, a reel's clip was swapped by someone else).
 */
export function applyChange(s: Session, change: Change): Session {
  const out: Session = JSON.parse(JSON.stringify(s));
  const reel = (slug: string) => {
    const r = out.reels[slug];
    if (!r) throw new Error(`there's no reel "${slug}" (there are: ${Object.keys(out.reels).join(", ") || "none"})`);
    return r;
  };
  const spanAt = (r: ReelRecipe, old: [number, number]) => {
    const i = r.spans.findIndex((sp) => sameSpan(sp.raw, old));
    if (i < 0) throw new Error(`reel "${r.slug}" no longer has that clip: it was changed since this suggestion was made`);
    return i;
  };
  const fits = (raw: [number, number]) => rawSpanToClean(timeline(out.edit), raw);
  switch (change.type) {
    case "cut": {
      const before = out.edit.keep_raw.reduce((n, [a, b]) => n + b - a, 0);
      if (!out.edit.as_rendered)
        out.edit.as_rendered = JSON.parse(JSON.stringify({ keep_raw: out.edit.keep_raw, inserts: out.edit.inserts, edit_offset_s: out.edit.edit_offset_s }));
      out.edit.keep_raw = cutKeeps(out.edit.keep_raw, change.raw);
      const after = out.edit.keep_raw.reduce((n, [a, b]) => n + b - a, 0);
      if (before - after < 0.05) throw new Error("that part is already cut from the edit");
      out.edit.rendered = null;
      // a reel clip that was in the cut part may not play as one piece any more: say so now
      for (const r of Object.values(out.reels))
        r.spans.forEach((sp, i) => {
          try {
            fits(sp.raw);
          } catch {
            throw new Error(`that cut goes through clip ${i + 1} of reel "${r.slug}"; change that clip first (or too)`);
          }
        });
      break;
    }
    case "reel-replace": {
      const r = reel(change.reel);
      fits(change.raw);
      r.spans[spanAt(r, change.old)] = { raw: change.raw, ...(change.shot ? { shot: change.shot } : {}) };
      r.rendered = null;
      break;
    }
    case "reel-add": {
      const r = reel(change.reel);
      fits(change.raw);
      r.spans.push({ raw: change.raw, ...(change.shot ? { shot: change.shot } : {}) });
      r.rendered = null;
      break;
    }
    case "reel-remove": {
      const r = reel(change.reel);
      r.spans.splice(spanAt(r, change.old), 1);
      if (!r.spans.length) throw new Error(`that would leave reel "${r.slug}" with no clips`);
      r.rendered = null;
      break;
    }
    case "word": {
      const dup = out.edit.word_fixes.some((f) => f.from.toLowerCase() === change.from.toLowerCase() && f.raw === change.raw && f.to === change.to);
      if (dup) throw new Error("the captions have that fix already");
      out.edit.word_fixes.push({ from: change.from, to: change.to, ...(change.raw !== undefined ? { raw: change.raw } : {}) });
      out.edit.rendered = null;
      for (const r of Object.values(out.reels)) r.rendered = null;
      break;
    }
    case "note":
      break;
  }
  return out;
}

/** A raw span in edit times, as people see it ("0:31.2–0:44.0 of the edit"), or why it isn't in the edit. */
export function editSpan(s: Session, raw: [number, number]): string {
  try {
    const [a, b] = rawSpanToClean(timeline(s.edit), raw);
    return `${clock(cleanToEdit(s.edit, a))}–${clock(cleanToEdit(s.edit, b))} of the edit`;
  } catch {
    return `${clock(raw[0])}–${clock(raw[1])} of the raw recording`;
  }
}

/** The change in plain words, against session `s` (the recipe before it). */
export function describe(s: Session, change: Change): string {
  const secs = (n: number) => `${n.toFixed(1)} s`;
  switch (change.type) {
    case "cut": {
      const tm = timeline(s.edit);
      const shown = change.raw
        .map((r) => {
          const a = rawToClean(tm, r[0], "start");
          const b = rawToClean(tm, r[1], "end");
          return a !== null && b !== null && b > a ? [a, b] : null;
        })
        .filter((x): x is number[] => !!x);
      const total = change.raw.reduce((n, [a, b]) => n + b - a, 0);
      if (!shown.length) return `Cut ${clock(change.raw[0][0])}–${clock(change.raw[change.raw.length - 1][1])} of the raw recording (already out of the edit)`;
      const a = Math.min(...shown.map((x) => x[0]));
      const b = Math.max(...shown.map((x) => x[1]));
      return `Cut ${clock(cleanToEdit(s.edit, a))}–${clock(cleanToEdit(s.edit, b))} of the edit (about ${secs(total)} shorter)`;
    }
    case "reel-replace": {
      const r = s.reels[change.reel];
      const n = r ? r.spans.findIndex((sp) => sameSpan(sp.raw, change.old)) + 1 : 0;
      return `Reel "${change.reel}": swap clip ${n || "?"} (${editSpan(s, change.old)}) for ${editSpan(s, change.raw)}`;
    }
    case "reel-add":
      return `Reel "${change.reel}": add a clip, ${editSpan(s, change.raw)} (${secs(change.raw[1] - change.raw[0])})`;
    case "reel-remove": {
      const r = s.reels[change.reel];
      const n = r ? r.spans.findIndex((sp) => sameSpan(sp.raw, change.old)) + 1 : 0;
      return `Reel "${change.reel}": take out clip ${n || "?"} (${editSpan(s, change.old)})`;
    }
    case "word": {
      if (change.raw === undefined) return `Captions: ${change.from} → ${change.to}, everywhere`;
      const c = rawToClean(timeline(s.edit), change.raw, "start");
      return `Captions: ${change.from} → ${change.to}, at ${c === null ? `${clock(change.raw)} of the raw recording` : `${clock(cleanToEdit(s.edit, c))} of the edit`}`;
    }
    case "note":
      return "A note (no change to the recipe)";
  }
}

/* ---------- what may be in a committed recipe (the repo is public) ---------- */

/** Files a session folder may have in git. private/ is gitignored. */
export const TRACKED_SESSION_FILE = /^sessions\/(README\.md|[a-z0-9][a-z0-9-]{2,60}\/(recording\.json|edit\.json|reviewed\.json|reels\/[a-z0-9][a-z0-9-]{1,60}\.json|suggestions\/[a-z0-9][a-z0-9-]{1,80}\.json))$/;

/** Problems with one string in a committed file. */
export function textProblems(s: string, where: string, maxLen = 300): string[] {
  const out: string[] = [];
  if (s.length > maxLen) out.push(`${where}: ${s.length} characters (at most ${maxLen}): long text has no place in a recipe`);
  if (/dropbox/i.test(s)) out.push(`${where}: a Dropbox link (it goes in private/private.json)`);
  else if (/https?:\/\/|www\./i.test(s) && !/^https:\/\/trello\.com\/[\w/-]+$/.test(s)) out.push(`${where}: a link (only a Trello card link may be in a recipe)`);
  if (/^\/|^[A-Za-z]:[\\/]|[\\/](Users|home)[\\/]/.test(s)) out.push(`${where}: a path on someone's computer`);
  const words = (q: string) => q.trim().split(/\s+/).filter(Boolean).length;
  for (const m of s.matchAll(/["“”„«»]([^"“”„«»]*)["“”„«»]|(?:^|\s)['‘]([^'‘’]*)['’](?=$|[\s.,;:!?)])/g))
    if (words(m[1] ?? m[2] ?? "") >= 3) out.push(`${where}: looks like a quote ("${(m[1] ?? m[2]).slice(0, 40)}..."): say it in your own words instead`);
  return out;
}

const norm = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
export const QUOTE_WORDS = 5;

/** Any run of QUOTE_WORDS words from the interview's transcript in `s`. */
export function quotesTranscript(s: string, transcript: string[]): string | null {
  const t = transcript.map(norm).filter(Boolean);
  const grams = new Set<string>();
  for (let i = 0; i + QUOTE_WORDS <= t.length; i++) grams.add(t.slice(i, i + QUOTE_WORDS).join(" "));
  const w = s.split(/\s+/).map(norm).filter(Boolean);
  for (let i = 0; i + QUOTE_WORDS <= w.length; i++) {
    const g = w.slice(i, i + QUOTE_WORDS).join(" ");
    if (grams.has(g)) return g;
  }
  return null;
}

type Rule = (v: unknown, at: string, out: string[]) => void;
const isNum = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const num: Rule = (v, at, out) => void (isNum(v) || out.push(`${at}: not a number`));
const bool: Rule = (v, at, out) => void (typeof v === "boolean" || out.push(`${at}: not true/false`));
const str =
  (max: number, re?: RegExp): Rule =>
  (v, at, out) => {
    if (typeof v !== "string") return void out.push(`${at}: not text`);
    if (re && !re.test(v)) out.push(`${at}: ${JSON.stringify(v.slice(0, 60))} isn't allowed here`);
    out.push(...textProblems(v, at, max));
  };
const opt =
  (r: Rule): Rule =>
  (v, at, out) =>
    v === undefined ? undefined : r(v, at, out);
const nul =
  (r: Rule): Rule =>
  (v, at, out) =>
    v === null ? undefined : r(v, at, out);
const arr =
  (r: Rule): Rule =>
  (v, at, out) =>
    Array.isArray(v) ? v.forEach((x, i) => r(x, `${at}[${i}]`, out)) : void out.push(`${at}: not a list`);
const pair: Rule = (v, at, out) =>
  Array.isArray(v) && v.length === 2 && v.every(isNum) && (v[1] as number) > (v[0] as number) ? undefined : void out.push(`${at}: not a [start, end] pair`);
const obj =
  (spec: Record<string, Rule>): Rule =>
  (v, at, out) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return void out.push(`${at}: not an object`);
    for (const [k, x] of Object.entries(v)) {
      if (!spec[k]) out.push(`${at}.${k}: not part of a recipe (only numbers, settings and file names are kept)`);
      else spec[k](x, `${at}.${k}`, out);
    }
    for (const [k, r] of Object.entries(spec)) if (!(k in v)) r(undefined, `${at}.${k}`, out);
  };
const req =
  (r: Rule): Rule =>
  (v, at, out) =>
    v === undefined ? void out.push(`${at}: missing`) : r(v, at, out);
/** sesh-edit's settings (params, style, audio, intro): numbers, switches, short words, nested; never text. */
const settings: Rule = (v, at, out) => {
  if (v === null || isNum(v) || typeof v === "boolean") return;
  if (typeof v === "string") return str(60)(v, at, out);
  if (Array.isArray(v)) return v.forEach((x, i) => settings(x, `${at}[${i}]`, out));
  if (typeof v === "object") return Object.entries(v as object).forEach(([k, x]) => settings(x, `${at}.${k}`, out));
  out.push(`${at}: not a setting`);
};
const shortWord = str(40, /^[^\s]+( [^\s]+){0,2}$/);
const sha = (n: number) => str(n, new RegExp(`^[0-9a-f]{${n}}$`));
const code = obj({ commit: req(sha(40)), dirty: req(bool) });

const RECORDING = obj({
  name: req(str(120, /^[^/\\]+$/)),
  bytes: req(num),
  fingerprint: req(sha(64)),
  duration: req(num),
  fps: req(num),
  width: req(num),
  height: req(num),
  trello: opt(str(120, /^https:\/\/trello\.com\//)),
});

const INSERT = obj({
  kind: req(str(5, /^(clip|card)$/)),
  before_raw: req(nul(num)),
  dur_s: req(num),
  fade_s: req(num),
  file: opt(str(120, /^[^/\\]+$/)),
  bytes: opt(num),
  start: opt(num),
  gain_db: opt(num),
  video_fade_out_s: opt(num),
  text: opt(str(80)),
});

const EDIT = obj({
  _about: req(str(300)),
  _times: req(str(300)),
  format: req(num),
  edit_offset_s: req(num),
  av_offset_s: req(num),
  take_start_audio_s: req(num),
  keep_raw: req(arr(pair)),
  inserts: req(arr(INSERT)),
  intro: req(nul(settings)),
  audio: req(settings),
  params: req(settings),
  style: req(nul(settings)),
  word_fixes: req(arr(obj({ from: req(shortWord), to: req(shortWord), raw: opt(num) }))),
  transcript: req(nul(obj({ words: req(num), sha256: req(sha(64)) }))),
  rendered: req(nul(obj({ code: req(nul(code)), intro_digest: req(nul(sha(64))) }))),
  as_rendered: opt(obj({ keep_raw: req(arr(pair)), inserts: req(arr(INSERT)), edit_offset_s: req(num) })),
  cold_open: opt(
    obj({
      highlights: req(
        arr(
          obj({
            raw: req(pair),
            topic: opt(str(80)),
            chapter_raw: opt(num),
            bleeps: req(arr(str(40, /^\S+$/))),
            phrases: opt(arr(obj({ t: req(num), text: req(str(80)) }))),
          }),
        ),
      ),
    }),
  ),
});

const REEL = obj({
  _about: req(str(300)),
  _times: req(str(300)),
  format: req(num),
  slug: req(str(60, SLUG)),
  title: req(str(80)),
  artist: opt(str(60)),
  episodeLabel: req(str(60)),
  cta: req(str(60)),
  intro: opt(str(30)),
  outro: opt(str(30)),
  banner: opt(str(30)),
  clean: req(obj({ width: req(num), height: req(num), method: req(str(10, /^(none|lanczos|x4plus)$/)) })),
  shots: opt(settings),
  floorY: opt(num),
  spans: req(arr(obj({ raw: req(pair), shot: opt(str(30, /^[\w-]+$/)) }))),
  wordFixes: opt(arr(obj({ raw: req(num), match: opt(shortWord), w: opt(shortWord), at_raw: opt(num), d: opt(num), drop: opt(bool) }))),
  rendered: req(nul(code)),
});

const span = (v: unknown, at: string, out: string[]) => pair(v, at, out);
const CHANGE: Rule = (v, at, out) => {
  const t = (v as { type?: unknown })?.type;
  const base = { type: req(str(20)) };
  const reelSlug = req(str(60, SLUG));
  const shapes: Record<string, Rule> = {
    cut: obj({ ...base, raw: req(arr(span)), snapped: req(bool) }),
    "reel-replace": obj({ ...base, reel: reelSlug, old: req(span), raw: req(span), shot: opt(str(30, /^[\w-]+$/)), snapped: req(bool) }),
    "reel-add": obj({ ...base, reel: reelSlug, raw: req(span), shot: opt(str(30, /^[\w-]+$/)), snapped: req(bool) }),
    "reel-remove": obj({ ...base, reel: reelSlug, old: req(span) }),
    word: obj({ ...base, from: req(shortWord), to: req(shortWord), raw: opt(num) }),
    note: obj(base),
  };
  const r = typeof t === "string" ? shapes[t] : undefined;
  if (!r) return void out.push(`${at}.type: ${JSON.stringify(t)} isn't a kind of change`);
  r(v, at, out);
};

const SUGGESTION = obj({
  _times: opt(str(300)),
  id: req(str(80, /^[a-z0-9][a-z0-9-]{1,80}$/)),
  by: req(str(40)),
  on: req(str(10, /^\d{4}-\d{2}-\d{2}$/)),
  what: req(str(300)),
  why: req(str(300)),
  change: req(CHANGE),
  base: req(sha(12)),
});

const VERDICTS: Rule = (v, at, out) => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return void out.push(`${at}: not an object`);
  for (const [k, x] of Object.entries(v)) {
    str(80, /^[a-z0-9][a-z0-9-]{1,80}$/)(k, `${at} key`, out);
    obj({ status: req(str(10, /^(accepted|rejected)$/)), by: req(str(40)), on: req(str(10, /^\d{4}-\d{2}-\d{2}$/)), why: opt(str(300)) })(x, `${at}.${k}`, out);
  }
};

/**
 * Problems with one committed session file (path relative to the repo root, forward
 * slashes): not a file a session may have, not its shape, or text that has no place in a
 * public repo. With the interview's transcript (on a computer that has it), any five words
 * in a row from it count too.
 */
export function fileProblems(path: string, content: string, transcript?: string[]): string[] {
  if (!TRACKED_SESSION_FILE.test(path)) return [`${path}: not a file an interview's folder keeps in git (private things go in its private/ folder)`];
  if (path === "sessions/README.md") return [];
  let v: unknown;
  try {
    v = JSON.parse(content);
  } catch {
    return [`${path}: not valid JSON`];
  }
  const out: string[] = [];
  const name = path.split("/").slice(2).join("/");
  const rule = name === "recording.json" ? RECORDING : name === "edit.json" ? EDIT : name === "reviewed.json" ? VERDICTS : name.startsWith("reels/") ? REEL : SUGGESTION;
  rule(v, path, out);
  if (transcript?.length) {
    const strings: string[] = [];
    const walk = (x: unknown) => {
      if (typeof x === "string") strings.push(x);
      else if (Array.isArray(x)) x.forEach(walk);
      else if (x && typeof x === "object") Object.values(x).forEach(walk);
    };
    walk(v);
    for (const s of strings) {
      const q = quotesTranscript(s, transcript);
      if (q) out.push(`${path}: quotes the interview ("${q}"): say it in your own words`);
    }
  }
  return out;
}

/** Every problem in a session's folder as it would be committed (its files on disk, private/ left out). */
export function sessionProblems(id: string, root = ROOT, transcript?: string[]): string[] {
  const dir = sessionDir(id, root);
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const n of readdirSync(d, { withFileTypes: true })) {
      if (rel === "" && n.name === "private") continue;
      const r = rel ? `${rel}/${n.name}` : n.name;
      if (n.isDirectory()) walk(join(d, n.name), r);
      else out.push(...fileProblems(`sessions/${id}/${r}`, readFileSync(join(d, n.name), "utf8"), transcript));
    }
  };
  if (existsSync(dir)) walk(dir, "");
  return out;
}

/** The interview's transcript words on this computer (private), for the quote check; [] if there's none. */
export function transcriptWords(id: string, root = ROOT): string[] {
  const p = transcriptFile(id, root);
  if (existsSync(p)) {
    try {
      return readJson<{ words: { word: string }[] }>(p).words.map((w) => w.word);
    } catch {
      return [];
    }
  }
  return (localWords(id, root) ?? []).map((w) => w.word);
}

/* ---------- small things ---------- */

export const round3 = (x: number) => Math.round(x * 1000) / 1000;
export const round4 = (x: number) => Math.round(x * 10000) / 10000;

/** m:ss.s */
export function clock(s: number): string {
  const sign = s < 0 ? "-" : "";
  const a = Math.round(Math.abs(s) * 10) / 10;
  const m = Math.floor(a / 60);
  return `${sign}${m}:${(a - m * 60).toFixed(1).padStart(4, "0")}`;
}

/** "12:40", "12:40.5", "1:02:03", "760" -> seconds. */
export function parseClock(x: string): number {
  if (!/^\d+(:\d+){0,2}(\.\d+)?$/.test(x.trim())) throw new Error(`"${x}" isn't a time (like 12:40 or 12:40.5)`);
  return x.split(":").reduce((acc, part) => acc * 60 + Number(part), 0);
}

/** "12:40-12:52" -> [760, 772]. */
export function parseRange(x: string): [number, number] {
  const m = x.match(/^\s*([\d:.]+)\s*[-–]\s*([\d:.]+)\s*$/);
  if (!m) throw new Error(`"${x}" isn't a time range (like 12:40-12:52)`);
  const r: [number, number] = [parseClock(m[1]), parseClock(m[2])];
  if (r[1] <= r[0]) throw new Error(`"${x}": the end is before the start`);
  return r;
}
