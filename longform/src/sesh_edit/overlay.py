"""sesh-overlay: burn captions + title-card text from a decisions.json onto a clean cut at its
own resolution (typically the 1080p output of sesh-upscale).

    sesh-overlay session.decisions.json session.clean.1080p.mp4 -o session.edited.1080p.mp4

The video must be the clean cut of the same decisions (frame n = output frame n), at any
resolution. The intro recorded in the decisions (default: Fuse-Drums, Fuse's picture on a drum
track by Denzo's brother) is prepended, its soundtrack mixed over the start of the clean cut's audio at the gain
sesh-edit used (matched again if the intro has changed since, see intro.REMATCH_LU); with no
intro the audio is copied through untouched. A cold open recorded in the decisions ("cold_open",
see coldopen.py) is cut from this same clean cut and played before the intro."""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np

from . import coldopen
from . import intro as intro_mod
from .captions import Style, write_srt
from .media import probe
from .plan import TimeMap
from .render import Compositor, _encoder, caption_lines


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="sesh-overlay", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("decisions", help="<name>.decisions.json the clean cut was rendered from")
    ap.add_argument("video", help="clean cut (no captions), e.g. <name>.clean.1080p.mp4")
    ap.add_argument("-o", "--output", help="output mp4 (default: <video stem>.captioned.mp4)")
    ap.add_argument("--crf", type=int, default=16, help="x264 CRF (default 16)")
    ap.add_argument("--preset", default="slow", help="x264 preset (default slow)")
    ap.add_argument("--partial", action="store_true",
                    help="the video is only the start of the clean cut (e.g. a sesh-upscale --preview)")
    ap.add_argument("--font-px", type=float, help="caption size at 1080p (default: from decisions)")
    args = ap.parse_args(argv)

    t0 = time.time()
    dec = json.loads(Path(args.decisions).expanduser().read_text())
    vid = Path(args.video).expanduser().resolve()
    out = Path(args.output).expanduser().resolve() if args.output else vid.with_name(vid.stem + ".captioned.mp4")
    info = probe(str(vid))
    W, H, fps = info["width"], info["height"], info["fps"]
    if abs(fps - dec["input_info"]["fps"]) > 0.01:
        print(f"error: video is {fps} fps, decisions were rendered at {dec['input_info']['fps']} fps", file=sys.stderr)
        return 2
    st = Style(**dec.get("style", {}))
    if args.font_px:
        st.font_px_1080 = args.font_px
    tm = TimeMap(dec["keep_segments"], dec.get("inserts", []))
    n_expect = int(round(tm.total * fps))
    n_have = int(round(info["duration"] * fps))
    if args.partial and n_have <= n_expect + max(3, fps):
        print(f"partial: {n_have} of {n_expect} frames ({n_have / fps:.1f}s of {tm.total:.1f}s)")
    elif abs(n_have - n_expect) > max(3, fps):  # allow small aac/container rounding
        print(f"error: video has ~{n_have} frames but the decisions timeline has {n_expect}; "
              "is this the clean cut of these decisions? (a shorter preview needs --partial)", file=sys.stderr)
        return 2
    intro = dec["intro"] if "intro" in dec else intro_mod.make_spec()  # decisions from before the intro: default
    off = intro_mod.offset_frames(intro, fps) if intro else 0
    co = dec.get("cold_open")
    if co and args.partial and max(h["clean_start_frame"] + h["frames"] for h in co["highlights"]) > n_have:
        print("partial: the cold open's highlights are past the end of this video; leaving the cold open out", flush=True)
        co = None
    n_co = coldopen.teaser_frames(co) if co else 0
    lines, rend = caption_lines(dec["caption_words"], tm, W, H, st)
    if intro:
        lines = intro_mod.hold_captions(lines, intro, fps)
    srt_lines = [ln for ln in lines if ln["start"] < n_have / fps]
    shift_f = off + n_co
    write_srt(intro_mod.shift_lines(srt_lines, shift_f / fps) if shift_f else srt_lines, out.with_suffix(".srt"))
    comp = Compositor(tm, lines, rend, W, H, fps)
    print(f"sesh-overlay: {vid.name} {W}x{H} @{fps:g}fps, {n_have} frames, {len(lines)} caption lines, "
          f"intro: {intro['file'] if intro else 'none'}, cold open: {f'{n_co / fps:.2f}s' if co else 'none'} -> {out.name}",
          flush=True)

    tmp = tempfile.TemporaryDirectory(prefix="sesh-overlay-", dir=out.parent)
    audio_src, audio_copy = vid, True
    teaser = None
    if intro or co:
        import soundfile as sf

        sr, ch = info["sample_rate"], info["channels"]
        b = subprocess.run(["ffmpeg", "-v", "error", "-i", str(vid), "-vn", "-ac", str(ch), "-ar", str(sr),
                            "-f", "f32le", "-"], capture_output=True, check=True).stdout
        body = np.frombuffer(b, np.float32).reshape(-1, ch)
        audio_src, audio_copy = Path(tmp.name) / "audio_edit.wav", False
    if intro:
        rec = (dec.get("render") or {}).get("intro") or {}
        gain = rec.get("gain_db")  # the level sesh-edit matched, for the intro as it measured then
        mixed, iinfo = intro_mod.mix_audio(body, sr, intro, fps, speech_lufs=rec.get("speech_lufs"), gain_db=gain,
                                           recorded_lufs=rec.get("intro_lufs"))
        body = mixed
        del mixed
        if iinfo.get("rematched"):
            print(f"  intro {intro['file']} has changed since the edit ({iinfo['intro_lufs']:.1f} LUFS now, "
                  f"{iinfo['recorded_intro_lufs']:.1f} recorded): ignoring the recorded gain "
                  f"{iinfo['stale_gain_db']:+.1f} dB and matching the level again", flush=True)
        how = "measured" if gain is None or iinfo.get("rematched") else "from decisions"
        print(f"  intro {intro['file']}: interview from {iinfo['offset_s']:.3f}s (frame {off}), intro gain "
              f"{iinfo.get('gain_db', 0):+.1f} dB ({how})", flush=True)
    if co:  # cut from this clean cut itself, at its resolution (#66)
        teaser, co_audio, _ = coldopen.render_teaser(co, coldopen.excerpt_from_file(vid, fps), W, H, fps, sr, ch,
                                                     intro, Path(tmp.name), log=lambda m: print(m, flush=True))
        body = np.concatenate([co_audio, body])
        del co_audio
    if intro or co:
        sf.write(str(audio_src), body, sr, subtype="FLOAT")
        del body

    dec_proc = subprocess.Popen(["ffmpeg", "-v", "error", "-i", str(vid), "-an", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                                stdout=subprocess.PIPE)
    enc = _encoder(out, W, H, fps, audio_src, crf=args.crf, preset=args.preset, audio_copy=audio_copy)
    ident = intro_mod.IntroFrames(intro, W, H, fps) if intro else None
    fsz = W * H * 3
    n = 0
    try:
        if teaser:
            for f in teaser:
                enc.stdin.write(f.tobytes())
        if ident:  # ident alone until the interview starts underneath it
            black = np.zeros((H, W, 3), np.uint8)
            for _ in range(off):
                enc.stdin.write(ident.over(black).tobytes())
        while True:
            b = dec_proc.stdout.read(fsz)
            if len(b) < fsz:
                break
            frame = np.frombuffer(b, np.uint8).reshape(H, W, 3)
            f = comp.overlay(n, frame)
            enc.stdin.write((ident.over(f) if ident else f).tobytes())
            n += 1
            if n % int(fps * 60) == 0:
                el = time.time() - t0
                print(f"  {n / fps / 60:5.1f}/{n_have / fps / 60:.1f} min  ({n / el:.1f} fps, eta {(n_have - n) / (n / el) / 60:.0f} min)", flush=True)
    finally:
        enc.stdin.close()
        enc.wait()
        dec_proc.stdout.close()
        dec_proc.wait()
        if ident:
            ident.close()
        tmp.cleanup()
    if enc.returncode != 0:
        print("error: ffmpeg encode failed", file=sys.stderr)
        return 1
    print(f"done: {out} ({n + off + n_co} frames{f', {off} of them intro before the interview' if off else ''}"
          f"{f', after a {n_co / fps:.2f}s cold open' if n_co else ''}, {time.time() - t0:.0f}s)")
    if co:
        print(coldopen.chapter_note(co, intro, fps))
    return 0


if __name__ == "__main__":
    sys.exit(main())
