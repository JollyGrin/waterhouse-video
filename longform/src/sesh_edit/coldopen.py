"""The "coming up" cold open (#66): 1-2 highlights from later in the interview in front of the
Fuse intro, so the captioned edit plays highlight 1 -> rewind -> highlight 2 -> fade -> Fuse -> interview.

Planning (`plan`) turns `--highlight START-END TOPIC` (input time, like --cut) into clean-cut frame
ranges through the edit's keep segments, picks out the highlight's own transcript words, groups
them into caption phrases, finds the swear words to bleep and works out each topic's chapter time.
All of it is stored under "cold_open" in decisions.json (hand-editable: phrases, topics), so
--from-decisions renders the same cold open again.

Rendering (`render_teaser`) ports the approved ffmpeg look: per highlight, the clean picture
upscaled 2x (lanczos) and drifted by zoompan (at most 5 %), the COMING UP chip and topic bar with
its chapter time, the phrase captions, fades, and the bleep (speech muted over the word, a 1 kHz
sine at the speech's level mixed in). Between two highlights the "rewind": the last 1.35 s of
highlight 1 reversed at 3x with motion blur into a white flash, its audio reversed and pitched up
like a record spinback. Text (tag, captions) is drawn with Pillow and overlaid as images, so it
needs no ffmpeg drawtext/freetype and no font paths in filter strings (Windows `C\\:/` escaping).
The parts are lossless intermediates; the caller streams their frames and audio in front of the
intro in its one final encode.

The clean cut itself never gets a cold open: it stays the reel and upscale input. All geometry is
given at 1080p and scaled by frame height, so the 360p edit and the 1080p sesh-overlay match."""
from __future__ import annotations

import os
import re
import shutil
import subprocess
from pathlib import Path

import numpy as np
from PIL import Image

from .captions import FONT_PATH, clean_word
from .plan import TimeMap

MAX_HIGHLIGHTS = 2
ZOOMS = [(1.00, 1.05), (1.05, 1.00)]   # drift per highlight; never more than 5 % (low-res sources)
REWIND_SRC_S = 1.35                     # tail of highlight 1 played backwards ...
REWIND_SPEED = 3                        # ... at 3x (0.45 s)
FLASH_S = 0.12                          # rewind ends in a flash to white over this long
WHITE_IN_S = 0.08                       # highlight 2 fades in from white
FADE_IN_V, FADE_IN_A = 0.3, 0.12        # highlight 1 from black
FADE_OUT_S = 0.3                        # last highlight to black, into the intro
SEAM_A = 0.04                           # tiny audio fade at the cut into the rewind
BLEEP_HZ = 1000
BLEEP_PAD_S = 0.02                      # mute this much either side of a swear word
BLEEP_UNDER_DB = 1.0                    # sine RMS sits this far under the speech (reference: -18 vs -17 dB)

# geometry at 1080p (the approved reference), scaled by H / 1080
TAG = {"x": 60, "chip_y": 60, "chip_h": 52, "chip_w": 250, "chip_px": 32, "bar_y": 124, "bar_w": 1100, "bar_h": 78,
       "topic_px": 44, "topic_min_px": 30, "pad": 24, "time_px": 32, "rule_h": 3, "box_alpha": 0.6}
CAPTION = {"px": 58, "y": 880, "border": 3, "max_words": 7, "max_chars": 44}

# matched against the letters of each transcript word, lower case; YouTube penalises these near the start
SWEAR_ANYWHERE = ("fuck", "shit")
SWEAR_PREFIX = ("bitch", "cunt", "nigg", "asshole", "dickhead", "cocksuck", "wank", "twat", "whore", "slut")


# ------------------------------------------------------------------ words

def _letters(word: str) -> str:
    return re.sub(r"[^a-z]", "", word.lower())


def swear_root(word: str) -> tuple[int, int] | None:
    """(start, end) of the swear root in the word's letters, or None."""
    w = _letters(word)
    for r in SWEAR_ANYWHERE:
        i = w.find(r)
        if i >= 0:
            return i, i + len(r)
    for r in SWEAR_PREFIX:
        if w.startswith(r):
            return 0, len(r)
    return None


def is_swear(word: str) -> bool:
    return swear_root(word) is not None


def censor(word: str) -> str:
    """'fucking,' -> 'f***ing,'  'Bullshit.' -> 'B*******.': first letter kept, the rest of the
    word up to the end of the swear root starred, any ending and punctuation kept."""
    root = swear_root(word)
    if root is None:
        return word
    end = root[1]
    out, k = [], 0  # k = index among letters
    for ch in word:
        if ch.isalpha():
            out.append(ch if k == 0 or k >= end else "*")
            k += 1
        else:
            out.append(ch)
    return "".join(out)


def group_phrases(words: list[dict], dur: float) -> list[dict]:
    """[{word, start, end}] (local time) -> [{t, text}]: a new phrase at punctuation (sentence
    ends from 2 words, commas from 3), after a pause, or at the word/width limit; a phrase
    shows from its first word until the next phrase (the first from 0)."""
    phrases: list[list[dict]] = []
    cur: list[dict] = []
    for w in words:
        if cur:
            last = cur[-1]["word"]
            text = " ".join(x["word"] for x in cur + [w])
            if (len(cur) >= CAPTION["max_words"] or len(text) > CAPTION["max_chars"]
                    or (re.search(r"[.?!][\"')\]]*$", last) and len(cur) >= 2)
                    or (re.search(r"[,;:][\"')\]]*$", last) and len(cur) >= 3)
                    or (w["start"] - cur[-1]["end"] > 0.7 and len(cur) >= 2)):
                phrases.append(cur)
                cur = []
        cur.append(w)
    if cur:
        if len(cur) == 1 and phrases and len(phrases[-1]) < CAPTION["max_words"]:
            phrases[-1].append(cur[0])  # no one-word orphan at the end
        else:
            phrases.append(cur)
    out = []
    for i, p in enumerate(phrases):
        t = 0.0 if i == 0 else round(max(0.0, min(p[0]["start"], dur)), 3)
        out.append({"t": t, "text": " ".join(censor(x["word"]) for x in p)})
    return out


def merge_windows(ws: list[list[float]]) -> list[list[float]]:
    out: list[list[float]] = []
    for a, b in sorted(ws):
        if out and a <= out[-1][1]:
            out[-1][1] = max(out[-1][1], b)
        else:
            out.append([a, b])
    return out


# ------------------------------------------------------------------ planning

def fmt_clock(s: float) -> str:
    """Chapter label: 11:30, or 1:02:03 past the hour (YouTube style, floored)."""
    s = int(max(0.0, s))
    h, rem = divmod(s, 3600)
    m, sec = divmod(rem, 60)
    return f"{h}:{m:02d}:{sec:02d}" if h else f"{m:02d}:{sec:02d}"


def rewind_frames(fps: float) -> tuple[int, int]:
    """(source frames reversed, frames on screen)."""
    n_src = int(REWIND_SRC_S * fps + 0.5)
    return n_src, max(1, int(n_src / REWIND_SPEED + 0.5))


def teaser_frames(co: dict) -> int:
    hs = co["highlights"]
    return sum(h["frames"] for h in hs) + (len(hs) - 1) * co["rewind"]["frames"]


def intro_offset_s(intro: dict | None, fps: float) -> float:
    from . import intro as intro_mod
    return intro_mod.offset_frames(intro, fps) / fps if intro else 0.0


def chapter_times(co: dict, intro: dict | None, fps: float) -> list[float]:
    """Each topic's chapter in the final video: cold open + intro offset + its edit time."""
    shift = teaser_frames(co) / fps + intro_offset_s(intro, fps)
    return [shift + h["chapter_clean_s"] for h in co["highlights"]]


def plan(decisions: dict, highlights: list[dict], fps: float) -> dict:
    """highlights: [{"start", "end", "topic", "chapter"?}] in input-file seconds.
    Returns the decisions' "cold_open" entry. Raises SystemExit on a range that can't be used."""
    if not highlights:
        raise ValueError("no highlights")
    if len(highlights) > MAX_HIGHLIGHTS:
        raise SystemExit(f"a cold open has at most {MAX_HIGHLIGHTS} highlights, got {len(highlights)}")
    off = decisions["av_offset"]["applied_s"]
    tm = TimeMap(decisions["keep_segments"], decisions.get("inserts", []))
    n_rw_src, n_rw = rewind_frames(fps)
    words_out = []
    for w in decisions["caption_words"]:
        i = tm.segment_of(w["start"], tol=0.03)
        if i is None or not clean_word(w["word"]):
            continue
        s = tm.cum[i] + max(0.0, w["start"] - tm.s[i])
        e = tm.cum[i] + min(w["end"], tm.e[i]) - tm.s[i]
        words_out.append({"word": clean_word(w["word"]), "start": float(s), "end": float(max(e, s + 0.05))})
    words_out.sort(key=lambda w: w["start"])

    def kept(t_in: float, what: str) -> float:
        t = tm.to_out(t_in - off, tol=0.05)
        if t is None:
            raise SystemExit(f"cold open: {what} {fmt_clock_ms(t_in)} is inside a cut; pick a time that is kept "
                             "(times are input-file times, like --cut)")
        return t

    out = []
    for k, h in enumerate(highlights):
        a_in, b_in, topic = float(h["start"]), float(h["end"]), str(h["topic"]).strip()
        if not topic:
            raise SystemExit(f"cold open: highlight {k + 1} needs a topic")
        if b_in <= a_in:
            raise SystemExit(f"cold open: highlight {k + 1} ends before it starts")
        a, b = kept(a_in, f"highlight {k + 1} start"), kept(b_in, f"highlight {k + 1} end")
        fa, fb = int(round(a * fps)), int(round(b * fps))
        if fb <= fa:
            raise SystemExit(f"cold open: highlight {k + 1} isn't one stretch of the edit (it crosses a moved part)")
        items = {tm.item_at((n + 0.5) / fps) for n in range(fa, fb)}
        if any(tm.items[i]["kind"] != "main" for i in items):
            raise SystemExit(f"cold open: highlight {k + 1} runs over an inserted clip or title card")
        n = fb - fa
        need = max(n_rw_src if k < len(highlights) - 1 else 0, int(1.5 * fps))
        if n < need:
            raise SystemExit(f"cold open: highlight {k + 1} is {n / fps:.2f}s of the edit; it needs at least {need / fps:.2f}s")
        t0, t1 = fa / fps, fb / fps
        local = [dict(w, start=round(w["start"] - t0, 3), end=round(min(w["end"], t1) - t0, 3))
                 for w in words_out if t0 - 0.05 <= w["start"] < t1 - 0.05]
        bleeps = merge_windows([[max(0.0, w["start"] - BLEEP_PAD_S), min(n / fps, w["end"] + BLEEP_PAD_S)]
                                for w in local if is_swear(w["word"])])
        ch_in = float(h["chapter"]) if h.get("chapter") is not None else a_in
        ch = tm.to_out(ch_in - off, tol=0.05)
        if ch is None:  # topic starts in a cut: its chapter is where the edit picks up again
            later = [tm.cum[i] for i in range(len(tm.items))
                     if tm.items[i]["kind"] == "main" and tm.items[i]["start"] >= ch_in - off]
            ch = float(min(later)) if later else a
        z0, z1 = ZOOMS[k]
        out.append({
            "input_start_s": round(a_in, 3), "input_end_s": round(b_in, 3), "topic": topic_text(topic),
            "chapter_input_s": round(ch_in, 3), "chapter_clean_s": round(float(ch), 3),
            "clean_start_frame": fa, "frames": n, "dur_s": round(n / fps, 4), "zoom": [z0, z1],
            "phrases": group_phrases(local, n / fps),
            "bleeps": [[round(x, 3), round(y, 3)] for x, y in bleeps],
            "bleeped_words": len([w for w in local if is_swear(w["word"])]),
        })
    co = {"version": 1, "fps": fps, "highlights": out,
          "rewind": {"source_frames": n_rw_src, "frames": n_rw if len(out) > 1 else 0}}
    co["frames"] = teaser_frames(co)
    co["dur_s"] = round(co["frames"] / fps, 3)
    return co


def fmt_clock_ms(s: float) -> str:
    m, sec = divmod(max(0.0, s), 60)
    return f"{int(m):02d}:{sec:05.2f}"


def summary(co: dict, intro: dict | None, fps: float) -> list[str]:
    """Plan lines: each highlight, then the chapter-shift note."""
    lines = []
    chs = chapter_times(co, intro, fps)
    for k, (h, ch) in enumerate(zip(co["highlights"], chs)):
        lines.append(f"  {k + 1}. {fmt_clock_ms(h['input_start_s'])}-{fmt_clock_ms(h['input_end_s'])} (input) "
                     f"{h['dur_s']:.2f}s  [{h['topic']}  {fmt_clock(ch)}]  zoom {h['zoom'][0]:.2f}->{h['zoom'][1]:.2f}, "
                     f"{len(h['phrases'])} caption phrases, {h['bleeped_words']} bleeped")
    lines.append(chapter_note(co, intro, fps))
    return lines


def chapter_note(co: dict, intro: dict | None, fps: float) -> str:
    d = co["frames"] / fps
    first = f"00:00 Coming up / {fmt_clock(d)} Intro" if intro else f"00:00 Coming up / {fmt_clock(d)} Interview"
    return f"chapters: add {d:.2f} s; first chapters {first}"


# ------------------------------------------------------------------ fonts

def _font_candidates(kind: str) -> list[Path]:
    win = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts"
    if kind == "mono":
        return [win / "consolab.ttf", Path("/System/Library/Fonts/Supplemental/Courier New Bold.ttf"),
                Path("/Library/Fonts/Courier New Bold.ttf"),
                Path("/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf"),
                Path("/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf"),
                Path("/usr/share/fonts/dejavu-sans-mono-fonts/DejaVuSansMono-Bold.ttf"), FONT_PATH]
    return [win / "arialbd.ttf", Path("/System/Library/Fonts/Supplemental/Arial Bold.ttf"),
            Path("/Library/Fonts/Arial Bold.ttf"),
            Path("/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"),
            Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"), FONT_PATH]


def resolve_font(kind: str) -> Path:
    """Tag: monospace bold (Consolas Bold on Windows, as approved); captions: bold sans (Arial Bold).
    Falls back to the bundled Inter Bold."""
    return next(p for p in _font_candidates(kind) if p.exists())


# ------------------------------------------------------------------ render

def _ff(args: list[str], cwd: Path) -> None:
    r = subprocess.run(["ffmpeg", "-v", "error", "-y", *args], cwd=str(cwd), capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"cold open: ffmpeg failed:\n{r.stderr.strip()[-2000:]}")


LOSSLESS = ["-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-c:a", "pcm_f32le"]


def _rms_db(a: np.ndarray) -> float:
    from .render import _rms_db as r
    return r(a)


def _num(x: float) -> str:
    return f"{x:.4f}".rstrip("0").rstrip(".")


def _fit_px(font: Path, text: str, px: int, min_px: int, max_w: float) -> int:
    from PIL import ImageFont
    while px > min_px and ImageFont.truetype(str(font), px).getlength(text) > max_w:
        px -= 1
    return px


def _text_top(d, x: float, y_top: float, text: str, font, right: bool = False, **kw) -> None:
    """Draw like ffmpeg drawtext: the tallest glyph's top at y_top (x = left edge, or right edge)."""
    top = font.getbbox(text, anchor="ls")[1]
    d.text((x, y_top - top), text, font=font, anchor="rs" if right else "ls", **kw)


def topic_text(topic: str) -> str:
    """Caps, but decades keep their small s: 'First studio in the 90s' -> 'FIRST STUDIO IN THE 90s'."""
    return re.sub(r"(?<=\d)S\b", "s", topic.strip().upper())


def tag_image(topic: str, label: str, W: int, H: int, mono: Path) -> Image.Image:
    """Full-frame RGBA: the COMING UP chip, the topic bar with the chapter time right-aligned, the rule."""
    from PIL import ImageDraw, ImageFont

    s = H / 1080
    def px(v: float) -> int:
        return int(round(v * s))
    T = TAG
    chip_f = ImageFont.truetype(str(mono), px(T["chip_px"]))
    time_f = ImageFont.truetype(str(mono), px(T["time_px"]))
    topic_px = _fit_px(mono, topic, px(T["topic_px"]), px(T["topic_min_px"]),
                       px(T["bar_w"]) - px(T["pad"]) * 3 - time_f.getlength(label))
    topic_f = ImageFont.truetype(str(mono), topic_px)
    x0, cy, by, bw, bh = px(T["x"]), px(T["chip_y"]), px(T["bar_y"]), px(T["bar_w"]), px(T["bar_h"])
    chip_w = max(px(T["chip_w"]), int(chip_f.getlength("COMING UP")) + px(40))
    box = (0, 0, 0, round(255 * T["box_alpha"]))
    white = (255, 255, 255, 255)
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rectangle([x0, cy, x0 + chip_w - 1, cy + px(T["chip_h"]) - 1], fill=box)
    _text_top(d, x0 + px(20), cy + px(11), "COMING UP", chip_f, fill=white)
    d.rectangle([x0, by, x0 + bw - 1, by + bh - 1], fill=box)
    _text_top(d, x0 + px(T["pad"]), by + px(17) + (px(T["topic_px"]) - topic_px) / 2, topic, topic_f, fill=white)
    _text_top(d, x0 + bw - px(T["pad"]), by + px(26), label, time_f, right=True, fill=(255, 255, 255, 204))
    d.rectangle([x0, by + bh, x0 + bw - 1, by + bh + max(1, px(T["rule_h"])) - 1], fill=(255, 255, 255, 230))
    return img


def caption_image(text: str, W: int, H: int, sans: Path) -> tuple[Image.Image, int]:
    """(RGBA band, its y): one phrase, bold white with a black border, centred, glyph tops at y 880 (1080p)."""
    from PIL import ImageDraw, ImageFont

    s = H / 1080
    f = ImageFont.truetype(str(sans), int(round(CAPTION["px"] * s)))
    bw = max(1, int(round(CAPTION["border"] * s)))
    asc, desc = f.getmetrics()
    top = f.getbbox(text, anchor="ls")[1]  # tallest glyph above the baseline (negative)
    band_h = asc + desc + 2 * bw + 2
    y = min(int(round(CAPTION["y"] * s)) - bw - 1, H - band_h)
    img = Image.new("RGBA", (W, band_h), (0, 0, 0, 0))
    ImageDraw.Draw(img).text((W / 2, bw + 1 - top), text, font=f, fill=(255, 255, 255, 255), anchor="ms",
                             stroke_width=bw, stroke_fill=(0, 0, 0, 217))
    return img, y


def highlight_filters(h: dict, k: int, last: bool, W: int, H: int, fps: float, sr: int, ch: int,
                      label: str, amp: float, mono: Path, sans: Path, d: Path) -> tuple[list[str], str]:
    """(extra ffmpeg inputs, filter_complex) for one highlight. Input 0 is the excerpt; the tag and
    each caption phrase are Pillow-drawn PNGs in `d` (ffmpeg runs in d), overlaid in time."""
    n, dur = h["frames"], h["frames"] / fps
    z0, z1 = h["zoom"]
    tag_image(h["topic"], label, W, H, mono).save(d / f"tag{k}.png")
    inputs = ["-i", f"tag{k}.png"]
    v = [f"[0:v]scale={2 * W}:{2 * H}:flags=lanczos,"
         f"zoompan=z='{z0}+({z1}-{z0})*on/{n}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s={W}x{H}:fps={_num(fps)},"
         f"format=yuv420p[z];[z][1:v]overlay=0:0[t0]"]
    ph = h["phrases"]
    cur = "t0"
    for j, p in enumerate(ph):
        a = float(p["t"])
        b = float(ph[j + 1]["t"]) if j + 1 < len(ph) else dur + 1
        img, y = caption_image(p["text"], W, H, sans)
        img.save(d / f"cap{k}_{j}.png")
        inputs += ["-i", f"cap{k}_{j}.png"]
        v.append(f"[{cur}][{j + 2}:v]overlay=0:{y}:enable='gte(t,{_num(a)})*lt(t,{_num(b)})'[t{j + 1}]")
        cur = f"t{j + 1}"
    fades = [f"fade=t=in:st=0:d={FADE_IN_V}" if k == 0 else f"fade=t=in:st=0:d={WHITE_IN_S}:color=white"]
    if last:
        fades.append(f"fade=t=out:st={_num(dur - FADE_OUT_S)}:d={FADE_OUT_S}")
    v.append(f"[{cur}]{','.join(fades)}[vout]")
    layout = "mono" if ch == 1 else "stereo"
    fmt = f"aformat=sample_fmts=fltp:sample_rates={sr}:channel_layouts={layout}"
    a_chain = f"[0:a]{fmt}"
    graph = []
    if h["bleeps"]:
        win = "+".join(f"between(t,{_num(x)},{_num(y)})" for x, y in h["bleeps"])
        graph.append(f"{a_chain},volume=0:enable='{win}'[sp]")
        graph.append(f"aevalsrc='{amp:.5f}*sin(2*PI*{BLEEP_HZ}*t)*({win})':s={sr}:c={layout}:d={_num(dur)},{fmt}[bp]")
        a_chain = "[sp][bp]amix=inputs=2:normalize=0:duration=first"
    a_chain += f",afade=t=in:d={FADE_IN_A}"
    a_chain += (f",afade=t=out:st={_num(dur - FADE_OUT_S)}:d={FADE_OUT_S}" if last
                else f",afade=t=out:st={_num(dur - SEAM_A)}:d={SEAM_A}")
    graph.append(a_chain + "[aout]")
    return inputs, ";".join(v) + ";" + ";".join(graph)


def rewind_filters(h: dict, W: int, H: int, fps: float, sr: int, n_src: int, n_out: int) -> str:
    """The last n_src frames of the highlight's clean picture (no tag, no captions), reversed, 3x."""
    d_out = n_out / fps
    st = _num(max(0.0, d_out - FLASH_S))
    start = h["frames"] - n_src
    z1 = h["zoom"][1]
    v = (f"[0:v]trim=start_frame={start},setpts=PTS-STARTPTS,scale={2 * W}:{2 * H}:flags=lanczos,"
         f"crop=trunc(iw/{z1}/2)*2:trunc(ih/{z1}/2)*2,scale={W}:{H}:flags=lanczos,reverse,"
         f"setpts=PTS/{REWIND_SPEED},fps={_num(fps)},tmix=frames=3,eq=contrast=1.15:saturation=0.6,"
         f"fade=t=out:st={st}:d={FLASH_S}:color=white[rv]")
    a = (f"[0:a]atrim=start={_num(start / fps)},asetpts=PTS-STARTPTS,areverse,asetrate={sr * REWIND_SPEED},"
         f"aresample={sr},volume=0.8,afade=t=in:d=0.03,afade=t=out:st={st}:d={FLASH_S}[ra]")
    return v + ";" + a


def _read_audio(path: Path, sr: int, ch: int, n: int) -> np.ndarray:
    b = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-vn", "-ac", str(ch), "-ar", str(sr),
                        "-f", "f32le", "-"], capture_output=True, check=True).stdout
    a = np.frombuffer(b, np.float32).reshape(-1, ch)[:n]
    if len(a) < n:
        a = np.concatenate([a, np.zeros((n - len(a), ch), np.float32)])
    return a


class TeaserFrames:
    """The rendered parts read back as rgb24 frames, in order, each exactly its planned length."""

    def __init__(self, parts: list[tuple[Path, int]], W: int, H: int):
        self.parts, self.W, self.H = parts, W, H

    def __iter__(self):
        fsz = self.W * self.H * 3
        for path, n in self.parts:
            p = subprocess.Popen(["ffmpeg", "-v", "error", "-i", str(path), "-an", "-frames:v", str(n),
                                  "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], stdout=subprocess.PIPE)
            last = np.zeros((self.H, self.W, 3), np.uint8)
            try:
                for _ in range(n):
                    b = p.stdout.read(fsz)
                    if len(b) == fsz:
                        last = np.frombuffer(b, np.uint8).reshape(self.H, self.W, 3)
                    yield last  # a short part repeats its last frame, so the length always holds
            finally:
                p.stdout.close()
                p.kill()
                p.wait()


def render_teaser(co: dict, excerpt, W: int, H: int, fps: float, sr: int, ch: int, intro: dict | None,
                  work: Path, log=print) -> tuple[TeaserFrames, np.ndarray, dict]:
    """excerpt(f0, n, path) writes the clean cut's frames [f0, f0+n) with their audio to `path`
    (any container ffmpeg reads). Returns the frames, the audio (exactly the frames' length at sr)
    and what was applied."""
    if abs(co["fps"] - fps) > 0.01:
        raise SystemExit(f"the cold open was planned at {co['fps']} fps but this render is {fps} fps")
    d = work / "coldopen"
    shutil.rmtree(d, ignore_errors=True)
    d.mkdir(parents=True)
    mono, sans = resolve_font("mono"), resolve_font("sans")
    log(f"    cold open: {len(co['highlights'])} highlight(s), {co['frames'] / fps:.2f}s; fonts {mono.name} (tag), "
        f"{sans.name} (captions)")
    hs = co["highlights"]
    labels = [fmt_clock(t) for t in chapter_times(co, intro, fps)]
    parts: list[tuple[Path, int]] = []
    info = {"fonts": {"tag": mono.name, "captions": sans.name}, "highlights": []}
    for k, h in enumerate(hs):
        last = k == len(hs) - 1
        ex = d / f"excerpt{k}.mkv"
        excerpt(h["clean_start_frame"], h["frames"], ex)
        amp = 0.0
        if h["bleeps"]:
            speech = _read_audio(ex, sr, ch, int(h["frames"] / fps * sr))
            amp = float(np.clip(np.sqrt(2) * 10 ** ((_rms_db(speech) - BLEEP_UNDER_DB) / 20), 0.03, 0.5))
        out = d / f"part{k}.mkv"
        extra, graph = highlight_filters(h, k, last, W, H, fps, sr, ch, labels[k], amp, mono, sans, d)
        _ff(["-i", ex.name, *extra, "-filter_complex", graph, "-map", "[vout]", "-map", "[aout]",
             "-frames:v", str(h["frames"]), *LOSSLESS, out.name], d)
        parts.append((out, h["frames"]))
        info["highlights"].append({"chapter": labels[k], "bleep_amplitude": round(amp, 4), "bleeps": h["bleeps"]})
        if amp:
            log(f"      highlight {k + 1}: {len(h['bleeps'])} bleep(s), sine amplitude {amp:.3f}")
        if not last:
            n_src, n_out = co["rewind"]["source_frames"], co["rewind"]["frames"]
            rw = d / f"rewind{k}.mkv"
            _ff(["-i", ex.name, "-filter_complex", rewind_filters(h, W, H, fps, sr, n_src, n_out),
                 "-map", "[rv]", "-map", "[ra]", "-frames:v", str(n_out), *LOSSLESS, rw.name], d)
            parts.append((rw, n_out))
    # audio: each part exactly its frames' share of the timeline (cumulative rounding, no drift)
    chunks, done_f = [], 0
    for path, n in parts:
        a0, a1 = int(round(done_f / fps * sr)), int(round((done_f + n) / fps * sr))
        chunks.append(_read_audio(path, sr, ch, a1 - a0))
        done_f += n
    info["frames"] = done_f
    info["dur_s"] = round(done_f / fps, 3)
    return TeaserFrames(parts, W, H), np.concatenate(chunks), info


def excerpt_from_file(video: str | Path, fps: float):
    """excerpt() for a clean cut on disk (sesh-overlay: the upscaled clean cut)."""
    def make(f0: int, n: int, path: Path) -> None:
        _ff(["-ss", f"{f0 / fps:.6f}", "-i", str(video), "-frames:v", str(n), "-t", f"{n / fps:.6f}",
             *LOSSLESS, str(path)], path.parent)
    return make
