/**
 * Write or refresh an interview's recipe from a finished edit (#64): after Dean's render on
 * the GPU box, or after `bun run recipe render`.
 *
 *   bun run recipe write <name>.decisions.json [--id <id>] [--recording <raw>] [--trello <url>] [--link <dropbox url>] [--guest-private] [--replace-accepted]
 *
 * - edit.json: sesh-recipe export (longform/src/sesh_edit/recipe.py), no words in it;
 * - recording.json: the raw recording's fingerprint, size, length, frame rate and size;
 * - reels/<slug>.json: every reel definition next to the decisions (or in its reel/ folder)
 *   made from this edit, its spans and word fixes turned from clean into raw time;
 * - private/ (gitignored): the transcript (so this computer renders the same captions
 *   again), where the raw is, the Dropbox link, and with --guest-private the guest's name.
 *
 * Everything is checked before anything is written: a recipe that would put the
 * interview's words, a link or a path into the public repo is refused, and so is a refresh
 * that would drop changes from accepted suggestions (unless --replace-accepted) or that comes
 * from a preview render. Once a guest's name is private for an interview, it stays private.
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { ROOT } from "../template-media";
import { renderSidecar, type ReelDef } from "../reel/make-reel";
import { cleanMethod, findByName, pinRecording, probeRecording, recordingFolders, type RecordingInfo } from "./pin";
import {
  cleanToRaw,
  FORMAT,
  listSessions,
  privateDir,
  rawSpanToClean,
  readPrivate,
  readReviewed,
  readSession,
  sessionDir,
  SESSION_ID,
  SLUG,
  fileProblems,
  quotesTranscript,
  textProblems,
  timeline,
  TIMES,
  transcriptFile,
  writePrivate,
  writeSession,
  type EditRecipe,
  type PrivateInfo,
  type ReelRecipe,
  type Session,
} from "./recipe";

export const REEL_ABOUT =
  "One reel of a Waterhouse Sessions interview, without its words (the repo is public). Spans are raw times; " +
  "the render turns them into the clean cut's. Rendered with: bun run recipe render <id>.";

export type WriteOptions = {
  decisions: string;
  id?: string;
  recording?: string;
  trello?: string;
  link?: string;
  guestPrivate?: boolean;
  /** Refresh even though it drops changes from suggestions Dean accepted. */
  replace?: boolean;
  root?: string;
  probe?: (file: string) => RecordingInfo;
  /** sesh-recipe export; tests pass their own. */
  exportEdit?: (decisions: string) => EditRecipe;
};

type Decisions = {
  /** Present when the decisions were rebuilt from a recipe (sesh-recipe decisions). */
  recipe?: unknown;
  input: string;
  input_info: RecordingInfo;
  stats?: { input_duration_s?: number };
  transcript?: { path?: string };
};

/** sesh-recipe export into a temp file, read back. */
export function seshExport(decisions: string, root = ROOT): EditRecipe {
  const tmp = mkdtempSync(join(tmpdir(), "recipe-export-"));
  try {
    const out = join(tmp, "edit.json");
    const res = spawnSync("uv", ["run", "sesh-recipe", "export", resolve(decisions), "-o", out], { cwd: join(root, "longform"), encoding: "utf8" });
    if (res.status !== 0) throw new Error(`sesh-recipe export failed:\n${(res.stderr || res.stdout).trim()}`);
    return JSON.parse(readFileSync(out, "utf8"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The same edit, as far as what plays and its captions go (the render stamp aside). */
function sameEdit(a: EditRecipe, b: EditRecipe): boolean {
  const pick = (e: EditRecipe) =>
    JSON.stringify([
      e.keep_raw,
      e.inserts.map(({ path: _p, bytes: _b, ...rest }) => rest),
      e.word_fixes,
      e.av_offset_s,
      e.take_start_audio_s,
      e.intro?.file ?? null,
    ]);
  return pick(a) === pick(b);
}

/**
 * Takes out of the edit recipe (in place) the cold open's parts that can't be public: a topic
 * naming the guest while their name is private, and hand-corrected caption text that would quote
 * the interview (or fail the public checks). Returns them by highlight number, for private.json.
 */
export function privateColdOpen(edit: EditRecipe, privateGuest: string | undefined, transcript: string[]) {
  const out: NonNullable<PrivateInfo["cold_open"]> = {};
  const names = (privateGuest ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3);
  (edit.cold_open?.highlights ?? []).forEach((h, i) => {
    const k = String(i + 1);
    const t = (h.topic ?? "").toLowerCase();
    if (h.topic && names.some((n) => new RegExp(`(^|[^\\p{L}])${n}($|[^\\p{L}])`, "u").test(t))) {
      out[k] = { ...out[k], topic: h.topic };
      delete h.topic;
    }
    if (h.phrases) {
      const text = h.phrases.map((p) => p.text).join(" ");
      if (h.phrases.some((p) => textProblems(p.text, "", 80).length) || quotesTranscript(text, transcript)) {
        out[k] = { ...out[k], phrases: h.phrases };
        delete h.phrases;
      }
    }
  });
  return out;
}

/** A session id from an episode name: lowercase letters, digits and dashes. */
export const idFrom = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);

/** Reel definitions next to the decisions (or in its reel/ or reels/ folder) made from it. */
export function findReels(decisionsPath: string): { def: ReelDef; defPath: string }[] {
  const here = dirname(decisionsPath);
  const out: { def: ReelDef; defPath: string }[] = [];
  for (const folder of [here, join(here, "reel"), join(here, "reels")]) {
    if (!existsSync(folder) || !statSync(folder).isDirectory()) continue;
    for (const name of readdirSync(folder)) {
      if (!name.endsWith(".reel.json")) continue;
      const defPath = join(folder, name);
      try {
        const def = JSON.parse(readFileSync(defPath, "utf8")) as ReelDef;
        if (def.episode && resolve(folder, def.episode.decisions) === resolve(decisionsPath)) out.push({ def, defPath });
      } catch {
        // not a reel definition we can read: not this episode's
      }
    }
  }
  return out;
}

/** A reel definition (clean times) as a reel recipe (raw times), measured against `edit`. */
export function reelToRecipe(def: ReelDef, edit: EditRecipe, clean: ReelRecipe["clean"], rendered: ReelRecipe["rendered"]): ReelRecipe {
  const tm = timeline(edit);
  const spans = def.segments.map((sg, i) => {
    const raw: [number, number] = [cleanToRaw(tm, sg.start, "start"), cleanToRaw(tm, sg.end, "end")];
    const back = rawSpanToClean(tm, raw);
    if (Math.abs(back[0] - sg.start) > 0.002 || Math.abs(back[1] - sg.end) > 0.002)
      throw new Error(`reel ${def.slug}: span ${i + 1} doesn't play as one piece of the raw recording`);
    return { raw, ...(sg.shot ? { shot: sg.shot } : {}) };
  });
  const wordFixes = (def.wordFixes ?? []).map((f) => ({
    raw: cleanToRaw(tm, f.t, "start"),
    ...(f.match !== undefined ? { match: f.match } : {}),
    ...(f.w !== undefined ? { w: f.w } : {}),
    ...(f.at !== undefined ? { at_raw: cleanToRaw(tm, f.at, "start") } : {}),
    ...(f.d !== undefined ? { d: f.d } : {}),
    ...(f.drop ? { drop: true } : {}),
  }));
  const slug = idFrom(def.slug);
  if (!SLUG.test(slug)) throw new Error(`reel slug "${def.slug}": use letters, digits and dashes`);
  return {
    _about: REEL_ABOUT,
    _times: TIMES,
    format: FORMAT,
    slug,
    title: def.title,
    ...(def.artist ? { artist: def.artist } : {}),
    episodeLabel: def.episodeLabel,
    cta: def.cta,
    ...(def.intro ? { intro: def.intro } : {}),
    ...(def.outro ? { outro: def.outro } : {}),
    ...(def.banner ? { banner: def.banner } : {}),
    clean,
    ...(def.shots ? { shots: def.shots } : {}),
    ...(def.floorY !== undefined ? { floorY: def.floorY } : {}),
    spans,
    ...(wordFixes.length ? { wordFixes } : {}),
    rendered,
  };
}

export function writeRecipe(opts: WriteOptions): { id: string; dir: string; notes: string[]; session: Session } {
  const root = opts.root ?? ROOT;
  const probe = opts.probe ?? probeRecording;
  const notes: string[] = [];
  const decisionsPath = resolve(opts.decisions);
  if (!existsSync(decisionsPath)) throw new Error(`${decisionsPath} isn't there`);
  const dec = JSON.parse(readFileSync(decisionsPath, "utf8")) as Decisions;

  /* ---------- the raw recording ---------- */

  const raw = opts.recording
    ? resolve(opts.recording)
    : existsSync(dec.input)
      ? dec.input
      : findByName({ name: basename(dec.input) }, recordingFolders([dirname(decisionsPath)]));
  if (!raw || !existsSync(raw)) throw new Error(`the raw recording isn't on this computer (${dec.input}): give its place with --recording <file>`);
  const recording = pinRecording(raw, probe);
  const want = dec.stats?.input_duration_s ?? dec.input_info?.duration;
  if (want !== undefined && Math.abs(recording.duration - want) > 0.5)
    throw new Error(`${basename(raw)} is ${recording.duration.toFixed(2)}s, but this edit was made on a ${want.toFixed(2)}s recording`);
  if (dec.input_info && (dec.input_info.width !== recording.width || dec.input_info.height !== recording.height))
    throw new Error(`${basename(raw)} is ${recording.width}x${recording.height}, the edit's recording was ${dec.input_info.width}x${dec.input_info.height}`);

  /* ---------- which interview ---------- */

  const sameRaw = listSessions(root).find((s) => {
    try {
      return readSession(s, root).recording.fingerprint === recording.fingerprint;
    } catch {
      return false;
    }
  });
  const id = opts.id ?? sameRaw ?? idFrom(basename(decisionsPath).replace(/\.decisions\.json$/, ""));
  if (!SESSION_ID.test(id)) throw new Error(`"${id}" can't be an interview's name: lowercase letters, digits and dashes, 3 to 60`);
  if (sameRaw && opts.id && sameRaw !== opts.id) notes.push(`this raw recording is also the recording of "${sameRaw}"`);
  const old = existsSync(join(sessionDir(id, root), "edit.json")) ? readSession(id, root) : null;
  if (old && old.recording.fingerprint !== recording.fingerprint)
    throw new Error(`"${id}" is the recipe of another recording (${old.recording.name}): pick another --id`);
  const trello = opts.trello ?? old?.recording.trello;
  if (trello) recording.trello = trello;

  /* ---------- the edit and the reels ---------- */

  const edit = (opts.exportEdit ?? ((d: string) => seshExport(d, root)))(decisionsPath);
  const priv = readPrivate(id, root);
  // once the guest's name is kept private for this interview, it stays private
  const guestPrivate = opts.guestPrivate || !!priv.artist;
  const reels: Record<string, ReelRecipe> = { ...(old?.reels ?? {}) };
  for (const { def, defPath } of findReels(decisionsPath)) {
    const file = resolve(dirname(defPath), def.episode!.clean);
    if (!existsSync(file)) {
      notes.push(`left out reel ${def.slug}: its clean cut ${basename(file)} isn't here (its size decides the crops)`);
      continue;
    }
    const size = probe(file);
    const method = cleanMethod(file, size, recording);
    if (!method) {
      notes.push(`left out reel ${def.slug}: can't tell how ${basename(file)} was upscaled (name it <name>.clean.x4plus${size.height}p.mp4 or .lanczos${size.height}p.mp4)`);
      continue;
    }
    let rendered: ReelRecipe["rendered"] = null;
    const out = def.output ? resolve(dirname(defPath), def.output) : join(dirname(defPath), `${def.slug}.reel.mp4`);
    try {
      const v = JSON.parse(readFileSync(renderSidecar(out), "utf8"));
      if (/^[0-9a-f]{40}$/.test(v.commit) && typeof v.dirty === "boolean") rendered = { commit: v.commit, dirty: v.dirty };
    } catch {
      // not rendered here
    }
    const r = reelToRecipe(def, edit, { width: size.width, height: size.height, method }, rendered);
    if (guestPrivate && r.artist) {
      priv.artist = r.artist;
      delete r.artist;
    }
    if ((def.segments ?? []).some((s) => s.note)) notes.push(`reel ${r.slug}: its spans' notes stay out of the recipe (they can quote the interview)`);
    reels[r.slug] = r;
  }
  if (guestPrivate) for (const r of Object.values(reels)) if (r.artist) (priv.artist = r.artist), delete r.artist;

  /* ---------- the cold open: what can't be public goes in private/ ---------- */

  const tsrc = (dec.transcript?.path && existsSync(dec.transcript.path) ? dec.transcript.path : null) ?? null;
  const words: string[] = tsrc ? JSON.parse(readFileSync(tsrc, "utf8")).words.map((w: { word: string }) => w.word) : [];
  const moved = privateColdOpen(edit, guestPrivate ? priv.artist : undefined, words);
  if (Object.keys(moved).length) priv.cold_open = moved;
  else delete priv.cold_open;
  for (const [k, m] of Object.entries(moved))
    notes.push(`cold open highlight ${k}: its ${[m.topic && "topic", m.phrases && "corrected captions"].filter(Boolean).join(" and ")} ` +
      `stay on this computer (private/): ${m.topic ? "it names the guest" : "they quote the interview"}`);

  /* ---------- never lose what Dean accepted, never commit a preview ---------- */

  if (old && !opts.replace) {
    const changed = [
      ...(sameEdit(old.edit, edit) ? [] : ["the edit"]),
      ...Object.keys(reels).filter((k) => old.reels[k] && JSON.stringify(old.reels[k].spans) !== JSON.stringify(reels[k].spans)).map((k) => `reel ${k}`),
    ];
    const accepted = Object.values(readReviewed(id, root)).some((v) => v.status === "accepted");
    if (changed.length && dec.recipe !== undefined)
      throw new Error(
        `Not written: ${changed.join(" and ")} of this render isn't the recipe as it is (a preview with suggestions in?). ` +
          `Render the recipe itself (bun run recipe render ${id}) and write from that.`,
      );
    if (changed.length && accepted)
      throw new Error(
        `Not written: ${changed.join(" and ")} would lose changes from suggestions Dean accepted for "${id}". ` +
          `Render from the recipe (bun run recipe render ${id}) and write from that render, or pass --replace to drop them on purpose.`,
      );
  }

  /* ---------- check it all before writing anything ---------- */

  const session: Session = { id, dir: sessionDir(id, root), recording, edit, reels };
  const files: [string, unknown][] = [
    [`sessions/${id}/recording.json`, recording],
    [`sessions/${id}/edit.json`, edit],
    ...Object.values(reels).map((r): [string, unknown] => [`sessions/${id}/reels/${r.slug}.json`, r]),
  ];
  const problems = files.flatMap(([p, v]) => fileProblems(p, JSON.stringify(v), words));
  if (problems.length) throw new Error(`Not written: the recipe would put this in the public repo:\n  ${problems.join("\n  ")}`);

  writeSession(session);
  mkdirSync(privateDir(id, root), { recursive: true });
  if (tsrc && resolve(tsrc) !== resolve(transcriptFile(id, root))) copyFileSync(tsrc, transcriptFile(id, root));
  if (!tsrc) notes.push("no transcript next to the edit: the first render on this computer transcribes the raw again");
  writePrivate(id, { ...priv, raw, ...(opts.link ? { link: opts.link } : {}) }, root);
  return { id, dir: session.dir, notes, session };
}
