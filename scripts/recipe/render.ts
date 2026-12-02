/**
 * Render an interview from its recipe and this computer's copy of the raw recording (#64).
 *
 *   bun run recipe render <id> [--recording <raw>] [--only edit|<reel>,...] [--with <suggestion>,...] [--exact] [--cut-only]
 *
 * 1. finds the raw recording (--recording, where it was last time, or by its name in the
 *    usual download folders) and checks it's the one the recipe was made on (fingerprint,
 *    size, length, frame rate and size);
 * 2. checks the code: what the recipe was last rendered with against this checkout. A
 *    difference is a warning; with --exact it stops (and says which version to render from);
 * 3. builds the full decisions from the recipe and the transcript (sesh-recipe decisions:
 *    transcribes the raw once if this computer has no transcript yet), into out/sessions/<id>/;
 * 4. renders the edit and its clean cut (sesh-edit --from-decisions), each upscale a reel
 *    needs (sesh-upscale), then every reel (make-reel; --cut-only stops before Remotion).
 *
 * --with renders a preview with suggestions applied that aren't accepted yet. Nothing in
 * sessions/ changes, except that a recipe rendered as it is, from saved code, records
 * which code rendered it (when it doesn't say yet).
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT } from "../template-media";
import { renderSidecar, type ReelDef } from "../reel/make-reel";
import {
  cleanFileName,
  cleanSizeProblem,
  codeCheck,
  distinctCleans,
  introDigest,
  findByName,
  formatReport,
  packagesCheck,
  probeRecording,
  recordingFolders,
  recordingProblems,
  renderVersion,
  type Check,
} from "./pin";
import {
  applyChange,
  cleanToEdit,
  localDecisions,
  outDir,
  rawSpanToClean,
  rawToClean,
  readPrivate,
  readSession,
  timeline,
  transcriptFile,
  writePrivate,
  writeSession,
  type Session,
  type Suggestion,
} from "./recipe";

function run(cmd: string[], cwd: string) {
  console.log(`\n$ ${cmd.join(" ")}`);
  const res = spawnSync(cmd[0], cmd.slice(1), { cwd, stdio: "inherit" });
  if (res.status !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")} failed (exit ${res.status})`);
}

/** The raw recording on this computer: given, remembered, or found by name; checked against the recipe. */
export function locateRaw(s: Session, given?: string, root = ROOT): string {
  const priv = readPrivate(s.id, root);
  const candidates = [given && resolve(given), priv.raw, findByName(s.recording, recordingFolders())].filter((x): x is string => !!x && existsSync(x));
  if (!candidates.length)
    throw new Error(
      `the raw recording of "${s.id}" (${s.recording.name}) isn't on this computer` +
        `${given ? ` (not at ${given})` : ""}: download it (the Trello card${s.recording.trello ? `: ${s.recording.trello}` : ""}) ` +
        `and say where it is.`,
    );
  const raw = candidates[0];
  const problems = recordingProblems(s.recording, raw);
  if (problems.length) throw new Error(`${raw}:\n  ${problems.join("\n  ")}`);
  if (priv.raw !== raw) writePrivate(s.id, { ...priv, raw }, root);
  return raw;
}

/**
 * The full decisions (with the caption words: private) from the recipe, into
 * out/sessions/<id>/. Transcribes `raw` first when this computer has no transcript.
 * `recipe` is the (possibly previewed) recipe to build from; clips and a custom intro get
 * their paths on this computer.
 */
export function buildDecisions(s: Session, raw: string | null, root = ROOT, wordsOnly = false): string {
  const out = outDir(s.id, root);
  mkdirSync(out, { recursive: true });
  const priv = readPrivate(s.id, root);
  const local = JSON.parse(JSON.stringify(s.edit));
  const where = (name: string) => priv.files?.[name] ?? findByName({ name }, recordingFolders(raw ? [resolve(raw, "..")] : []));
  for (const ins of local.inserts)
    if (ins.kind === "clip") {
      const p = where(ins.file);
      if (p) ins.path = resolve(p);
      else if (!wordsOnly) throw new Error(`the edit inserts ${ins.file}, which isn't on this computer: put it next to the raw recording`);
    }
  if (local.intro?.custom) {
    const p = where(local.intro.file);
    if (p) local.intro.path = resolve(p);
    else if (!wordsOnly) throw new Error(`the edit uses a custom intro, ${local.intro.file}, which isn't on this computer: put it next to the raw recording`);
  }
  // the cold open's private parts (a topic naming the guest, captions corrected by hand) from this computer
  for (const [k, m] of Object.entries(priv.cold_open ?? {})) {
    const h = local.cold_open?.highlights?.[Number(k) - 1];
    if (h) Object.assign(h, m);
  }
  const recipeFile = join(out, `${s.id}.recipe.json`);
  writeFileSync(recipeFile, JSON.stringify(local, null, 1));
  const infoFile = join(out, `${s.id}.recording.json`);
  writeFileSync(infoFile, JSON.stringify(s.recording, null, 1));
  if (!existsSync(transcriptFile(s.id, root)) && !raw)
    throw new Error(`this computer has no transcript of "${s.id}" yet: it's made from the raw recording (${s.recording.name}), so I need that first`);
  run(
    [
      "uv", "run", "sesh-recipe", "decisions", recipeFile,
      "--info", infoFile,
      "--transcript", transcriptFile(s.id, root),
      ...(raw ? ["--raw", raw] : []),
      ...(wordsOnly ? ["--words-only"] : []),
      "--work-dir", join(out, `${s.id}.work`),
      "-o", localDecisions(s.id, root),
    ],
    join(root, "longform"),
  );
  return localDecisions(s.id, root);
}

/** The reel as make-reel's definition, in the clean cut's time, reading this computer's clean cut and decisions. */
export function localReelDef(s: Session, slug: string, root = ROOT): ReelDef {
  const r = s.reels[slug];
  const tm = timeline(s.edit);
  const segments = r.spans.map((sp, i) => {
    try {
      const [start, end] = rawSpanToClean(tm, sp.raw);
      return { start, end, ...(sp.shot ? { shot: sp.shot } : {}) };
    } catch (err) {
      throw new Error(`reel ${slug}, clip ${i + 1}: ${err instanceof Error ? err.message : err}`);
    }
  });
  const at = (t: number) => {
    const c = rawToClean(tm, t, "start");
    if (c === null) throw new Error(`reel ${slug}: a word fix at ${t}s of the raw recording isn't in the edit`);
    return Math.round(c * 1000) / 1000;
  };
  const artist = r.artist ?? readPrivate(s.id, root).artist;
  if (!artist) throw new Error(`reel ${slug} has no guest name: it isn't public yet, so it's in private/private.json ("artist") on Dean's computer`);
  return {
    slug,
    title: r.title,
    artist,
    episodeLabel: r.episodeLabel,
    cta: r.cta,
    ...(r.intro ? { intro: r.intro as ReelDef["intro"] } : {}),
    ...(r.outro ? { outro: r.outro as ReelDef["outro"] } : {}),
    ...(r.banner ? { banner: r.banner as ReelDef["banner"] } : {}),
    episode: { clean: cleanFileName(s.id, r.clean), decisions: `${s.id}.decisions.json` },
    ...(r.shots ? { shots: r.shots } : {}),
    ...(r.floorY !== undefined ? { floorY: r.floorY } : {}),
    segments,
    ...(r.wordFixes?.length
      ? {
          wordFixes: r.wordFixes.map((f) => ({
            t: at(f.raw),
            ...(f.match !== undefined ? { match: f.match } : {}),
            ...(f.w !== undefined ? { w: f.w } : {}),
            ...(f.at_raw !== undefined ? { at: at(f.at_raw) } : {}),
            ...(f.d !== undefined ? { d: f.d } : {}),
            ...(f.drop ? { drop: true } : {}),
          })),
        }
      : {}),
  };
}

export type RenderOptions = {
  id: string;
  recording?: string;
  only?: string[];
  /** Suggestions to preview, applied in this order (not accepted). */
  with?: Suggestion[];
  exact?: boolean;
  cutOnly?: boolean;
  /** Allow an x4plus upscale (hours: the GPU box only). */
  x4plus?: boolean;
  root?: string;
};

/** Where this computer's copy of the edit's intro is (sesh-edit's built one, or a custom one next to the raw). */
function introFile(s: Session, raw: string, root: string): string | null {
  const intro = s.edit.intro;
  if (!intro) return null;
  if (intro.custom) return readPrivate(s.id, root).files?.[intro.file] ?? findByName({ name: intro.file }, recordingFolders([resolve(raw, "..")]));
  const p = join(root, "longform", "src", "sesh_edit", "assets", "intro", intro.file);
  return existsSync(p) ? p : null;
}

function probeOut(file: string): string {
  const p = probeRecording(file);
  return `${Math.round(p.duration * p.fps)} frames, ${p.duration.toFixed(2)} s, ${p.width}x${p.height}`;
}

export async function renderSession(opts: RenderOptions): Promise<string[]> {
  const root = opts.root ?? ROOT;
  const saved = readSession(opts.id, root);
  let s = saved;
  for (const sug of opts.with ?? []) s = applyChange(s, sug.change);
  const preview = (opts.with ?? []).length > 0;

  const known = ["edit", ...Object.keys(s.reels)];
  const only = opts.only?.length ? opts.only : known;
  const unknown = only.filter((o) => !known.includes(o));
  if (unknown.length) throw new Error(`--only ${unknown.join(", ")}: "${s.id}" has ${known.join(", ")}`);
  const reels = only.filter((o) => o !== "edit");

  /* ---------- checks ---------- */

  const raw = locateRaw(s, opts.recording, root);
  const checks: Check[] = [{ label: `raw recording ${raw}`, ok: true }];
  const code = (commit: string | undefined, scope: "edit" | "reel", what: string): Check => {
    if (!commit) return { label: `${what}: no render recorded yet, so nothing to compare the code with`, ok: true };
    const c = codeCheck(commit, root, scope, `${what}: code at ${commit.slice(0, 7)}`);
    if (c.ok) return c;
    const fix = `to render exactly that: git worktree add ../recipe-${commit.slice(0, 7)} ${commit}, then bun install and (cd longform && uv sync) there, and render from it`;
    return opts.exact ? { ...c, detail: [...(c.detail ?? []), fix] } : { ...c, warn: true, detail: [...(c.detail ?? []), "rendering with this checkout's code (newer); --exact refuses instead"] };
  };
  checks.push(code(s.edit.rendered?.code?.commit, "edit", "the edit"));
  // the intro is built on each computer (bun run render:intro): a different build changes the edit and its timing
  const intro = introFile(s, raw, root);
  const wantIntro = s.edit.rendered?.intro_digest;
  if (s.edit.intro && !intro)
    checks.push({ label: `the intro ${s.edit.intro.file}`, ok: false, detail: [s.edit.intro.custom ? "not on this computer: put it next to the raw recording" : "not built yet: bun run render:intro"] });
  else if (intro && wantIntro && introDigest(intro) !== wantIntro) {
    const detail = ["this computer's intro isn't the one the edit was last rendered with (built from other code, or changed since)"];
    checks.push(opts.exact ? { label: "the intro", ok: false, detail } : { label: "the intro", ok: false, warn: true, detail: [...detail, "rendering with this one; --exact refuses instead"] });
  } else if (intro) checks.push({ label: "the intro", ok: true });
  const slow = reels.filter((r) => s.reels[r].clean.method === "x4plus");
  if (slow.length && !opts.x4plus && !opts.cutOnly)
    checks.push({
      label: `reel ${slow.join(", ")} is cut from an x4plus upscale`,
      ok: false,
      detail: ["that upscale takes hours and runs on the GPU box only: render it there with --x4plus, or leave the reel out (--only edit)"],
    });
  for (const slug of reels) checks.push(code(s.reels[slug].rendered?.commit, "reel", `reel ${slug}`));
  if (reels.length && !opts.cutOnly) checks.push(packagesCheck(root));
  const report = formatReport(checks);
  console.log(report.text);
  if (!report.ok) throw new Error("\nNot rendering: fix what's listed first.");

  /* ---------- the edit and its clean cut ---------- */

  const out = outDir(s.id, root);
  const decisions = buildDecisions(s, raw, root);
  const edited = join(out, `${s.id}.edited.mp4`);
  run(["uv", "run", "sesh-edit", raw, "--from-decisions", decisions, "-o", edited, "--work-dir", join(out, `${s.id}.work`)], join(root, "longform"));
  const results = [`Edit: ${edited} (${probeOut(edited)})`, `Clean cut: ${join(out, `${s.id}.clean.mp4`)} (${probeOut(join(out, `${s.id}.clean.mp4`))})`];

  /* ---------- upscales, then the reels ---------- */

  for (const clean of distinctCleans(reels.map((r) => s.reels[r]))) {
    const file = join(out, cleanFileName(s.id, clean));
    if (clean.method !== "none")
      run(["uv", "run", "sesh-upscale", join(out, `${s.id}.clean.mp4`), "-o", file, "--method", clean.method, "--height", String(clean.height)], join(root, "longform"));
    const problem = cleanSizeProblem(clean, probeRecording(file));
    if (problem) throw new Error(problem);
  }
  for (const slug of reels) {
    const def = join(out, `${slug}.reel.json`);
    writeFileSync(def, JSON.stringify(localReelDef(s, slug, root), null, 1));
    const output = join(out, `${slug}.reel.mp4`);
    run(["bun", join("scripts", "reel", "make-reel.ts"), def, "--out", output, ...(opts.cutOnly ? ["--cut-only"] : [])], root);
    results.push(opts.cutOnly ? `Reel ${slug}: cut only (no render): ${def}` : `Reel ${slug}: ${output} (${probeOut(output)})`);
  }

  /* ---------- a recipe rendered as it is: record which code did it ---------- */

  if (!preview && !opts.cutOnly) {
    let stamped = false;
    const ver = renderVersion("edit", root);
    if (only.includes("edit") && saved.edit.rendered === null && ver && !ver.dirty) {
      const d = JSON.parse(readFileSync(decisions, "utf8"));
      saved.edit.rendered = { code: d.render?.code ?? ver, intro_digest: d.render?.intro_digest ?? null };
      delete saved.edit.as_rendered; // this render is now the edit people watch
      stamped = true;
    }
    for (const slug of reels)
      if (saved.reels[slug].rendered === null) {
        try {
          const v = JSON.parse(readFileSync(renderSidecar(join(out, `${slug}.reel.mp4`)), "utf8"));
          if (v.dirty === false) (saved.reels[slug].rendered = { commit: v.commit, dirty: false }), (stamped = true);
        } catch {
          // no sidecar: leave it
        }
      }
    if (stamped) {
      writeSession(saved);
      results.push(`Recorded which code rendered it in sessions/${s.id}/ (save that).`);
    }
  }
  const words = JSON.parse(readFileSync(decisions, "utf8")).transcript?.same_as_recipe;
  if (words === false) results.push("Note: this computer's transcript isn't the one the edit was made with: a caption word or its timing may differ slightly.");
  if (preview) results.push(`Preview with ${opts.with!.map((x) => x.id).join(", ")} applied (not accepted; the recipe is unchanged).`);
  results.push(`The edit starts the interview at ${cleanToEdit(s.edit, 0).toFixed(2)} s (after the intro).`);
  return results;
}
