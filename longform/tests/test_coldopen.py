"""The "coming up" cold open (#66): planning through the edit, bleeps, caption shift, round trip.

All media is synthetic (ffmpeg lavfi, a few seconds at 320x180); the transcript is made up."""
import json
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest

from sesh_edit import batch, cli, coldopen, recipe
from sesh_edit.plan import caption_words

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")

W, H, FPS, SR = 320, 180, 30.0, 48000
TEXT = ("well this is the start, and then we get to the good part of the story. "
        "so yes you know it was a really really fucking great night and nobody went home. "
        "then we talk about the next thing here.")


def words(av_off: float = 0.0) -> list[dict]:
    """One word every 0.25 s from 0.3 s, in video time (input time - av offset)."""
    return [{"word": w, "start": round(0.3 + 0.25 * i - av_off, 3), "end": round(0.5 + 0.25 * i - av_off, 3)}
            for i, w in enumerate(TEXT.split())]


@pytest.fixture(scope="module")
def src(tmp_path_factory) -> Path:
    """12 s: a moving test pattern; the 'speech' is a steady 440 Hz tone."""
    p = tmp_path_factory.mktemp("media") / "src.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc2=size={W}x{H}:rate=30:duration=12",
                    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=12", "-ac", "2",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(p)], check=True)
    return p


@pytest.fixture(scope="module")
def intro_file(tmp_path_factory) -> Path:
    """A 1 s VP9 ident with alpha: opaque white for 0.5 s (its open point), then transparent."""
    d = tmp_path_factory.mktemp("intro")
    p = d / "ident.webm"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"color=white:size={W}x{H}:rate=30:duration=1",
                    "-vf", "format=rgba,geq=r=255:g=255:b=255:a='if(lt(T,0.5),255,0)'",
                    "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0", str(p)], check=True)
    (d / "ident.json").write_text(json.dumps({"open_s": 0.5}))
    return p


def decisions(src: Path, av_off: float = 0.0) -> dict:
    return {
        "version": 1, "input": str(src),
        "input_info": {"width": W, "height": H, "fps": FPS, "duration": 12.0, "sample_rate": SR, "channels": 2},
        "params": {"fade_ms": 10.0}, "style": {},
        "av_offset": {"applied_s": av_off, "applied_reason": "test"},
        "pretake": {"take_start_s": 0.0, "text": "", "auto_cut": True, "cut_end_s": 0.0}, "review": [],
        "stats": {"input_duration_s": 12.0, "planned_output_duration_s": 11.0},
        # a 1 s cut at 5-6 s of video time, so input time, video time and clean time all differ
        "keep_segments": [[0.0, 5.0], [6.0, 11.5]], "inserts": [], "intro": None,
        "audio": {"mix": "original", "loudnorm": None}, "caption_words": words(av_off),
    }


def run(dec: dict, d: Path, name: str, *extra: str) -> tuple[dict, Path]:
    d.mkdir(parents=True, exist_ok=True)
    p = d / f"{name}.decisions.json"
    p.write_text(json.dumps(dec))
    out = d / f"{name}.edited.mp4"
    assert cli.main([str(p), "--from-decisions", str(p), "-o", str(out), *extra]) == 0
    return json.loads(p.read_text()), out


def audio(path: Path) -> np.ndarray:
    b = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"],
                       capture_output=True, check=True).stdout
    return np.frombuffer(b, np.float32)


def frame(path: Path, n: int) -> np.ndarray:
    b = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-vf", f"select=eq(n\\,{n})", "-frames:v", "1",
                        "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True, check=True).stdout
    return np.frombuffer(b, np.uint8).reshape(H, W, 3).astype(np.int16)


def srt_starts(path: Path) -> list[float]:
    out = []
    for ln in path.read_text().splitlines():
        if " --> " in ln:
            h, m, s = ln.split(" --> ")[0].replace(",", ".").split(":")
            out.append(int(h) * 3600 + int(m) * 60 + float(s))
    return out


def band(a: np.ndarray, t0: float, t1: float, hz: float) -> float:
    """Share of the window's spectral energy within 30 Hz of hz."""
    x = a[int(t0 * SR):int(t1 * SR)]
    f = np.abs(np.fft.rfft(x * np.hanning(len(x)))) ** 2
    fr = np.fft.rfftfreq(len(x), 1 / SR)
    return float(f[np.abs(fr - hz) < 30].sum() / f.sum())


# ------------------------------------------------------------------ words

def test_censor_keeps_first_letter_and_ending():
    assert coldopen.censor("fucking,") == "f***ing,"
    assert coldopen.censor("Shit.") == "S***."
    assert coldopen.censor("motherfucker") == "m*********er"
    assert coldopen.censor("bullshit") == "b*******"
    assert coldopen.censor("bitches") == "b****es"
    assert coldopen.censor('"Fuck!"') == '"F***!"'
    for w in ("cocktail", "scrap", "pitch", "Dickens", "hello"):
        assert coldopen.censor(w) == w and not coldopen.is_swear(w)


def test_phrases_break_at_punctuation_and_censor():
    ws = [{"word": w, "start": 0.3 * i, "end": 0.3 * i + 0.25}
          for i, w in enumerate("so we went out, it was a fucking mess. and then home".split())]
    ph = coldopen.group_phrases(ws, 5.0)
    assert [p["text"] for p in ph] == ["so we went out,", "it was a f***ing mess.", "and then home"]
    assert ph[0]["t"] == 0.0 and ph[1]["t"] == pytest.approx(1.2) and ph[2]["t"] == pytest.approx(2.7)


def test_topic_caps_keep_decades():
    assert coldopen.topic_text(" first studio in the 90s ") == "FIRST STUDIO IN THE 90s"


def test_fmt_clock():
    assert coldopen.fmt_clock(690.9) == "11:30"
    assert coldopen.fmt_clock(3723) == "1:02:03"


# ------------------------------------------------------------------ planning

def test_plan_maps_input_time_through_keeps_and_av_offset(src):
    """Input 7.2-9.7 with a 0.2 s A/V offset is video 7.0-9.5, clean 6.0-8.5 (after the 5-6 s cut)."""
    co = coldopen.plan(decisions(src, av_off=0.2), [{"start": 7.2, "end": 9.7, "topic": "x", "chapter": 5.5}], FPS)
    h = co["highlights"][0]
    assert h["clean_start_frame"] == 180 and h["frames"] == 75
    # the chapter's input 5.5 is video 5.3, inside the cut: the chapter is where the edit picks up (clean 5.0)
    assert h["chapter_clean_s"] == pytest.approx(5.0)
    assert co["rewind"]["frames"] == 0 and co["frames"] == 75  # one highlight: no rewind


def test_plan_rejects_a_start_inside_a_cut(src):
    with pytest.raises(SystemExit, match="inside a cut"):
        coldopen.plan(decisions(src), [{"start": 5.5, "end": 8.0, "topic": "x"}], FPS)


def test_plan_at_most_two(src):
    hs = [{"start": 1 + 2 * k, "end": 2.6 + 2 * k, "topic": "x"} for k in range(3)]
    with pytest.raises(SystemExit, match="at most 2"):
        coldopen.plan(decisions(src), hs, FPS)


def test_cli_highlight_chapter_attaches_to_previous():
    ap = cli.argparse.ArgumentParser()
    ap.add_argument("--highlight", nargs=2, action=cli._HighlightAction, default=[])
    ap.add_argument("--highlight-chapter", action=cli._ChapterAction)
    ns = ap.parse_args(["--highlight", "1:00-1:08.5", "A", "--highlight", "2:00-2:09", "B",
                        "--highlight-chapter", "1:50"])
    assert ns.highlight == [{"start": 60.0, "end": 68.5, "topic": "A"},
                            {"start": 120.0, "end": 129.0, "topic": "B", "chapter": 110.0}]
    with pytest.raises(SystemExit):
        ap.parse_args(["--highlight-chapter", "1:50"])


def test_batch_highlights_become_flags(tmp_path):
    def load(m):
        p = tmp_path / "m.json"
        p.write_text(json.dumps(m))
        return batch.load_manifest(p)
    man = {"jobs": [{"name": "a", "url": "https://www.dropbox.com/scl/fi/x/a.mp4?rlkey=k&dl=0",
                     "highlights": [{"range": "12:04.2-12:12.6", "topic": "One"},
                                    {"range": "31:40.0-31:48.5", "topic": "Two", "chapter": "31:02"}]}]}
    j = load(man)["jobs"][0]
    assert j["args"] == ["--highlight", "12:04.2-12:12.6", "One",
                         "--highlight", "31:40.0-31:48.5", "Two", "--highlight-chapter", "31:02"]
    man["jobs"][0]["highlights"] = [{"range": "12:04", "topic": "One"}]
    with pytest.raises(ValueError, match="range"):
        load(man)


# ------------------------------------------------------------------ rendering

# highlight 1 spans the 5-6 s cut (clean 3.5-6.4) and holds the swear word (input 6.55-6.75)
HL = ["--highlight", "3.5-7.4", "the good part", "--highlight", "8.0-10.5", "next thing", "--highlight-chapter", "7.0"]


@pytest.fixture(scope="module")
def two(src, tmp_path_factory):
    """The same decisions rendered without and with a two-highlight cold open (no intro)."""
    d = tmp_path_factory.mktemp("two")
    plain_dec, plain = run(decisions(src), d, "plain", "--no-intro")
    co_dec, co = run(decisions(src), d, "co", "--no-intro", *HL)
    return {"d": d, "plain_dec": plain_dec, "plain": plain, "co_dec": co_dec, "co": co}


def test_no_highlights_leaves_the_plan_alone(two, src):
    assert "cold_open" not in two["plain_dec"]
    assert "cold_open" not in two["plain_dec"]["render"]
    assert {k: v for k, v in two["co_dec"].items() if k not in ("cold_open", "render", "output")} == \
        {k: v for k, v in two["plain_dec"].items() if k not in ("render", "output")}


def test_two_highlights_length_and_order(two):
    co = two["co_dec"]["cold_open"]
    h1, h2 = co["highlights"]
    assert (h1["frames"], h2["frames"]) == (87, 75)
    assert co["rewind"] == {"source_frames": 41, "frames": 14}
    assert co["frames"] == 87 + 14 + 75
    assert h1["zoom"] == [1.0, 1.05] and h2["zoom"] == [1.05, 1.0]
    plain_n = int(round(float(subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(two["plain"])],
        capture_output=True, text=True).stdout) * FPS))
    co_n = int(round(float(subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(two["co"])],
        capture_output=True, text=True).stdout) * FPS))
    assert co_n - plain_n == co["frames"]
    # the clean cut never gets the cold open
    assert two["co"].with_name("co.clean.mp4").exists()
    # chapter on highlight 2's tag: cold open + the chapter's edit time (input 7.0 = clean 6.0, no intro)
    assert two["co_dec"]["render"]["cold_open"]["highlights"][1]["chapter"] == coldopen.fmt_clock(co["frames"] / FPS + 6.0)


def test_bleep_replaces_the_swear_word(two):
    """The swear word (input 6.55-6.75 s; highlight 1 starts at input 3.5, 1 s cut between) is a
    1 kHz sine, not the speech."""
    h1 = two["co_dec"]["cold_open"]["highlights"][0]
    assert h1["bleeped_words"] == 1 and len(h1["bleeps"]) == 1
    b0, b1 = h1["bleeps"][0]
    sw = next(w for w in words() if coldopen.is_swear(w["word"]))
    # the cut at 5-6 s of video sits between the highlight start and the word
    assert b0 == pytest.approx(sw["start"] - 1.0 - 3.5 - coldopen.BLEEP_PAD_S, abs=0.04)
    assert b1 == pytest.approx(sw["end"] - 1.0 - 3.5 + coldopen.BLEEP_PAD_S, abs=0.04)
    a = audio(two["co"])
    inside = (b0 + 0.05, b1 - 0.05)
    assert band(a, *inside, 1000) > 0.9 and band(a, *inside, 440) < 0.01
    assert band(a, 0.5, b0 - 0.1, 440) > 0.9  # the speech either side is untouched
    rms = lambda t0, t1: 20 * np.log10(np.sqrt((a[int(t0 * SR):int(t1 * SR)] ** 2).mean()))
    assert rms(*inside) == pytest.approx(rms(0.5, b0 - 0.1) - coldopen.BLEEP_UNDER_DB, abs=1.0)
    assert any("f***ing" in p["text"] for p in h1["phrases"])
    assert not any("fucking" in p["text"] for p in h1["phrases"])


def test_srt_and_burned_captions_shift_by_the_cold_open(two):
    n_co = two["co_dec"]["cold_open"]["frames"]
    plain, co = srt_starts(two["plain"].with_suffix(".srt")), srt_starts(two["co"].with_suffix(".srt"))
    assert len(plain) == len(co) > 3
    for a, b in zip(plain, co):
        assert b - a == pytest.approx(n_co / FPS, abs=0.0015)
    # body frame n of the plain edit is output frame n + n_co, burned caption included
    n = int(round((plain[2] + 0.3) * FPS))
    assert np.abs(frame(two["plain"], n) - frame(two["co"], n + n_co)).mean() < 4
    assert np.abs(frame(two["plain"], n) - frame(two["co"], n + n_co - 8)).mean() > 4


def test_from_decisions_reproduces_the_cold_open(two):
    again_dec, again = run(two["co_dec"], two["d"], "again", "--no-intro")  # no --highlight: the recorded one
    assert again_dec["cold_open"] == two["co_dec"]["cold_open"]
    n_co = again_dec["cold_open"]["frames"]
    for n in (10, 70, 85, n_co - 20):
        assert np.abs(frame(again, n) - frame(two["co"], n)).mean() < 1.0
    assert np.abs(audio(again)[: int(n_co / FPS * SR)] - audio(two["co"])[: int(n_co / FPS * SR)]).max() < 0.01


def test_one_highlight_with_intro(src, intro_file, tmp_path):
    """One highlight: no rewind; the intro and the cold open both shift the captions; the tag's
    chapter counts the intro offset too."""
    plain_dec, plain = run(decisions(src), tmp_path, "plain", "--intro", str(intro_file))
    co_dec, co = run(decisions(src), tmp_path, "one", "--intro", str(intro_file), "--highlight", "2.0-4.6", "topic")
    c = co_dec["cold_open"]
    assert c["rewind"]["frames"] == 0 and c["frames"] == c["highlights"][0]["frames"] == 78
    for a, b in zip(srt_starts(plain.with_suffix(".srt")), srt_starts(co.with_suffix(".srt"))):
        assert b - a == pytest.approx(78 / FPS, abs=0.0015)
    assert co_dec["render"]["cold_open"]["highlights"][0]["chapter"] == coldopen.fmt_clock(78 / FPS + 0.5 + 2.0)
    assert "Intro" in coldopen.chapter_note(c, co_dec["intro"], FPS)


# ------------------------------------------------------------------ recipes (sessions/<id>/edit.json)

def recipe_case(src: Path):
    """Decisions whose captions come from a transcript, the way a recipe rebuilds them, with a cold open."""
    off = 0.2
    dec = decisions(src, av_off=off)
    dec["params"]["fillers"] = ["um", "uh"]
    transcript = words(0.0)  # audio time = input time
    dec["caption_words"] = caption_words(words(off), 0.0 - off, ["um", "uh"])
    hs = [{"start": 3.7, "end": 7.6, "topic": "the good part"},
          {"start": 8.2, "end": 10.7, "topic": "next thing", "chapter": 7.2}]
    dec["cold_open"] = coldopen.plan(dec, hs, FPS)
    rec = {"name": "src.mp4", "width": W, "height": H, "fps": FPS, "duration": 12.0}
    return dec, transcript, rec


def test_recipe_round_trip_gives_the_same_cold_open(src):
    dec, transcript, rec = recipe_case(src)
    r = json.loads(json.dumps(recipe.to_recipe(dec, transcript)))
    text = json.dumps(r)
    for w in ("fucking", "nobody", "story"):  # no interview words in the public recipe
        assert w not in text
    co = r["cold_open"]["highlights"]
    assert co[0] == {"raw": [3.5, 7.4], "topic": "THE GOOD PART", "bleeps": ["f***ing"]}
    assert co[1] == {"raw": [8.0, 10.5], "topic": "NEXT THING", "chapter_raw": 7.0, "bleeps": []}
    # edit time = clean time + cold open + intro offset (none here): suggestions' times stay right
    assert r["edit_offset_s"] == pytest.approx(dec["cold_open"]["frames"] / FPS)
    back = recipe.from_recipe(r, rec, transcript)
    assert back["cold_open"] == dec["cold_open"]
    assert back["recipe"]["notes"] == []


def test_recipe_keeps_hand_edited_captions(src):
    dec, transcript, rec = recipe_case(src)
    dec["cold_open"]["highlights"][1]["phrases"][0]["text"] = "corrected by hand"
    r = json.loads(json.dumps(recipe.to_recipe(dec, transcript)))
    assert "phrases" not in r["cold_open"]["highlights"][0]
    assert r["cold_open"]["highlights"][1]["phrases"] == dec["cold_open"]["highlights"][1]["phrases"]
    assert recipe.from_recipe(r, rec, transcript)["cold_open"] == dec["cold_open"]


def test_recipe_notices_another_transcript_bleeping_differently(src):
    dec, transcript, rec = recipe_case(src)
    r = recipe.to_recipe(dec, transcript)
    other = [dict(w, word="great") if coldopen.is_swear(w["word"]) else w for w in transcript]
    back = recipe.from_recipe(r, rec, other)
    assert "bleeps" in back["recipe"]["notes"][0]


def test_recipe_without_cold_open_is_unchanged(src):
    dec, transcript, _ = recipe_case(src)
    del dec["cold_open"]
    assert "cold_open" not in recipe.to_recipe(dec, transcript)
