"""An interview's edit recipe (#64): sesh-edit's decisions without anything private.

The repo is public, so the committed recipe (sessions/<id>/edit.json) keeps only what the
render needs that isn't the interview's words: the keep segments, the A/V offset, the take
start, inserts and title cards, the intro, the mix, word fixes and the caption style. The
words for the captions come from the raw recording on each computer: its transcript
(cached in sessions/<id>/private/transcript.json, gitignored) is turned back into the
caption words exactly as build_plan did (plan.caption_words), so the same transcript gives
the same captions.

    sesh-recipe export   <name>.decisions.json -o sessions/<id>/edit.json
    sesh-recipe decisions <edit.json> --info <recording.json> --transcript <transcript.json>
                          [--raw <recording> --work-dir <dir>] -o <name>.decisions.json

`export` writes a recipe from a finished edit. `decisions` builds a full decisions file
from a recipe (transcribing the raw first when there's no transcript yet), which
`sesh-edit <raw> --from-decisions <it>` renders. `bun run recipe ...` (scripts/recipe/)
drives both; people never run these by hand.

Times (also in the recipe's `_times`):
  raw   = seconds into the raw recording's picture (what keep_raw and every *_raw use);
  audio = seconds into the raw recording's sound = raw + av_offset_s (the transcript's time);
  clean = seconds into the clean cut: keep_raw played in list order, inserts between;
  edit  = seconds into the finished edit = clean + edit_offset_s (the cold open, if any, and the
          intro run first).

The "coming up" cold open (#66) is kept as its highlights in raw time with their topics, the
chapter points given by hand, and the censored form of the words it bleeps (to notice a
transcript that bleeps differently). Its captions come from the transcript like the edit's;
caption text someone corrected by hand is kept too (scripts/recipe/write.ts moves it to the
private folder when it would quote the interview).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

from .plan import caption_words

FORMAT = 1
TIMES = ("raw = seconds into the raw recording's picture (keep_raw, every *_raw); "
         "audio = raw + av_offset_s (the transcript's time); "
         "clean = seconds into the clean cut: keep_raw in list order with the inserts between; "
         "edit = clean + edit_offset_s (the finished edit: cold open, if any, and intro first)")
ABOUT = ("The edit of one Waterhouse Sessions interview, without its words (the repo is public). "
         "Rendered with: bun run recipe render <id>. Change it through suggestions, never by hand.")


def transcript_digest(words: list[dict]) -> str:
    """sha256 of the transcript's words and times: tells two transcripts apart without holding either."""
    rows = [[w["word"], round(float(w["start"]), 3), round(float(w["end"]), 3)] for w in words]
    return hashlib.sha256(json.dumps(rows, separators=(",", ":")).encode()).hexdigest()


def edit_offset_s(dec: dict) -> float:
    """edit time - clean time: the cold open (if any) plus how long the intro runs alone
    (scripts/reel/sesh.ts introOffsetS)."""
    co = dec.get("cold_open")
    co_s = co["frames"] / co["fps"] if co else 0.0
    r = (dec.get("render") or {}).get("intro") or {}
    if r.get("offset_s") is not None:
        return float(r["offset_s"]) + co_s
    if "intro" in dec and dec["intro"] is None:
        return co_s
    fps = dec["input_info"]["fps"]
    open_s = (dec.get("intro") or {}).get("open_s", 118 / 30)
    return round(open_s * fps) / fps + co_s


def cold_open_to_recipe(dec: dict) -> dict | None:
    """The decisions' cold open in raw time, without its words: phrases only where they were
    edited by hand (they differ from what the transcript gives)."""
    co = dec.get("cold_open")
    if not co:
        return None
    from . import coldopen

    off = float(dec["av_offset"]["applied_s"])
    asked = [{"start": h["input_start_s"], "end": h["input_end_s"], "topic": h["topic"],
              **({"chapter": h["chapter_input_s"]} if h["chapter_input_s"] != h["input_start_s"] else {})}
             for h in co["highlights"]]
    fresh = coldopen.plan(dec, asked, co["fps"])["highlights"]
    out = []
    for h, a, f in zip(co["highlights"], asked, fresh):
        e = {"raw": [round(a["start"] - off, 3), round(a["end"] - off, 3)], "topic": h["topic"]}
        if "chapter" in a:
            e["chapter_raw"] = round(a["chapter"] - off, 3)
        e["bleeps"] = bleeped(h)
        if h["phrases"] != f["phrases"]:
            e["phrases"] = h["phrases"]
        out.append(e)
    return {"highlights": out}


def bleeped(h: dict) -> list[str]:
    """The censored words a highlight bleeps, from its captions (f***ing, ...)."""
    return [w for p in h["phrases"] for w in p["text"].split() if "*" in w]


def cold_open_from_recipe(dec: dict, rco: dict, fps: float) -> list[str]:
    """Plans the recipe's cold open onto rebuilt decisions (in place). Returns notes."""
    from . import coldopen

    off = float(dec["av_offset"]["applied_s"])
    hs = rco["highlights"]
    if any("topic" not in h for h in hs):
        raise SystemExit("the cold open's topic is kept private for this interview and isn't on this computer")
    asked = [{"start": h["raw"][0] + off, "end": h["raw"][1] + off, "topic": h["topic"],
              **({"chapter": h["chapter_raw"] + off} if h.get("chapter_raw") is not None else {})} for h in hs]
    co = coldopen.plan(dec, asked, fps)
    notes = []
    for k, (h, p) in enumerate(zip(hs, co["highlights"]), 1):
        if h.get("phrases"):
            p["phrases"] = h["phrases"]
        if h.get("bleeps") is not None and bleeped(p) != h["bleeps"] and not h.get("phrases"):
            notes.append(f"cold open highlight {k}: this transcript bleeps {bleeped(p) or 'nothing'}, the recipe "
                         f"{h['bleeps'] or 'nothing'} (another computer transcribed it): check it before publishing")
    dec["cold_open"] = co
    return notes


_EDGE = re.compile(r"^(\W*)(.*?)(\W*)$", re.S)


def _bare(word: str) -> str:
    return _EDGE.match(word).group(2)


def to_recipe(dec: dict, transcript_words: list[dict] | None = None) -> dict:
    """The committed recipe for a decisions file. Only numbers, settings and file names: no transcript,
    no review notes, no pre-take text, no paths on this computer."""
    off = float(dec["av_offset"]["applied_s"])
    keeps = [[float(s), float(e)] for s, e in dec["keep_segments"]]
    inserts = []
    for ins in dec.get("inserts", []):
        b = int(ins["before"])
        entry = {"kind": ins["kind"], "before_raw": keeps[b][0] if b < len(keeps) else None,
                 "dur_s": ins["dur_s"], "fade_s": ins.get("fade_s", 0.5)}
        if ins["kind"] == "clip":
            p = Path(ins["path"])
            entry |= {"file": p.name, "start": ins["start"], "gain_db": ins.get("gain_db", -6.0),
                      "video_fade_out_s": ins.get("video_fade_out_s", 0.0)}
            if p.exists():
                entry["bytes"] = p.stat().st_size
        else:
            entry["text"] = ins["text"]
        inserts.append(entry)
    intro = dec.get("intro")
    if intro:
        intro = dict(intro)
        if Path(intro["file"]).expanduser().is_absolute():  # a custom intro: by name, found on each computer
            intro["file"] = Path(intro["file"]).name
            intro["custom"] = True
    if "recipe" in dec:  # rebuilt from a recipe: keep its fixes as they were (one for every "Marlo", say)
        fixes = dec["recipe"]["word_fixes"]
    else:  # sesh-edit --replace: one fix per word it changed
        fixes = [{"raw": round(float(r["start"]) - off, 3), "from": _bare(r["from"]), "to": _bare(r["to"])}
                 for r in dec.get("replacements") or []]
    render = dec.get("render") or {}
    out = {
        "_about": ABOUT,
        "_times": TIMES,
        "format": FORMAT,
        "edit_offset_s": round(edit_offset_s(dec), 6),
        "av_offset_s": off,
        "take_start_audio_s": float(dec["pretake"]["take_start_s"]),
        "keep_raw": keeps,
        "inserts": inserts,
        "intro": intro,
        "audio": dec.get("audio", {"mix": "centred", "loudnorm": {"i": -14.0, "tp": -1.0}}),
        "params": dec["params"],
        "style": dec.get("style"),
        "word_fixes": fixes,
        "transcript": ({"words": len(transcript_words), "sha256": transcript_digest(transcript_words)}
                       if transcript_words is not None else None),
        "rendered": ({"code": render.get("code"), "intro_digest": render.get("intro_digest")}
                     if render.get("code") or render.get("intro_digest") else None),
    }
    co = cold_open_to_recipe(dec)
    if co:  # no key without a cold open: recipes from before #66 stay as they are
        out["cold_open"] = co
    return out


def fix_words(words: list[dict], fixes: list[dict], off: float) -> tuple[list[dict], list[dict]]:
    """Apply the recipe's word fixes to transcript words (audio time). A fix with `raw` changes the
    one word starting there (within 20 ms of picture time); one without changes every occurrence.
    Whole word, case-insensitive, punctuation kept (like sesh-edit --replace)."""
    words = [dict(w) for w in words]
    done = []
    for f in fixes:
        rx = re.compile(r"^(\W*)" + re.escape(f["from"]) + r"(\W*)$", re.I)
        for w in words:
            if "raw" in f and abs(float(w["start"]) - off - float(f["raw"])) > 0.02:
                continue
            m = rx.match(w["word"])
            if m:
                done.append({"start": w["start"], "from": w["word"], "to": m.group(1) + f["to"] + m.group(2)})
                w["word"] = done[-1]["to"]
    return words, done


def insert_index(keeps: list[list[float]], before_raw: float | None) -> int:
    """Where an insert goes: before the keep segment that starts at its anchor; if a cut took that
    start away, before the segment that now starts first after it in the recording (whatever its
    place in the play order: a part moved to the front comes from later in the recording)."""
    if before_raw is None:
        return len(keeps)
    for i, (s, _) in enumerate(keeps):
        if abs(s - before_raw) < 1e-6:
            return i
    later = [(s, i) for i, (s, _) in enumerate(keeps) if s > before_raw]
    return min(later)[1] if later else len(keeps)


def from_recipe(recipe: dict, recording: dict, words_audio: list[dict], transcript_path: str | None = None,
                raw: str | None = None, words_only: bool = False) -> dict:
    """A full decisions file (what sesh-edit --from-decisions renders) from a recipe, the raw
    recording's identity (recording.json) and its transcript (audio time). `words_only`: for the
    caption words alone (finding a bit by its words), so inserted clips and a custom intro needn't
    be on this computer; such a file can't be rendered."""
    if recipe.get("format") != FORMAT:
        raise SystemExit(f"recipe format {recipe.get('format')}: this sesh-edit reads format {FORMAT} (get the latest work)")
    off = float(recipe["av_offset_s"])
    words, done = fix_words(words_audio, recipe.get("word_fixes", []), off)
    words_v = [dict(w, start=w["start"] - off, end=w["end"] - off) for w in words]
    cap = caption_words(words_v, float(recipe["take_start_audio_s"]) - off, recipe["params"]["fillers"])
    keeps = [list(k) for k in recipe["keep_raw"]]
    inserts = []
    for ins in recipe.get("inserts", []):
        d = {k: v for k, v in ins.items() if k not in ("before_raw", "file", "bytes")}
        d["before"] = insert_index(keeps, ins.get("before_raw"))
        if ins["kind"] == "clip":
            if not ins.get("path") and not words_only:
                raise SystemExit(f"the edit inserts {ins['file']}, which isn't on this computer")
            d["path"] = ins.get("path")
        inserts.append(d)
    intro = recipe.get("intro")
    if intro and intro.get("custom") and not (words_only and not intro.get("path")):
        if not intro.get("path"):
            raise SystemExit(f"the edit uses a custom intro, {intro['file']}, which isn't on this computer")
        intro = {k: v for k, v in intro.items() if k not in ("custom", "path")} | {"file": intro["path"]}
    info = {k: recording[k] for k in ("width", "height", "fps", "duration")}
    digest = transcript_digest(words_audio)
    want = (recipe.get("transcript") or {}).get("sha256")
    out_dur = sum(e - s for s, e in keeps) + sum(float(i["dur_s"]) for i in inserts)
    dec = {
        "version": 1,
        "input": raw or recording["name"],
        "input_info": info,
        "params": recipe["params"],
        **({"style": recipe["style"]} if recipe.get("style") else {}),
        "transcript": {"path": transcript_path, "words": len(words_audio), "sha256": digest,
                       "same_as_recipe": None if want is None else want == digest},
        "av_offset": {"applied_s": off, "applied_reason": "from the recipe"},
        "pretake": {"take_start_s": recipe["take_start_audio_s"], "text": "", "auto_cut": True,
                    "cut_end_s": keeps[0][0] if keeps else 0.0},
        "review": [],
        "stats": {"input_duration_s": round(float(recording["duration"]), 3), "planned_output_duration_s": round(out_dur, 3)},
        "replacements": done,
        "keep_segments": keeps,
        "inserts": inserts,
        "intro": intro,
        "audio": recipe["audio"],
        "caption_words": cap,
        "recipe": {"word_fixes": recipe.get("word_fixes", [])},
    }
    if recipe.get("cold_open") and not words_only:  # words_only: the words alone, no render
        dec["recipe"]["notes"] = cold_open_from_recipe(dec, recipe["cold_open"], float(recording["fps"]))
    return dec


# ------------------------------------------------------------------ command line

def _transcribe(raw: str, work: Path) -> list[dict]:
    from . import media
    from .transcribe import transcribe

    work.mkdir(parents=True, exist_ok=True)
    wav = work / "audio16k.wav"
    if not wav.exists():
        media.extract_wav(raw, wav, 16000, 1)
    audio, _ = media.read_wav(wav)
    return transcribe(audio, log=lambda m: print(m, flush=True))


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="sesh-recipe", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    ex = sub.add_parser("export", help="a recipe from a finished edit's decisions")
    ex.add_argument("decisions")
    ex.add_argument("-o", "--output", required=True)
    de = sub.add_parser("decisions", help="full decisions from a recipe and this computer's transcript")
    de.add_argument("recipe")
    de.add_argument("--info", required=True, help="the interview's recording.json")
    de.add_argument("--transcript", required=True, help="the cached transcript (made from --raw if it isn't there)")
    de.add_argument("--raw", help="the raw recording on this computer")
    de.add_argument("--work-dir", help="where the transcription's audio goes (default: next to -o)")
    de.add_argument("--words-only", action="store_true", help="only for the words: inserted clips needn't be here")
    de.add_argument("-o", "--output", required=True)
    args = ap.parse_args(argv)

    if args.cmd == "export":
        dec = json.loads(Path(args.decisions).read_text())
        tpath = Path((dec.get("transcript") or {}).get("path") or "")
        words = json.loads(tpath.read_text())["words"] if tpath.is_file() else None
        Path(args.output).parent.mkdir(parents=True, exist_ok=True)
        Path(args.output).write_text(json.dumps(to_recipe(dec, words), indent=1) + "\n")
        print(f"recipe: {args.output}" + ("" if words is not None else " (no transcript found: its fingerprint isn't recorded)"))
        return 0

    recipe = json.loads(Path(args.recipe).read_text())
    recording = json.loads(Path(args.info).read_text())
    tpath = Path(args.transcript)
    if tpath.is_file():
        words = json.loads(tpath.read_text())["words"]
    else:
        if not args.raw:
            raise SystemExit("there's no transcript of this interview on this computer yet: it's made from the raw "
                             "recording, so give --raw <the raw recording>")
        from .transcribe import ALIGN_MODEL, ASR_MODEL
        print("transcribing the raw recording (once; cached afterwards)", flush=True)
        words = _transcribe(args.raw, Path(args.work_dir) if args.work_dir else Path(args.output).with_suffix(".work"))
        tpath.parent.mkdir(parents=True, exist_ok=True)
        tpath.write_text(json.dumps({"asr_model": ASR_MODEL, "align_model": ALIGN_MODEL, "words": words}))
    dec = from_recipe(recipe, recording, words, str(tpath.resolve()), str(Path(args.raw).resolve()) if args.raw else None,
                      words_only=args.words_only)
    Path(args.output).parent.mkdir(parents=True, exist_ok=True)
    Path(args.output).write_text(json.dumps(dec, indent=1))
    for n in dec["recipe"].get("notes", []):
        print(f"note: {n}")
    same = dec["transcript"]["same_as_recipe"]
    print(f"decisions: {args.output} ({len(dec['caption_words'])} caption words)")
    if same is False:
        print("note: this transcript isn't the one the edit was made with (another computer transcribed it): "
              "the cut is the same, a caption word or its timing may differ slightly")
    return 0


if __name__ == "__main__":
    sys.exit(main())
