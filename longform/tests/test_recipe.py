"""The interview recipe (#64): a decisions file without its words, and back again."""
import json

from sesh_edit import recipe
from sesh_edit.plan import caption_words

OFF = 0.08  # audio lags the picture

# made up, and distinctive enough to spot if any of it leaked into a recipe
WORDS = [
    {"word": "testing", "start": 0.5, "end": 0.9},
    {"word": "testing.", "start": 1.0, "end": 1.4},
    {"word": "Welcome", "start": 5.0, "end": 5.4},
    {"word": "zanzibar", "start": 5.5, "end": 6.0},
    {"word": "[UM]", "start": 6.2, "end": 6.5},
    {"word": "Marlo,", "start": 6.8, "end": 7.2},
    {"word": "quokka", "start": 7.4, "end": 7.9},
    {"word": "marlo", "start": 9.0, "end": 9.3},
    {"word": "velvet.", "start": 9.4, "end": 9.9},
]
SECRET = ["zanzibar", "quokka", "velvet", "testing"]


def decisions(tmp_path):
    t = tmp_path / "ep.work" / "transcript.json"
    t.parent.mkdir()
    t.write_text(json.dumps({"words": WORDS}))
    words_v = [dict(w, start=w["start"] - OFF, end=w["end"] - OFF) for w in WORDS]
    fillers = ["um", "uh"]
    return {
        "version": 1,
        "input": "/Users/someone/Movies/waterhouse/in/WH-guest.mp4",
        "input_info": {"width": 640, "height": 360, "fps": 25.0, "duration": 12.0},
        "output": "/Users/someone/out/ep.edited.mp4",
        "params": {"fillers": fillers, "fade_ms": 10.0},
        "style": {"font_px_1080": 68.0},
        "transcript": {"path": str(t), "words": len(WORDS), "fillers_found": 1},
        "av_offset": {"applied_s": OFF, "applied_reason": "MediaPipe", "mediapipe": {"offset_s": OFF}},
        "pretake": {"take_start_s": 5.0, "llm_take_start_s": 5.0, "text": "Welcome zanzibar", "reason": "testing testing is chatter",
                    "auto_cut": True, "cut_end_s": 4.7},
        "review": [{"start_s": 8.0, "end_s": 9.0, "kind": "restart", "note": "he says quokka twice"}],
        "stats": {"input_duration_s": 12.0, "planned_output_duration_s": 6.0, "fillers_cut": 1, "seconds_removed_by_kind": {}},
        "replacements": [{"start": 9.0, "from": "marlo", "to": "Marlowe"}],
        "cuts": [{"start": 0, "end": 4.7, "kind": "pretake"},
                 {"start": 6.1, "end": 6.6, "kind": "filler", "words": ["[UM]"], "context": "zanzibar [UM] Marlo,"}],
        "skipped_gaps": [{"start": 7.9, "end": 8.9, "after": "quokka", "before": "marlo"}],
        "keep_segments": [[4.7, 6.1], [6.6, 11.0]],
        "inserts": [{"kind": "card", "text": "PART TWO", "dur_s": 3.5, "fade_s": 0.5, "before": 1, "at_input_s": 6.6},
                    {"kind": "clip", "path": "/Users/someone/clips/set.mp4", "start": 10.0, "dur_s": 4.0, "fade_s": 0.4,
                     "gain_db": -6.0, "video_fade_out_s": 0.0, "before": 2}],
        "intro": {"file": "fuse-16x9.webm", "open_s": 3.933333, "dur_s": 5.0, "level_lu": 0.0},
        "audio": {"mix": "centred", "loudnorm": {"i": -14.0, "tp": -1.0}},
        "caption_words": caption_words(words_v, 5.0 - OFF, fillers),
        "render": {"intro": {"offset_s": 3.92}, "code": {"commit": "a" * 40, "dirty": False}, "intro_digest": "b" * 64},
    }, t


def test_the_recipe_holds_no_words_quotes_or_paths(tmp_path):
    dec, _ = decisions(tmp_path)
    text = json.dumps(recipe.to_recipe(dec, WORDS))
    for s in SECRET + ["/Users/", "someone", "chatter", "Welcome"]:
        assert s not in text, s
    r = json.loads(text)
    assert r["keep_raw"] == dec["keep_segments"] and r["av_offset_s"] == OFF and r["take_start_audio_s"] == 5.0
    assert r["edit_offset_s"] == 3.92
    assert r["inserts"][0] == {"kind": "card", "before_raw": 6.6, "dur_s": 3.5, "fade_s": 0.5, "text": "PART TWO"}
    assert r["inserts"][1]["file"] == "set.mp4" and r["inserts"][1]["before_raw"] is None and "path" not in r["inserts"][1]
    assert r["word_fixes"] == [{"raw": round(9.0 - OFF, 3), "from": "marlo", "to": "Marlowe"}]
    assert r["transcript"] == {"words": len(WORDS), "sha256": recipe.transcript_digest(WORDS)}
    assert r["rendered"] == {"code": {"commit": "a" * 40, "dirty": False}, "intro_digest": "b" * 64}


def test_same_transcript_same_captions(tmp_path):
    """Rebuilt from the recipe and the same transcript, the captions are exactly the edit's."""
    dec, t = decisions(tmp_path)
    # the original edit applied its --replace before planning: do the same here
    words, _ = recipe.fix_words(WORDS, [{"raw": round(9.0 - OFF, 3), "from": "marlo", "to": "Marlowe"}], OFF)
    dec["caption_words"] = caption_words([dict(w, start=w["start"] - OFF, end=w["end"] - OFF) for w in words], 5.0 - OFF, ["um", "uh"])
    r = recipe.to_recipe(dec, WORDS)
    r["inserts"][1]["path"] = "/here/set.mp4"
    rec = {"name": "WH-guest.mp4", "duration": 12.0, "fps": 25.0, "width": 640, "height": 360}
    back = recipe.from_recipe(r, rec, WORDS, str(t), "/here/WH-guest.mp4")
    assert back["caption_words"] == dec["caption_words"]
    assert back["keep_segments"] == dec["keep_segments"]
    assert [i["before"] for i in back["inserts"]] == [1, 2]
    assert back["inserts"][1]["path"] == "/here/set.mp4"
    assert back["transcript"]["same_as_recipe"] is True
    assert back["stats"]["planned_output_duration_s"] == round(1.4 + 4.4 + 3.5 + 4.0, 3)
    # and the round trip keeps the fixes as they were
    assert recipe.to_recipe(back, WORDS)["word_fixes"] == r["word_fixes"]


def test_word_fixes_everywhere_or_at_one_time():
    words, done = recipe.fix_words(WORDS, [{"from": "Marlo", "to": "Marlowe"}], OFF)
    assert [w["word"] for w in words if "arlowe" in w["word"]] == ["Marlowe,", "Marlowe"]
    assert len(done) == 2
    words, done = recipe.fix_words(WORDS, [{"from": "Marlo", "to": "Marlowe", "raw": round(6.8 - OFF, 3)}], OFF)
    assert [w["word"] for w in words if w["word"].lower().startswith("marlo")] == ["Marlowe,", "marlo"]


def test_a_cut_moves_the_inserts_with_their_segment():
    keeps = [[4.7, 6.1], [6.6, 11.0]]
    assert recipe.insert_index(keeps, 6.6) == 1
    assert recipe.insert_index([[4.7, 6.1], [7.0, 11.0]], 6.6) == 1  # its segment lost its start to a cut
    assert recipe.insert_index(keeps, None) == 2
    # a part moved to the front comes from late in the recording: it must not catch the anchor
    moved = [[600, 620], [5, 100], [100.5, 200], [200, 600]]
    assert recipe.insert_index(moved, 100.5) == 2
    assert recipe.insert_index([[600, 620], [5, 100], [101.0, 200], [200, 600]], 100.5) == 2  # start cut away
    assert recipe.insert_index(moved, 700) == 4


def test_words_without_the_inserted_clip(tmp_path):
    dec, t = decisions(tmp_path)
    r = recipe.to_recipe(dec, WORDS)  # the clip has no path on this computer
    rec = {"name": "x.mp4", "duration": 12.0, "fps": 25.0, "width": 640, "height": 360}
    try:
        recipe.from_recipe(r, rec, WORDS)
        raise AssertionError("a render needs the clip")
    except SystemExit as e:
        assert "set.mp4" in str(e)
    assert recipe.from_recipe(r, rec, WORDS, words_only=True)["caption_words"]


def test_another_transcript_is_noticed(tmp_path):
    dec, t = decisions(tmp_path)
    r = recipe.to_recipe(dec, WORDS)
    r["inserts"] = r["inserts"][:1]
    other = [dict(w, start=w["start"] + 0.02) for w in WORDS]
    rec = {"name": "x.mp4", "duration": 12.0, "fps": 25.0, "width": 640, "height": 360}
    assert recipe.from_recipe(r, rec, other)["transcript"]["same_as_recipe"] is False


def test_cli_export_then_decisions(tmp_path):
    dec, t = decisions(tmp_path)
    dec["inserts"] = dec["inserts"][:1]
    (tmp_path / "ep.decisions.json").write_text(json.dumps(dec))
    assert recipe.main(["export", str(tmp_path / "ep.decisions.json"), "-o", str(tmp_path / "edit.json")]) == 0
    (tmp_path / "rec.json").write_text(json.dumps({"name": "x.mp4", "duration": 12.0, "fps": 25.0, "width": 640, "height": 360}))
    assert recipe.main(["decisions", str(tmp_path / "edit.json"), "--info", str(tmp_path / "rec.json"),
                        "--transcript", str(t), "-o", str(tmp_path / "out.decisions.json")]) == 0
    back = json.loads((tmp_path / "out.decisions.json").read_text())
    assert back["keep_segments"] == dec["keep_segments"] and back["inserts"][0]["before"] == 1


def _probe_frames(path):
    import subprocess
    out = subprocess.run(["ffprobe", "-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries",
                          "stream=nb_read_frames:format=duration", "-of", "json", str(path)],
                         capture_output=True, text=True, check=True).stdout
    j = json.loads(out)
    return int(j["streams"][0]["nb_read_frames"]), round(float(j["format"]["duration"]), 3)


def test_raw_plus_recipe_renders_the_same_edit(tmp_path):
    """Acceptance (#64): the raw recording + the recipe + the same code re-render the same clean cut and
    edit: frame count and length equal, captions equal with the same transcript. Tiny synthetic clip."""
    import shutil
    import subprocess

    import pytest
    from sesh_edit import cli

    if not shutil.which("ffmpeg"):
        pytest.skip("no ffmpeg")
    raw = tmp_path / "raw.mp4"
    try:
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=160x90:rate=25:duration=12",
                        "-f", "lavfi", "-i", "sine=frequency=300:duration=12", "-f", "lavfi", "-i", "sine=frequency=500:duration=12",
                        "-filter_complex", "[1:a][2:a]amerge=inputs=2[a]", "-map", "0:v", "-map", "[a]",
                        "-c:v", "libx264", "-c:a", "aac", str(raw)], check=True, capture_output=True)
    except subprocess.CalledProcessError as e:
        pytest.skip(f"ffmpeg can't make the test clip here: {e.stderr[-200:]!r}")
    dec, t = decisions(tmp_path)
    dec |= {"input": str(raw), "input_info": {"width": 160, "height": 90, "fps": 25.0, "duration": 12.0}, "intro": None, "inserts": dec["inserts"][:1],  # the title card
            "audio": {"mix": "centred", "loudnorm": None}, "style": {}, "params": {"fillers": ["um", "uh"], "fade_ms": 10.0}}
    dec["render"] = None
    # as sesh-edit does: its --replace is applied to the words before the captions are made
    fixed, _ = recipe.fix_words(WORDS, [{"raw": round(9.0 - OFF, 3), "from": "marlo", "to": "Marlowe"}], OFF)
    dec["caption_words"] = caption_words([dict(w, start=w["start"] - OFF, end=w["end"] - OFF) for w in fixed], 5.0 - OFF, ["um", "uh"])
    orig = tmp_path / "orig" / "ep.decisions.json"
    orig.parent.mkdir()
    orig.write_text(json.dumps(dec))
    assert cli.main([str(raw), "--from-decisions", str(orig), "-o", str(orig.parent / "ep.edited.mp4")]) == 0

    r = recipe.to_recipe(dec, WORDS)
    rec = {"name": "raw.mp4", "duration": 12.0, "fps": 25.0, "width": 160, "height": 90}
    again = tmp_path / "again" / "ep.decisions.json"
    again.parent.mkdir()
    again.write_text(json.dumps(recipe.from_recipe(r, rec, WORDS, str(t), str(raw))))
    assert cli.main([str(raw), "--from-decisions", str(again), "-o", str(again.parent / "ep.edited.mp4")]) == 0

    for name in ("ep.edited.mp4", "ep.clean.mp4"):
        assert _probe_frames(orig.parent / name) == _probe_frames(again.parent / name), name
    assert (orig.parent / "ep.edited.srt").read_text() == (again.parent / "ep.edited.srt").read_text()
    assert "PART TWO" not in (orig.parent / "ep.edited.srt").read_text() and (orig.parent / "ep.edited.srt").read_text()
