import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprint, introDigest, recordingProblems, type PinnedRecording, type RecordingInfo } from "./pin";
import {
  applyChange,
  cleanRangeToRaw,
  clock,
  insertIndex,
  cleanToRaw,
  cutKeeps,
  describe as describeChange,
  fileProblems,
  localDecisions,
  parseRange,
  quotesTranscript,
  rawSpanToClean,
  rawToClean,
  readSession,
  sessionProblems,
  snapEdge,
  textProblems,
  timeline,
  type EditRecipe,
  type RawWord,
  type ReelRecipe,
  type Session,
} from "./recipe";
import { gather } from "./branches";
import { buildChange, decide, suggest } from "./suggest";
import { localReelDef } from "./render";
import { privateColdOpen, seshExport, writeRecipe } from "./write";

// Everything here is made up and tiny: no real recordings, no renders (#64).

const TMP = mkdtempSync(join(tmpdir(), "recipe-test-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const bytes = (n: number, seed: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 31 + seed) % 251));
const INFO: RecordingInfo = { duration: 100, fps: 25, width: 640, height: 360 };

function edit(over: Partial<EditRecipe> = {}): EditRecipe {
  return {
    _about: "test",
    _times: "test",
    format: 1,
    edit_offset_s: 4,
    av_offset_s: 0,
    take_start_audio_s: 10,
    keep_raw: [
      [10, 20],
      [30, 50],
      [60, 80],
    ],
    inserts: [],
    intro: { file: "fuse-16x9.webm", open_s: 4 },
    audio: { mix: "centred" },
    params: { fillers: ["um"] },
    style: { font_px_1080: 68 },
    word_fixes: [],
    transcript: null,
    rendered: null,
    ...over,
  };
}

function reel(spans: [number, number][]): ReelRecipe {
  return {
    _about: "test",
    _times: "test",
    format: 1,
    slug: "guest-best",
    title: "Guest - the best bit",
    artist: "GUEST",
    episodeLabel: "WATERHOUSE SESSIONS",
    cta: "FULL INTERVIEW ON YOUTUBE",
    clean: { width: 640, height: 360, method: "none" },
    spans: spans.map((raw) => ({ raw })),
    rendered: null,
  };
}

const REC: PinnedRecording = { name: "WH-guest.mp4", bytes: 5000, fingerprint: "f".repeat(64), ...INFO };
const session = (e = edit(), reels: ReelRecipe[] = []): Session => ({
  id: "2026-11-24-guest",
  dir: join(TMP, "nowhere"),
  recording: REC,
  edit: e,
  reels: Object.fromEntries(reels.map((r) => [r.slug, r])),
});

describe("fingerprint and intro", () => {
  it("tells two same-size files apart, and survives short reads", () => {
    const a = join(TMP, "a.bin");
    const b = join(TMP, "b.bin");
    const buf = bytes(10_000, 3);
    writeFileSync(a, buf);
    buf[buf.length - 1] ^= 1;
    writeFileSync(b, buf);
    expect(fingerprint(a, 1000)).not.toBe(fingerprint(b, 1000));
    const short: typeof readSync = ((fd: number, buf: Buffer, off: number, len: number, pos: number) =>
      readSync(fd, buf, off, Math.min(len, 7), pos)) as typeof readSync;
    expect(fingerprint(a, 1000, short)).toBe(fingerprint(a, 1000));
  });

  it("names a wrong recording", () => {
    const f = join(TMP, "WH-guest.mp4");
    writeFileSync(f, bytes(5000, 1));
    const pin = { ...REC, fingerprint: fingerprint(f) };
    expect(recordingProblems(pin, f, () => INFO)).toEqual([]);
    expect(recordingProblems({ ...pin, bytes: 4999 }, f, () => INFO)[0]).toContain("WRONG RECORDING");
    expect(recordingProblems(pin, f, () => ({ ...INFO, fps: 30 })).join(" ")).toContain("30.000 fps");
  });

  it("fingerprints an intro like sesh-edit does (longform/tests/test_provenance.py)", () => {
    const d = join(TMP, "intro");
    mkdirSync(d);
    writeFileSync(join(d, "intro.webm"), "video");
    writeFileSync(join(d, "intro.json"), '{"open_s": 1}');
    writeFileSync(join(d, "intro.flac"), "sound");
    expect(introDigest(join(d, "intro.webm"))).toBe("08313fdc53ff496287033d6e295be8c45e45c44bf986eb11f124ece7307ec206");
  });
});

describe("raw, clean and edit time", () => {
  // clean: [10,20) -> 0..10, [30,50) -> 10..30, a 3 s card, [60,80) -> 33..53
  const e = edit({ inserts: [{ kind: "card", before_raw: 60, dur_s: 3, fade_s: 0.5, text: "PART TWO" }] });
  const tm = timeline(e);

  it("maps a clean range to the raw pieces it shows, inserts counted", () => {
    expect(cleanRangeToRaw(tm, 5, 15)).toEqual({ raw: [[15, 20], [30, 35]], inserts: 0 });
    expect(cleanRangeToRaw(tm, 28, 35)).toEqual({ raw: [[48, 50], [60, 62]], inserts: 1 });
  });

  it("maps raw to clean, a cut point to the next or previous kept moment", () => {
    expect(rawToClean(tm, 35, "start")).toBe(15);
    expect(rawToClean(tm, 25, "start")).toBe(10); // cut: the next segment's start
    expect(rawToClean(tm, 25, "end")).toBe(10); // cut: the previous segment's end
    expect(rawToClean(tm, 20, "end")).toBe(10);
    expect(rawSpanToClean(tm, [15, 35])).toEqual([5, 15]);
    expect(() => rawSpanToClean(tm, [45, 65])).toThrow("one piece"); // the title card is in between
    expect(cleanToRaw(tm, 10, "start")).toBe(30);
    expect(cleanToRaw(tm, 10, "end")).toBe(20);
    expect(() => cleanToRaw(tm, 31, "start")).toThrow("card");
  });

  it("follows the play order when a part was moved to the front", () => {
    const moved = timeline(edit({ keep_raw: [[60, 70], [10, 20]] }));
    expect(rawToClean(moved, 15, "start")).toBe(15);
    expect(cleanRangeToRaw(moved, 8, 12)).toEqual({ raw: [[68, 70], [10, 12]], inserts: 0 });
  });

  it("parses times people say", () => {
    expect(parseRange("12:40-12:52")).toEqual([760, 772]);
    expect(parseRange("0:25.5–0:39")).toEqual([25.5, 39]);
    expect(() => parseRange("12:52-12:40")).toThrow("before the start");
  });
});

describe("inserts and moved parts", () => {
  it("anchors an insert to its own segment, not to a part moved to the front", () => {
    const keeps: [number, number][] = [[600, 620], [5, 100], [100.5, 200], [200, 600]];
    expect(insertIndex(keeps, 100.5)).toBe(2);
    expect(insertIndex([[600, 620], [5, 100], [101, 200], [200, 600]], 100.5)).toBe(2); // its start was cut away
    expect(insertIndex(keeps, null)).toBe(4);
  });
  it("rounds clock times without a 60th second", () => {
    expect(clock(59.96)).toBe("1:00.0");
    expect(clock(61.04)).toBe("1:01.0");
  });
});

describe("edges go into pauses, never mid-word", () => {
  const words: RawWord[] = [
    { word: "one", start: 10, end: 10.4 },
    { word: "two", start: 11, end: 11.5 }, // a 0.6 s pause before
    { word: "three", start: 11.55, end: 12 }, // a 50 ms one
  ];
  it("stays in a pause, clear of the words; splits a short pause", () => {
    expect(snapEdge(10.7, words)).toBe(10.7);
    expect(snapEdge(10.45, words)).toBe(10.52); // too close to "one"
    expect(snapEdge(11.2, words)).toBe(10.88); // inside "two", nearer its start
    expect(snapEdge(11.4, words)).toBe(11.525); // nearer its end: the short pause after
    expect(snapEdge(12.05, words)).toBe(12.12);
    expect(snapEdge(9.95, words)).toBe(9.88);
  });
});

describe("changes", () => {
  it("cuts raw ranges out of the keep segments", () => {
    expect(cutKeeps([[10, 20], [30, 50]], [[15, 35]])).toEqual([[10, 15], [35, 50]]);
    expect(cutKeeps([[10, 20]], [[0, 100]])).toEqual([]);
  });

  it("a cut shortens the edit and any reel it overlaps; one through a reel clip is refused", () => {
    const s = session(edit(), [reel([[32, 40], [62, 70]])]);
    const after = applyChange(s, { type: "cut", raw: [[36, 45]], snapped: true });
    expect(after.edit.keep_raw).toEqual([[10, 20], [30, 36], [45, 50], [60, 80]]);
    expect(rawSpanToClean(timeline(after.edit), [32, 40])).toEqual([12, 16]); // the reel clip lost 36..40
    expect(s.edit.keep_raw.length).toBe(3); // the original is untouched
    expect(() => applyChange(s, { type: "cut", raw: [[15, 20]], snapped: true })).not.toThrow();
    expect(() => applyChange(after, { type: "cut", raw: [[37, 44]], snapped: true })).toThrow("already cut");
    const split = applyChange(s, { type: "cut", raw: [[34, 36]], snapped: true });
    expect(split.edit.keep_raw[1]).toEqual([30, 34]);
  });

  it("swaps, adds and takes out reel clips, and notices when it was changed since", () => {
    const s = session(edit(), [reel([[32, 40], [62, 70]])]);
    const swapped = applyChange(s, { type: "reel-replace", reel: "guest-best", old: [62, 70], raw: [12, 18], snapped: true });
    expect(swapped.reels["guest-best"].spans.map((x) => x.raw)).toEqual([[32, 40], [12, 18]]);
    expect(() => applyChange(swapped, { type: "reel-replace", reel: "guest-best", old: [62, 70], raw: [12, 18], snapped: true })).toThrow("changed since");
    expect(applyChange(s, { type: "reel-add", reel: "guest-best", raw: [18, 32], snapped: true }).reels["guest-best"].spans).toHaveLength(3); // the cut 20..30 just isn't played
    expect(() => applyChange(s, { type: "reel-add", reel: "guest-best", raw: [21, 29], snapped: true })).toThrow("isn't in the edit");
    expect(applyChange(s, { type: "reel-remove", reel: "guest-best", old: [32, 40] }).reels["guest-best"].spans).toHaveLength(1);
    expect(() => applyChange(s, { type: "reel-add", reel: "nope", raw: [12, 18], snapped: true })).toThrow('no reel "nope"');
  });

  it("describes changes in edit time", () => {
    const s = session(edit(), [reel([[32, 40]])]);
    expect(describeChange(s, { type: "cut", raw: [[36, 45]], snapped: true })).toBe("Cut 0:20.0–0:29.0 of the edit (about 9.0 s shorter)");
    expect(describeChange(s, { type: "reel-replace", reel: "guest-best", old: [32, 40], raw: [12, 18], snapped: true })).toBe(
      'Reel "guest-best": swap clip 1 (0:16.0–0:24.0 of the edit) for 0:06.0–0:12.0 of the edit',
    );
    expect(describeChange(s, { type: "word", from: "Marlo", to: "Marlowe" })).toBe("Captions: Marlo → Marlowe, everywhere");
  });
});

describe("nothing private in a committed recipe", () => {
  it("catches links, paths and quotes", () => {
    const link = "https://www.dropbox.com/scl/fi/abc/x.mp4?dl=0";
    expect(textProblems(link, "x")[0]).toContain("Dropbox");
    expect(textProblems("see https://example.com/a", "x")[0]).toContain("a link");
    expect(textProblems("https://trello.com/c/AbC123/guest", "x")).toEqual([]);
    expect(textProblems("/Users/dean/Movies/in/x.mp4", "x")[0]).toContain("path");
    expect(textProblems('cut where he says "I never liked vinyl"', "x")[0]).toContain("quote");
    expect(textProblems("he's on about 'the old days'", "x")[0]).toContain("quote");
    expect(textProblems("the parking story drags; it's Denzo's call", "x")).toEqual([]);
    expect(textProblems('Captions: "Marlo" → "Marlowe"', "x")).toEqual([]);
  });

  it("catches five words in a row from the interview", () => {
    const t = "Honestly the parking was a nightmare I drove around".split(" ");
    expect(quotesTranscript("cut the bit where the parking was a nightmare!", t)).toBe("the parking was a nightmare");
    expect(quotesTranscript("cut the parking story, it drags", t)).toBeNull();
  });

  it("refuses unknown fields, so a transcript or review list can't ride along", () => {
    const ok = fileProblems("sessions/2026-11-24-guest/edit.json", JSON.stringify(edit()));
    expect(ok).toEqual([]);
    const words = fileProblems("sessions/2026-11-24-guest/edit.json", JSON.stringify({ ...edit(), caption_words: [{ word: "hi" }] }));
    expect(words[0]).toContain("caption_words: not part of a recipe");
    expect(fileProblems("sessions/2026-11-24-guest/private/transcript.json", "{}")[0]).toContain("not a file");
    expect(fileProblems("sessions/2026-11-24-guest/notes.txt", "hi")[0]).toContain("not a file");
    const intro = fileProblems("sessions/2026-11-24-guest/edit.json", JSON.stringify(edit({ intro: { file: "/Users/dean/intro.webm", open_s: 1 } })));
    expect(intro.join(" ")).toContain("path");
  });
});

describe("the cold open in a recipe (#66)", () => {
  const co = () => ({
    highlights: [
      { raw: [100, 108.5] as [number, number], topic: "FIRST STUDIO", bleeps: ["f***ing"] },
      { raw: [400, 409] as [number, number], topic: "TOURING WITH ZEPHYRINE", chapter_raw: 390, bleeps: [],
        phrases: [{ t: 0, text: "and then we drove all night" }] },
    ],
  });

  it("is a valid part of edit.json, and only numbers, short topics and censored words", () => {
    expect(fileProblems("sessions/2026-11-24-guest/edit.json", JSON.stringify(edit({ cold_open: co() })))).toEqual([]);
    const bad = co() as { highlights: Record<string, unknown>[] };
    bad.highlights[0].words = ["hello"];
    expect(fileProblems("sessions/2026-11-24-guest/edit.json", JSON.stringify(edit({ cold_open: bad as never }))).join(" ")).toContain("not part of a recipe");
  });

  it("keeps a topic naming a private guest, and corrected captions that quote the interview, on this computer", () => {
    const e = edit({ cold_open: co() });
    const moved = privateColdOpen(e, "Zephyrine Okafor", "so and then we drove all night to the gig".split(" "));
    expect(moved).toEqual({ "2": { topic: "TOURING WITH ZEPHYRINE", phrases: [{ t: 0, text: "and then we drove all night" }] } });
    expect(e.cold_open!.highlights[1].topic).toBeUndefined();
    expect(e.cold_open!.highlights[1].phrases).toBeUndefined();
    expect(e.cold_open!.highlights[0].topic).toBe("FIRST STUDIO");
    // a public guest and captions that don't quote: all of it stays in the recipe
    const pub = edit({ cold_open: co() });
    expect(privateColdOpen(pub, undefined, ["unrelated", "words"])).toEqual({});
    expect(pub.cold_open!.highlights[1].phrases).toHaveLength(1);
  });
});

/* ---------- a real-shaped episode: everything sesh-edit writes, with made-up words ---------- */

const SECRET = ["zanzibar", "quokka", "velvet", "marmalade"];

function episode(dir: string) {
  // named like sesh-edit names an episode: guest-ep.decisions.json, guest-ep.clean.mp4
  mkdirSync(join(dir, "guest-ep.work"), { recursive: true });
  mkdirSync(join(dir, "reel"), { recursive: true });
  const raw = join(dir, "WH-guest.mp4");
  writeFileSync(raw, bytes(5000, 1));
  writeFileSync(join(dir, "guest-ep.clean.mp4"), bytes(100, 2));
  const words = [
    { word: "Welcome", start: 10.1, end: 10.5 },
    { word: "zanzibar", start: 10.6, end: 11.0 },
    { word: "quokka", start: 31.0, end: 31.5 },
    { word: "velvet", start: 32.0, end: 32.5 },
    { word: "marmalade.", start: 61.0, end: 61.6 },
    { word: "Marlo", start: 62.0, end: 62.4 },
  ];
  writeFileSync(join(dir, "guest-ep.work", "transcript.json"), JSON.stringify({ words }));
  const decisions = {
    version: 1,
    input: raw,
    input_info: INFO,
    output: join(dir, "guest-ep.edited.mp4"),
    params: { fillers: ["um"], fade_ms: 10 },
    style: { font_px_1080: 68 },
    transcript: { path: join(dir, "guest-ep.work", "transcript.json"), words: words.length, fillers_found: 0 },
    av_offset: { applied_s: 0, applied_reason: "none", mediapipe: { offset_s: 0 }, llm_check: { response: { note: "zanzibar lips" } } },
    pretake: { take_start_s: 10.1, llm_take_start_s: 10.1, text: "Welcome zanzibar", reason: "quokka chatter before", auto_cut: true, cut_end_s: 10 },
    review: [{ start_s: 30, end_s: 33, kind: "restart", note: "says quokka velvet twice" }],
    stats: { input_duration_s: 100, planned_output_duration_s: 50, fillers_cut: 0, seconds_removed_by_kind: {} },
    replacements: [],
    cuts: [{ start: 20, end: 30, kind: "silence", context: "zanzibar [UM] quokka" }],
    skipped_gaps: [{ start: 50, end: 60, after: "velvet", before: "marmalade" }],
    keep_segments: [[10, 20], [30, 50], [60, 80]],
    inserts: [],
    intro: { file: "fuse-16x9.webm", open_s: 3.933333, dur_s: 5, level_lu: 0 },
    audio: { mix: "centred", loudnorm: { i: -14, tp: -1 } },
    caption_words: words,
    render: { intro: { offset_s: 3.92 }, code: { commit: "a".repeat(40), dirty: false }, intro_digest: "b".repeat(64) },
  };
  const dec = join(dir, "guest-ep.decisions.json");
  writeFileSync(dec, JSON.stringify(decisions));
  writeFileSync(
    join(dir, "reel", "guest-best.reel.json"),
    JSON.stringify({
      slug: "guest-best",
      title: "Guest - the best bit",
      episode: { clean: "../guest-ep.clean.mp4", decisions: "../guest-ep.decisions.json" },
      artist: "GUEST",
      episodeLabel: "WATERHOUSE SESSIONS",
      cta: "FULL INTERVIEW ON YOUTUBE",
      segments: [
        { start: 11, end: 18, note: "quokka velvet marmalade" },
        { start: 31, end: 38 },
      ],
      wordFixes: [{ t: 31, w: "Marlowe" }],
    }),
  );
  return { raw, dec };
}

const hasUv = !!Bun.which("uv");

describe("writing a recipe from a real-shaped episode", () => {
  it.skipIf(!hasUv)(
    "keeps no transcript text, quote, Dropbox link or path, and puts the private part in private/",
    () => {
      const root = join(TMP, "repo");
      const ep = episode(join(TMP, "sesh-out"));
      const link = "https://www.dropbox.com/scl/fi/a1b2/WH-guest.mp4?rlkey=" + "k3j4h5g6f7d8s9a0q1w2e3r4t" + "&dl=0";
      const r = writeRecipe({ decisions: ep.dec, root, probe: () => INFO, link, trello: "https://trello.com/c/AbC123/guest", exportEdit: (d) => seshExport(d) });
      expect(r.id).toBe("guest-ep");
      const files: string[] = [];
      const walk = (d: string) => readdirSync(d, { withFileTypes: true }).forEach((n) => (n.isDirectory() ? n.name !== "private" && walk(join(d, n.name)) : files.push(join(d, n.name))));
      walk(r.dir);
      expect(files.map((f) => f.slice(r.dir.length + 1)).sort()).toEqual(["edit.json", "recording.json", "reels/guest-best.json"]);
      const text = files.map((f) => readFileSync(f, "utf8")).join("\n");
      for (const s of [...SECRET, "Welcome", "dropbox", "rlkey", TMP, "/Users/", "chatter"]) expect(text).not.toContain(s);
      expect(sessionProblems("guest-ep", root, ["Welcome", "zanzibar", "quokka", "velvet", "marmalade.", "Marlo"])).toEqual([]);
      // the private part, gitignored
      expect(existsSync(join(r.dir, "private", "transcript.json"))).toBe(true);
      expect(JSON.parse(readFileSync(join(r.dir, "private", "private.json"), "utf8")).link).toBe(link);
      // the reel in raw time, and back to the same clean spans
      const s = readSession("guest-ep", root);
      expect(s.reels["guest-best"].spans.map((x) => x.raw)).toEqual([[31, 38], [61, 68]]);
      expect(s.reels["guest-best"].wordFixes).toEqual([{ raw: 61, w: "Marlowe" }]);
      expect(s.recording.trello).toBe("https://trello.com/c/AbC123/guest");
      const def = localReelDef(s, "guest-best", root);
      expect(def.segments).toEqual([{ start: 11, end: 18 }, { start: 31, end: 38 }]);
      expect(def.wordFixes).toEqual([{ t: 31, w: "Marlowe" }]);
    },
    30_000,
  );
});

/* ---------- suggestions on branches, and Dean's verdicts ---------- */

function sh(cwd: string, ...args: string[]) {
  const res = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}

describe("suggestions from every branch", () => {
  it("finds a teammate's suggestion on their branch, applies the accepted one and records both verdicts", () => {
    const origin = join(TMP, "origin.git");
    const dean = join(TMP, "dean");
    const mate = join(TMP, "mate");
    sh(TMP, "init", "-q", "--bare", "-b", "main", origin);
    // the shared version has the recipe
    sh(TMP, "clone", "-q", origin, dean);
    const s = session(edit(), [reel([[32, 40], [62, 70]])]);
    s.dir = join(dean, "sessions", s.id);
    mkdirSync(join(s.dir, "reels"), { recursive: true });
    writeFileSync(join(s.dir, "recording.json"), JSON.stringify(s.recording));
    writeFileSync(join(s.dir, "edit.json"), JSON.stringify(s.edit));
    writeFileSync(join(s.dir, "reels", "guest-best.json"), JSON.stringify(s.reels["guest-best"]));
    sh(dean, "add", "sessions");
    sh(dean, "commit", "-q", "-m", "recipe");
    sh(dean, "push", "-q", "origin", "main");

    // a teammate, on their own branch, with the words on their computer
    sh(TMP, "clone", "-q", origin, mate);
    sh(mate, "switch", "-q", "-c", "denzo/guest-ideas");
    const words: RawWord[] = [
      { word: "so", start: 30.2, end: 30.5 },
      { word: "parking", start: 36.1, end: 36.6 },
      { word: "was", start: 36.7, end: 37 },
      { word: "awful.", start: 37.1, end: 37.6 },
      { word: "anyway", start: 44.0, end: 44.4 },
      { word: "Marlo", start: 64.0, end: 64.4 },
    ];
    mkdirSync(join(mate, "out", "sessions", s.id), { recursive: true });
    writeFileSync(localDecisions(s.id, mate), JSON.stringify({ caption_words: words }));
    const cut = suggest({ id: s.id, root: mate, by: "Denzo", why: "it drags", cut: [20, 27.9] });
    expect(cut.sug.change).toEqual({ type: "cut", raw: [[35.98, 43.88]], snapped: true }); // into the pauses around the words
    expect(cut.sug.what).toBe("Cut 0:20.0–0:27.9 of the edit (about 7.9 s shorter)");
    const fix = suggest({ id: s.id, root: mate, by: "Denzo", why: "the name is misspelled", fix: "Marlo=Marlowe", at: 37.9 });
    expect(fix.sug.change).toEqual({ type: "word", from: "Marlo", to: "Marlowe", raw: 64 });
    const swap = suggest({ id: s.id, root: mate, by: "Denzo", why: "a better hook", reel: "guest-best", replace: 2, phrase: "parking was", until: "awful" });
    expect(swap.sug.change).toMatchObject({ type: "reel-replace", old: [62, 70], raw: [35.98, 37.72] });
    expect(() => suggest({ id: s.id, root: mate, by: "Denzo", why: 'he said "the parking was awful"', note: "x" })).toThrow("quote");
    sh(mate, "add", "sessions");
    sh(mate, "commit", "-q", "-m", "suggestions");
    sh(mate, "push", "-q", "-u", "origin", "HEAD");

    // Dean: everything from every branch, then two accepted and one rejected
    const { found } = gather(s.id, { root: dean });
    expect(found.map((f) => [f.sug.id, f.where]).sort()).toEqual(
      [
        [cut.sug.id, ["denzo/guest-ideas"]],
        [fix.sug.id, ["denzo/guest-ideas"]],
        [swap.sug.id, ["denzo/guest-ideas"]],
      ].sort(),
    );
    expect(new Set([cut.sug.id, fix.sug.id, swap.sug.id]).size).toBe(3);
    expect(cut.sug.id).toMatch(/^\d{8}-denzo-[0-9a-f]{4}$/);
    decide(s.id, [cut.sug.id, fix.sug.id], "accepted", { root: dean, by: "Dean", fetch: false });
    decide(s.id, [swap.sug.id], "rejected", { root: dean, by: "Dean", why: "keep the ending", fetch: false });
    const after = readSession(s.id, dean);
    expect(after.edit.keep_raw).toEqual([[10, 20], [30, 35.98], [43.88, 50], [60, 80]]);
    expect(after.edit.word_fixes).toEqual([{ from: "Marlo", to: "Marlowe", raw: 64 }]);
    expect(after.reels["guest-best"].spans.map((x) => x.raw)).toEqual([[32, 40], [62, 70]]);
    const verdicts = JSON.parse(readFileSync(join(s.dir, "reviewed.json"), "utf8"));
    expect(verdicts[cut.sug.id].status).toBe("accepted");
    expect(verdicts[fix.sug.id].status).toBe("accepted");
    expect(verdicts[swap.sug.id]).toMatchObject({ status: "rejected", why: "keep the ending" });

    // the edit people watch is still the last render: a teammate's next time is read against that one
    expect(after.edit.as_rendered?.keep_raw).toEqual([[10, 20], [30, 50], [60, 80]]);
    sh(dean, "switch", "-q", "-c", "dean/verdicts");
    mkdirSync(join(dean, "out", "sessions", s.id), { recursive: true });
    writeFileSync(localDecisions(s.id, dean), JSON.stringify({ caption_words: words }));
    const later = suggest({ id: s.id, root: dean, by: "Manuel", why: "too long", cut: [34, 36] }); // 34..36 of the watched edit = raw 60..62 (of the recipe as it is now: 41.9..43.9)
    expect(later.sug.change).toMatchObject({ type: "cut", raw: [[60, 62]] });
    expect(later.sug.what).toBe("Cut 0:34.0–0:36.0 of the edit (about 2.0 s shorter)");
    expect(readdirSync(join(s.dir, "suggestions")).sort()).toEqual([cut, fix, swap, later].map((x) => `${x.sug.id}.json`).sort());
    expect(sessionProblems(s.id, dean)).toEqual([]);
    expect(() => decide(s.id, [cut.sug.id], "accepted", { root: dean, fetch: false })).toThrow("accepted already");
  });
});

describe("refreshing a recipe", () => {
  it("keeps a private guest name private, and won't drop accepted changes or commit a preview", () => {
    const root = join(TMP, "repo-refresh");
    const ep = episode(join(TMP, "sesh-out-refresh"));
    const first = writeRecipe({ decisions: ep.dec, root, probe: () => INFO, guestPrivate: true, exportEdit: () => edit() });
    expect(first.session.reels["guest-best"].artist).toBeUndefined();
    // a later refresh without the flag: still private
    const again = writeRecipe({ decisions: ep.dec, root, probe: () => INFO, exportEdit: () => edit() });
    expect(again.session.reels["guest-best"].artist).toBeUndefined();
    expect(JSON.parse(readFileSync(join(again.dir, "private", "private.json"), "utf8")).artist).toBe("GUEST");

    // Dean accepted a cut; a plain re-edit on the GPU box doesn't have it
    writeFileSync(join(again.dir, "reviewed.json"), JSON.stringify({ "20261202-denzo-ab12": { status: "accepted", by: "Dean", on: "2026-12-02" } }));
    const cut = applyChange(readSession(again.id, root), { type: "cut", raw: [[40, 45]], snapped: true });
    writeFileSync(join(again.dir, "edit.json"), JSON.stringify(cut.edit));
    expect(() => writeRecipe({ decisions: ep.dec, root, probe: () => INFO, exportEdit: () => edit() })).toThrow("Dean accepted");
    writeRecipe({ decisions: ep.dec, root, probe: () => INFO, exportEdit: () => edit(), replace: true });
    expect(readSession(again.id, root).edit.keep_raw).toEqual(edit().keep_raw);

    // decisions rebuilt from a recipe (a render) that differ from the recipe: a preview
    const d = JSON.parse(readFileSync(ep.dec, "utf8"));
    writeFileSync(ep.dec, JSON.stringify({ ...d, recipe: { word_fixes: [] } }));
    expect(() => writeRecipe({ decisions: ep.dec, root, probe: () => INFO, exportEdit: () => cut.edit })).toThrow("preview");
  });
});

describe("working out a change", () => {
  const words: RawWord[] = [
    { word: "the", start: 31, end: 31.2 },
    { word: "studio", start: 31.3, end: 31.8 },
    { word: "was", start: 32, end: 32.2 },
    { word: "the", start: 62, end: 62.2 },
    { word: "studio", start: 62.3, end: 62.8 },
    { word: "Marlo", start: 63, end: 63.4 },
  ];
  const s = session(edit(), [reel([[32, 40], [62, 70]])]);

  it("asks which one when the words come up more than once", () => {
    expect(() => buildChange(s, { id: s.id, why: "x", reel: "guest-best", replace: 1, phrase: "the studio" }, words)).toThrow("come up 2 times in the edit (at 0:15.0, 0:36.0)");
    expect(buildChange(s, { id: s.id, why: "x", reel: "guest-best", replace: 1, phrase: "the studio", near: 36 }, words)).toMatchObject({ raw: [61.88, 62.9] });
  });

  it("fixes one word for one word, and only one that's in the captions", () => {
    expect(() => buildChange(s, { id: s.id, why: "x", fix: "Water house=Waterhouse" }, words)).toThrow("one word for one word");
    expect(() => buildChange(s, { id: s.id, why: "x", fix: "Waterhose=Waterhouse" }, words)).toThrow('no "Waterhose"');
    expect(buildChange(s, { id: s.id, why: "x", fix: "marlo=Marlowe" }, words)).toEqual({ type: "word", from: "marlo", to: "Marlowe" });
    expect(buildChange(s, { id: s.id, why: "x", fix: "Waterhose=Waterhouse" }, null)).toEqual({ type: "word", from: "Waterhose", to: "Waterhouse" });
  });
});
