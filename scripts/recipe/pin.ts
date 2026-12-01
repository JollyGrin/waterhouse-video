/**
 * Pinning an interview's render (#60, #64): the raw recording's identity (fingerprint and
 * probe), which code a part was rendered with, the clean cut a reel's crops are measured
 * in, and the checks that say whether this computer renders the same thing.
 *
 * Kept from the share bundles of #61/#63 when sharing moved from Dropbox to GitHub: the
 * recipe in sessions/<id>/ (recipe.ts) pins the same things, and `bun run recipe render`
 * (render.ts) checks them before it renders.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { findBin } from "../lib/ff";
import { ROOT } from "../template-media";

/** The fast fingerprint reads this much from each end of the recording. */
export const FINGERPRINT_CHUNK = 16 * 1024 * 1024;

export type RecordingInfo = { duration: number; fps: number; width: number; height: number };

/** sessions/<id>/recording.json: which raw recording the recipe was made on. */
export type PinnedRecording = RecordingInfo & {
  /** The file name it was uploaded under (everyone downloads the same file). */
  name: string;
  bytes: number;
  /** sha256 of the size, the first and the last 16 MiB (the whole file when it's smaller). */
  fingerprint: string;
  /** The Trello card the raw was posted on, if known. */
  trello?: string;
};

/* ---------- hashing ---------- */

export function sha256File(file: string): string {
  const hash = createHash("sha256");
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(4 * 1024 * 1024);
    let n: number;
    while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/**
 * Read `len` bytes at `from`, or up to the end of the file. One readSync can return fewer
 * bytes than asked (network drives, Dropbox Smart Sync), so it loops.
 */
export function readFully(fd: number, len: number, from: number, read: typeof readSync = readSync): Buffer {
  const buf = Buffer.alloc(len);
  let got = 0;
  while (got < len) {
    const n = read(fd, buf, got, len - got, from + got);
    if (n <= 0) break;
    got += n;
  }
  return buf.subarray(0, got);
}

/** sha256 of the size and both ends: seconds on a 10 GB recording, and a different take never matches. */
export function fingerprint(file: string, chunk = FINGERPRINT_CHUNK, read: typeof readSync = readSync): string {
  const size = statSync(file).size;
  const hash = createHash("sha256").update(`${size}\n`);
  const fd = openSync(file, "r");
  try {
    const take = (from: number, len: number) => hash.update(readFully(fd, len, from, read));
    if (size <= 2 * chunk) take(0, size);
    else {
      take(0, chunk);
      take(size - chunk, chunk);
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/**
 * An intro's fingerprint: its video and its sidecars (.json open point, .flac / .wav sound),
 * by name and sha256. sesh_edit/provenance.py computes the same at render time.
 */
export function introDigest(file: string): string {
  const stem = basename(file).replace(/\.[^.]+$/, "");
  const names = [basename(file), ...[".json", ".flac", ".wav"].map((e) => stem + e)].filter((n, i, all) => all.indexOf(n) === i);
  const lines = names
    .filter((n) => existsSync(join(dirname(file), n)))
    .sort()
    .map((n) => `${n}:${sha256File(join(dirname(file), n))}`);
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

/* ---------- probing ---------- */

/** Duration, frame rate and frame size, read the way sesh-edit's media.probe reads them. */
export function probeRecording(file: string): RecordingInfo {
  const bin = findBin("ffprobe");
  if (!bin) throw new Error("ffprobe not found: install ffmpeg (GETTING-STARTED.md section 1)");
  const res = spawnSync(
    bin,
    ["-v", "error", "-select_streams", "v:0", "-show_entries", "format=duration:stream=width,height,r_frame_rate", "-of", "json", file],
    { encoding: "utf8" },
  );
  if (res.status !== 0) throw new Error(`can't read ${basename(file)} as a video: ${res.stderr.trim()}`);
  const j = JSON.parse(res.stdout);
  const v = j.streams?.[0];
  if (!v) throw new Error(`${basename(file)} has no video`);
  const [num, den] = String(v.r_frame_rate).split("/").map(Number);
  return { duration: Number(j.format.duration), fps: num / (den || 1), width: v.width, height: v.height };
}

export function pinRecording(file: string, probe = probeRecording): PinnedRecording {
  return { name: basename(file), bytes: statSync(file).size, fingerprint: fingerprint(file), ...probe(file) };
}

/** Problems with using `file` as the recording `pin` describes; empty = it's the same file. */
export function recordingProblems(pin: PinnedRecording, file: string, probe = probeRecording): string[] {
  if (!existsSync(file)) return [`the recording ${file} isn't there`];
  const name = basename(file);
  const out: string[] = [];
  const bytes = statSync(file).size;
  if (bytes !== pin.bytes) out.push(`${name} is ${bytes} bytes, the interview's raw recording is ${pin.bytes}`);
  else if (fingerprint(file) !== pin.fingerprint) out.push(`${name} is the right size but different content: not the same recording`);
  let info: RecordingInfo;
  try {
    info = probe(file);
  } catch (err) {
    return [...out, err instanceof Error ? err.message : String(err)];
  }
  if (Math.abs(info.duration - pin.duration) > 0.1) out.push(`${name} is ${info.duration.toFixed(2)}s long, the raw recording is ${pin.duration.toFixed(2)}s`);
  if (Math.abs(info.fps - pin.fps) > 0.01) out.push(`${name} is ${info.fps.toFixed(3)} fps, the raw recording is ${pin.fps.toFixed(3)} fps`);
  if (info.width !== pin.width || info.height !== pin.height)
    out.push(`${name} is ${info.width}x${info.height}, the raw recording is ${pin.width}x${pin.height}`);
  if (out.length) out.unshift("WRONG RECORDING: not this interview's raw recording");
  return out;
}

/** Where a downloaded raw recording usually is. */
export function recordingFolders(extra: string[] = [], home = homedir()): string[] {
  return [
    ...extra,
    join(home, "Movies", "waterhouse", "in"), // Macs (GETTING-STARTED.md)
    join(home, "Videos", "sesh-in"), // the GPU box
    join(home, "Downloads"),
    join(home, "Desktop"),
  ];
}

/** The first file named like the pinned one with its size in `folders`, else one with its name (preflight then says it's wrong). */
export function findByName(pin: { name: string; bytes?: number }, folders: string[]): string | null {
  const hits = folders.map((d) => join(d, pin.name)).filter((p) => existsSync(p));
  return hits.find((p) => pin.bytes === undefined || statSync(p).size === pin.bytes) ?? hits[0] ?? null;
}

/* ---------- the code ---------- */

export function git(args: string[], cwd = ROOT) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { ok: res.status === 0, out: (res.stdout ?? "").trim(), err: (res.stderr ?? "").trim() };
}

/** What a render can't depend on, so it may differ from the pinned commit. */
export const CODE_EXCLUDES = [
  "*.md",
  "**/*.test.ts",
  "**/*.test.tsx",
  "longform/tests/**",
  ".github/**",
  ".gitignore",
  // the recipes themselves, and the commands that read them (not what renders)
  "sessions/**",
  "scripts/recipe/cli.ts",
  "scripts/recipe/suggest.ts",
  "scripts/recipe/branches.ts",
];

/**
 * Which code a part's render depends on. The edit (and every clean cut) is sesh-edit,
 * `longform/` (its intro is pinned by fingerprint); a reel is everything else (Remotion,
 * scripts/reel/, its media).
 */
export type CodeScope = "edit" | "reel";
const SCOPE_PATHS: Record<CodeScope, string[]> = {
  edit: ["longform"],
  reel: [".", ":(exclude)longform/**"],
};
const scopePathspec = (scope: CodeScope) => [...SCOPE_PATHS[scope], ...CODE_EXCLUDES.map((p) => `:(exclude)${p}`)];

/** HEAD, and whether the working tree's render code for `scope` differs from it (recorded at render time). */
export function renderVersion(scope: CodeScope, root = ROOT): { commit: string; dirty: boolean } | null {
  const head = git(["rev-parse", "HEAD"], root);
  if (!head.ok || !/^[0-9a-f]{40}$/.test(head.out)) return null;
  const diff = git(["diff", "--name-only", "HEAD", "--", ...scopePathspec(scope)], root);
  return { commit: head.out, dirty: !diff.ok || diff.out !== "" };
}

export type Check = {
  label: string;
  ok: boolean;
  warn?: boolean;
  detail?: string[];
  /** A code check: the commit it compared with. */
  commit?: string;
};

/** Is the pinned commit here, and does this checkout's code (for `scope`) match it? */
export function codeCheck(commit: string, root = ROOT, scope: CodeScope, label: string): Check {
  if (!git(["cat-file", "-e", `${commit}^{commit}`], root).ok)
    return { label, ok: false, commit, detail: ["that version of the code isn't on this computer: get the latest work (git fetch)"] };
  const head = git(["rev-parse", "HEAD"], root).out;
  // Working tree against the commit, so unsaved edits count too.
  const diff = git(["diff", "--name-only", commit, "--", ...scopePathspec(scope)], root);
  const files = diff.out ? diff.out.split("\n") : [];
  if (files.length === 0) return { label, ok: true, commit, detail: head === commit ? undefined : ["checked out elsewhere, but the code is the same"] };
  return {
    label,
    ok: false,
    commit,
    detail: [`this checkout's code differs from it in ${files.length} file(s): ${files.slice(0, 8).join(", ")}${files.length > 8 ? ", ..." : ""}`],
  };
}

export function toolVersions() {
  const first = (cmd: string | null, args: string[]) => {
    if (!cmd) return null;
    const res = spawnSync(cmd, args, { encoding: "utf8" });
    return res.status === 0 ? (res.stdout || res.stderr).split("\n")[0].trim() : null;
  };
  return { ffmpeg: first(findBin("ffmpeg"), ["-version"]), bun: Bun.version, uv: first(Bun.which("uv"), ["--version"]) };
}

/** Do the installed node packages match package.json's pinned versions (Remotion, fonts)? */
export function packagesCheck(root = ROOT): Check {
  const label = "node packages";
  let deps: Record<string, string>;
  try {
    deps = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).dependencies ?? {};
  } catch {
    return { label, ok: false, detail: ["no package.json"] };
  }
  const off: string[] = [];
  for (const [name, want] of Object.entries(deps)) {
    if (!/^\d+\.\d+\.\d+$/.test(want)) continue; // only exact pins can be compared
    let have: string | null = null;
    try {
      have = JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")).version;
    } catch {
      have = null;
    }
    if (have !== want) off.push(`${name} ${have ?? "missing"} (want ${want})`);
  }
  return off.length ? { label, ok: false, detail: [...off.slice(0, 6), "run bun install --frozen-lockfile"] } : { label, ok: true };
}

export function formatReport(checks: Check[]): { text: string; ok: boolean } {
  const lines: string[] = [];
  for (const c of checks) {
    lines.push(`${c.ok ? "ok  " : c.warn ? "warn" : "FAIL"}  ${c.label}`);
    for (const d of c.detail ?? []) lines.push(`        ${d}`);
  }
  const failed = checks.filter((c) => !c.ok && !c.warn);
  return { text: lines.join("\n"), ok: failed.length === 0 };
}

/* ---------- the clean cut a reel reads ---------- */

/**
 * The clean cut a reel reads: sesh-edit's own (`none`, the recording's frame size) or an
 * upscale of it (`sesh-upscale --method <method> --height <height>`), which the render
 * redoes after the clean cut. A reel's crops are in its pixels.
 */
export type CleanSpec = { width: number; height: number; method: "none" | "lanczos" | "x4plus" };

/** Each clean cut the reels need, once. */
export function distinctCleans(reels: { clean: CleanSpec }[]): CleanSpec[] {
  const seen = new Map<string, CleanSpec>();
  for (const r of reels) seen.set(JSON.stringify(r.clean), r.clean);
  return [...seen.values()];
}

/** The clean cut's file name for this spec. */
export function cleanFileName(episode: string, clean: CleanSpec): string {
  return clean.method === "none" ? `${episode}.clean.mp4` : `${episode}.clean.${clean.method}${clean.height}p.mp4`;
}

/**
 * How the clean cut at `file` was made: the recording's own size is sesh-edit's cut;
 * anything else is an upscale, named by its file name (".x4plus1080p") or by the
 * sesh-upscale work folder next to it. null = can't tell.
 */
export function cleanMethod(file: string, size: { width: number; height: number }, recording: { width: number; height: number }): CleanSpec["method"] | null {
  if (size.width === recording.width && size.height === recording.height) return "none";
  const name = basename(file).toLowerCase();
  if (name.includes("x4plus")) return "x4plus";
  if (name.includes("lanczos")) return "lanczos";
  const status = join(dirname(file), basename(file).replace(/\.mp4$/i, "") + ".upscale-work", "status.json");
  try {
    const method = JSON.parse(readFileSync(status, "utf8")).settings?.method;
    if (method === "x4plus" || method === "lanczos") return method;
  } catch {
    // no work folder: unknown
  }
  return null;
}

/** The reel's crops are in the recipe's clean cut's pixels: a rebuilt one of another size must not be used. */
export function cleanSizeProblem(want: CleanSpec, got: { width: number; height: number }): string | null {
  return want.width === got.width && want.height === got.height
    ? null
    : `the rebuilt clean cut is ${got.width}x${got.height}, but the reel was cut from a ${want.width}x${want.height} one ` +
        `(${want.method === "none" ? "sesh-edit's own" : `a ${want.method} upscale`}): its crops would be wrong. Not rendering.`;
}
