# sesh-edit

Auto-edits longform **Waterhouse Sessions** interview videos. It replaces the manual
Descript pass: cut fillers, cut pre-take chatter, tighten silences, fix A/V lag, and burn
karaoke captions in the house style. Runs locally on Apple Silicon.

This tool lives in `longform/` of [JollyGrin/waterhouse-video](https://github.com/JollyGrin/waterhouse-video)
(the Remotion promo clips are at the repo root). Every command below runs from `longform/`
(`cd longform`), or from the repo root with `uv run --project longform …`.

```
uv run sesh-edit <input.mov> [-o out.mp4] [--review]
```

Outputs, next to `-o` (default: next to the input):

| file | what |
|---|---|
| `<name>.edited.mp4` | the edit: the [Fuse-Drums intro](#intro) then the interview, h264 + aac, captions burned in, one encode pass |
| `<name>.clean.mp4` | the same cut and audio with no intro, no captions and blank title cards: input for `sesh-upscale` (skip with `--no-clean`) |
| `<name>.edited.srt` | the same captions, timed to the edited timeline |
| `<name>.decisions.json` | every decision: cuts (with kind + context), keep segments, A/V offset (both checks), pre-take cut, review list, stats |
| `<name>.work/` | cache: transcript, silences, A/V analysis, contact sheet, LLM replies, intermediate wavs |

Re-runs reuse the cache, so planning plus render takes about 40s. `--review` stops before
rendering and prints the plan.

## Install

```
brew install ffmpeg          # any build works: captions are drawn with Pillow, no libass/drawtext needed
curl -LsSf https://astral.sh/uv/install.sh | sh
uv sync                      # pins Python 3.12 (see .python-version)
(cd .. && bun run render:intro)   # before your first edit: builds the Fuse-Drums intro from the Remotion source
```

The intro files (`src/sesh_edit/assets/intro/fuse-16x9.{webm,flac,json}`) are not in git:
`bun run render:intro` at the repo root renders them. Without them sesh-edit stops and says
so; `--no-intro` works without them.

The `claude` CLI must be installed and logged in. The LLM steps call `claude -p` headless,
so no API key is needed. Model weights are downloaded on first run: CrisperWhisper (~3 GB),
wav2vec2-base (~360 MB), and the MediaPipe face landmarker (4 MB, into `~/.cache/sesh-edit`).

## Usage

```
uv run sesh-edit "~/Movies/session.mov" -o ~/Movies/out/session.edited.mp4
uv run sesh-edit "~/Movies/session.mov" -o ~/Movies/out/session.edited.mp4 --review   # plan only
uv run sesh-edit x --from-decisions ~/Movies/out/session.decisions.json -o ~/Movies/out/session.v2.mp4
```

`--from-decisions` renders straight from a (possibly hand-edited) decisions file:
delete a cut, nudge `keep_segments`, change `av_offset.applied_s`, and so on. Nothing is
recomputed.

| flag | default | |
|---|---|---|
| `--av-offset S` | detected | force the A/V offset (+ = audio lags video) |
| `--fillers a,b,c` | see below | filler word list |
| `--silence-max S` | 0.6 | gaps longer than this get tightened… |
| `--silence-target S` | 0.2 | …down to this |
| `--silence-db DB` | auto | silencedetect threshold (auto = noise floor + 10 dB) |
| `--font-px PX` | 68 | caption size at 1080p (scaled by frame height) |
| `--llm-model M` | sonnet | model alias passed to `claude -p` |
| `--force` | | ignore cached transcript / silences / A/V |
| `--replace OLD=NEW` | | fix a misheard word in the captions (whole word, repeatable) |
| `--cut START-END` | | also cut this range (input-file time, e.g. `20:03-20:29`; repeatable) |
| `--move-to-front START-END` | | play this range first, e.g. an intro recorded at the end (repeatable) |
| `--insert-clip AT FILE START-END` | | insert a clip from another file before input time AT (repeatable) |
| `--clip-fade S` / `--clip-gain DB` | 0.4 / -6 | clip audio fades, and clip level relative to the speech |
| `--title-card AT TEXT` | | black card, white Inter Bold text, before input time AT (after any clip at AT) |
| `--card-dur S` | 3.5 | title card length (0.5s text fades) |
| `--keep-stereo` | | keep the original mic channels (default: centred mic mix, see below) |
| `--lufs` / `--no-loudnorm` | -14 | loudness target (true peak -1 dBTP) / skip it |
| `--no-intro` | | don't prepend the channel ident (output as before the intro existed) |
| `--intro FILE` | Fuse | prepend another ident: a video with alpha (see [Intro](#intro)) |
| `--highlight START-END TOPIC` | | "coming up" cold open before the intro, input time (repeatable, at most 2; see [Cold open](#cold-open)) |
| `--highlight-chapter START` | highlight start | input time where the previous `--highlight`'s topic starts (the chapter time on its tag) |

`--cut`, `--move-to-front`, `--insert-clip` and `--title-card` take times from the input file, like the review list. Each
edge is moved to the quietest point in the nearest gap between words. Example (the <guest>
session: the intro was recorded after the interview, with production chatter before it):

```
uv run sesh-edit session.mov -o out/session.edited.mp4 \
  --replace trends=trance --cut 20:03.0-20:29.0 --move-to-front 20:29.0-20:58.4 \
  --insert-clip 0:01 ~/Movies/session-stream.mov 57:48.4-57:56.4 \
  --title-card 0:01 "How did you first get into electronic music?"
```

An insert at AT goes before the kept segment starting within 2s of AT; otherwise that
segment is split at the quietest point between words. Inserted clips are conformed to the
interview's size and fps, level-matched to the speech, and fade in and out. A clip directly
followed by a title card also dips to black. Captions never run over an insert.

## Intro

`<name>.edited.mp4` and `<name>.edited.1080p.mp4` open with **Fuse-Drums** (Fuse's picture on a
drum track by Denzo's brother), the Waterhouse Sessions ident (5 s, with alpha). The interview starts playing underneath at 3.933 s (Fuse frame 118),
when the ident's rings open onto it, so the output is 3.933 s + the edit. `<name>.clean.mp4`
never gets the intro: it stays the upscale input, and `sesh-overlay` adds the intro at 1080p.

- **Video:** the ident is conformed to the output's size and fps (360p gets a downscaled
  ident) and composited in the same encode pass as the captions; no extra encode.
- **Audio:** the interview is loudness-normalised first, without the intro. Then the intro
  soundtrack gets one gain so its integrated loudness equals the speech's (e.g. -10.9 → -14
  LUFS), capped so its true peak stays under -1 dBTP, and is mixed over the start of the
  interview. Its own mix is untouched (no EQ, compression or limiting).
- **Captions:** shifted by the intro offset, burned and in the `.srt`. None show while the
  ident is on screen: a line that would start under it starts when it ends (5.0 s).
- **decisions.json:** `intro` records the file, `open_s` and `level_lu` (relative level,
  default 0); `render.intro` records the measured LUFS and the applied gain, which
  `sesh-overlay` reuses while the intro still measures within 0.5 LU of the recorded
  `intro_lufs`. If the intro was rebuilt since the edit (e.g. episodes edited with the old Fuse
  soundtrack, before Fuse-Drums), it says so, ignores the recorded gain and matches the level
  again to the recorded `speech_lufs`. `--from-decisions` renders the recorded intro unless `--no-intro`
  or `--intro` is given. Decisions from before the intro existed get the default Fuse.

Asset: `src/sesh_edit/assets/intro/fuse-16x9.{webm,flac,json}` is built, not committed:
`bun run render:intro` at the repo root renders the Remotion comp `IdentFuse-Drums-16x9`
(`src/ident/Fuse.tsx`: Fuse's picture on `public/ident/audio/fusedrums/mix.wav`)
to ProRes 4444, then
`ffmpeg -i IdentFuse-Drums-16x9.mov -an -c:v libvpx-vp9 -pix_fmt yuva420p -crf 30 -b:v 0 -auto-alt-ref 0 fuse-16x9.webm`
(no colour flags: the master's tags pass through untouched),
`ffmpeg -i IdentFuse-Drums-16x9.mov -vn -c:a flac fuse-16x9.flac`, and writes `fuse-16x9.json` with
`open_s` = frame 118 / 30. To change the intro, edit the Fuse comp or its drum track and re-run `render:intro`.
The wheel bundles the files through hatch `artifacts` (pyproject.toml). ffmpeg only decodes
VP9 alpha with `-c:v libvpx-vp9` before `-i` (the code does this).

`--intro FILE` takes any video with alpha (VP8/VP9 WebM, ProRes 4444, ...). Audio comes from
a `<stem>.flac`/`<stem>.wav` next to it, else from the file. The point where the interview
starts comes from a `<stem>.json` (`{"open_s": 3.933}`), else from the first frame that is
not fully opaque (mean alpha < 0.999), else the end (hard cut).

## Cold open

An episode can open with a short **"coming up"** teaser: 1–2 highlight moments from later in the
interview, then the Fuse intro, then the interview as usual. One flag per highlight:

```
uv run sesh-edit in.mp4 -o out/session.edited.mp4 \
  --highlight 12:04.2-12:12.6 "First studio in the 90s" --highlight-chapter 11:30 \
  --highlight 31:40.0-31:48.5 "Leaving the band"        --highlight-chapter 31:02
```

The time on each tag is a moment in the final video. **Without `--highlight-chapter`, it is the
highlight's own moment** (where those words play in the finished edit), which matches a YouTube
chapter only if a chapter starts right there. To make the tag match the chapter, give the
chapter's start for that highlight: `--highlight-chapter` is **per highlight**, placed right after
the `--highlight` it belongs to (one each at most, any you leave out use the highlight's own
start). It takes input time like the highlight. In the example, the first tag shows where the
11:30 topic starts in the final video and the second where the 31:02 one does, each shifted by
the cold open and the intro, so they read the same as the chapter list you paste into YouTube.

- **Times are input-file times**, like `--cut`. sesh-edit maps them through the edit's keep
  segments (and the A/V offset), never by adding a guessed offset. A highlight must start and end
  in kept material and be one stretch of the edit (no inserted clip or title card inside it).
- **Pick** one complete thought with its payoff, usually 7–9 s each, 15–18 s in all. At most 2.
- **Order:** highlight 1 → rewind → highlight 2 → fade to black → Fuse → interview. With one
  highlight there's no rewind.
- **Picture and sound** come from the clean cut (no burned captions, so no neighbouring words leak
  in) and its normalised audio, so the teaser sits at the interview's level.
- **Motion:** a slow drift, 1.00→1.05 on the first highlight, 1.05→1.00 on the second. Never more
  than 5 %: the sources are low-res. The picture is upscaled 2× (lanczos) before zoompan, then
  scaled back, so the drift doesn't jitter.
- **Tag** (top left, monochrome, monospace bold, black at 60 % with white text): a small
  `COMING UP` chip, under it a 1100×78 bar with the topic in caps and, right-aligned, the topic's
  **chapter time in the final video**, and a thin white rule under the bar.
- **Chapter time:** sesh-edit works it out (above). The tag shows the chapter point's edit time +
  the cold open + the intro offset. A chapter point that falls in a cut moves to where the edit
  picks up again.
- **Captions:** the highlight's own words, phrase by phrase (from the transcript's word times;
  a new phrase at a sentence end from 2 words, at a comma from 3, after a pause, or at 7 words),
  bold white sans with a black border, centred, top at y 880 (1080p).
- **Profanity is bleeped**, always: any swear word (fuck*, shit*, bitch*, cunt*, motherfuck*, ...;
  the list is `SWEAR_*` in `coldopen.py`) inside a highlight is muted (±20 ms) and replaced by a
  1 kHz sine 1 dB under the highlight's speech level, and its caption reads `f***ing` (first letter,
  asterisks, ending kept). YouTube penalises profanity near the start.
- **Rewind** (between the highlights): the last 1.35 s of highlight 1 (clean picture, no tag)
  reversed at 3× (0.45 s), 3-frame motion blur (`tmix`), contrast 1.15, saturation 0.6, ending in a
  0.12 s flash to white. Its sound is the same 1.35 s reversed and pitched up 3× like a record
  spinback (`areverse,asetrate=sr*3,aresample=sr`), fading out over the flash. Highlight 2 fades in
  from white over 0.08 s.
- **Fades:** highlight 1 fades in from black (0.3 s picture, 0.12 s sound); the last highlight
  fades to black over 0.3 s, sound too.
- **Fonts:** the tag uses Consolas Bold and the captions Arial Bold (Windows, where real renders
  run; as approved). Elsewhere: Courier New Bold / Arial Bold on macOS, DejaVu/Liberation on Linux,
  else the bundled Inter Bold. The text is drawn with Pillow and overlaid, so ffmpeg needs no
  `drawtext` (the Mac's ffmpeg has none) and no font paths go into filter strings.

What it changes:

- `<name>.edited.mp4` = cold open + the edit as before; the `.srt` and the burned captions are
  shifted by the cold open's length. `<name>.clean.mp4` stays as it was (reel and upscale input).
- `decisions.json` gets `cold_open`: per highlight the input range, topic, chapter point, the
  clean-cut frames it plays, zoom, caption `phrases` (`t` = seconds into the highlight, `text`)
  and `bleeps` (windows in seconds into the highlight); the rewind's frames and the total. Without
  `--highlight` the plan has no `cold_open` key at all. `render.cold_open` records the chapter
  labels and bleep levels used.
- `--from-decisions` renders the recorded cold open again (hand-edit `phrases` or `topic` there to
  fix a caption or a topic). `--highlight` with `--from-decisions` plans a new cold open on the
  existing edit, without re-planning anything else.
- `sesh-overlay` cuts the same cold open from the upscaled clean cut, at its resolution, in front
  of the intro (left out with `--partial` if the preview doesn't reach the highlights).
- The run ends with the cold open's length and a chapter note for the YouTube description, e.g.
  `chapters: add 16.92 s; first chapters 00:00 Coming up / 00:16 Intro`: every chapter time taken
  from the edit without a cold open moves by that much.
- **Interview recipes** (`sessions/<id>/edit.json`, see "An interview's recipe") carry the cold
  open: `bun run recipe write` keeps each highlight in raw time with its topic, a hand-given chapter
  point and the censored words it bleeps; `bun run recipe render` plans it again from the
  transcript, so the render has the same cold open. Caption text corrected by hand is kept too,
  in the recipe, or in `private/` when it would quote the interview (a topic naming a guest whose
  name is private also goes there). The recipe's `edit_offset_s` includes the cold open, so the
  edit times teammates quote in suggestions still land on the right moment.
- In `sesh-batch`, a job's `"highlights": [{"range": "12:04.2-12:12.6", "topic": "...", "chapter": "11:30"}]`
  does the same.

## 1080p / upscaling

Sources are 360p. To publish at 1080p, upscale the **clean** cut, then draw the captions and
title cards at 1080p so the text stays sharp:

```
uv run sesh-upscale out/session.clean.mp4 -o out/session.clean.1080p.mp4 --method lanczos   # minutes
uv run sesh-upscale out/session.clean.mp4 -o out/session.clean.1080p.mp4 --method x4plus    # hours, GPU
uv run sesh-overlay out/session.decisions.json out/session.clean.1080p.mp4 -o out/session.edited.1080p.mp4
```

`sesh-upscale` (x4plus) extracts the frames, then works in chunks: Real-ESRGAN 4× → Lanczos
down to `--height` → x264 → delete the 4× PNGs. At the end it concatenates the chunks and
muxes the audio. **Re-run the same command to resume**: finished chunks are skipped, and
frames already upscaled in an interrupted chunk aren't redone. It uses the standard library
only, so on a GPU box without the full environment run `uv run --no-project python -I src/sesh_edit/upscale.py …`.

| flag | default | |
|---|---|---|
| `--method` | x4plus | `x4plus` (Real-ESRGAN ncnn-vulkan) or `lanczos` (one ffmpeg pass) |
| `--height` | 1080 | output height |
| `--realesrgan PATH` | `$SESH_REALESRGAN` / PATH | `realesrgan-ncnn-vulkan` binary or its folder (with `models/`) |
| `--tile` / `--jobs` / `--gpu` | auto | ncnn `-t` / `-j` / `-g`. RTX 3070: `--tile 512 --jobs 1:1:2` |
| `--chunk N` | 1000 | frames per chunk (~4 GB of 4× PNGs at a time) |
| `--start S` / `--duration S` | | only a slice, e.g. a 10 s benchmark |
| `--crf` / `--preset` / `--encoder` | 16 / slow / libx264 | output encode |
| `--work DIR` | `<output>.upscale-work` | job state; a different job in the same dir is refused |

Monitoring: `sesh-upscale --status DIR` prints `DIR/status.json` (state, frames done, rolling
s/frame, ETA, disk free, and on NVIDIA GPU utilisation, VRAM, temperature and power) plus
the log tail. nvidia-smi samples go to `DIR/gpu.csv`. A Real-ESRGAN error (e.g. out of
VRAM: lower `--tile`) stops the job with `state: failed` and never marks the chunk done.

`sesh-overlay` checks that the video is the clean cut of those decisions (same fps and frame count),
prepends the intro recorded in the decisions (mixing its soundtrack over the clean cut's audio at
the gain sesh-edit used; with no intro the audio is copied), and writes a matching `.srt`. Background and measurements:
[docs/quality-and-upscaling.md](docs/quality-and-upscaling.md).

## A reel from an episode

"Make a reel from the best 30 seconds of the <guest> interview": a 20–30 s Instagram reel
(1080×1920, 30 fps) with the Fuse-Drums intro in front, the clip cropped to 9:16 with big
captions, and the YouTube end bumper ("Full interview on YouTube", @Waterhouse_Studios, "WITH <guest>"; `"outro": "card"` brings back the old end card). It is built in Remotion from the repo root (`SessionReel`,
`scripts/reel/make-reel.ts`, #55); sesh-edit only supplies the episode.

**What it needs:** the clean cut (`<name>.clean.mp4`, or its upscale
`<name>.clean.x4plus1080p.mp4`, which reads better at 9:16) and `<name>.decisions.json`.
The words come from the decisions file, mapped onto the clean cut the way sesh-edit places
its own captions. Nothing is re-transcribed.

**No clean cut on disk** (it was edited with `--no-clean`, or it was deleted): rebuild it
from the decisions, without re-planning or re-editing. Write to a scratch folder so the
finished edit isn't touched:

```sh
uv run sesh-edit <name>.decisions.json --from-decisions <name>.decisions.json --no-intro -o <scratch>/<name>.edited.mp4
```

That re-renders the same cut from the original recording (the decisions' `input`) and writes
`<scratch>/<name>.clean.mp4`, plus an edited copy you can delete. It takes about as long as
a normal render (a 27-minute 1080p25 interview: about 30 minutes on the GPU box). make-reel
checks that the clean cut's length matches the decisions.

**On another computer**, where the recording lives somewhere else: pass the recording
instead of the decisions file as the first argument. It replaces the path stored in the
decisions, after a check that its length, frame rate and frame size match. Clips added with
`--insert-clip` (and a custom `--intro`) are stored by their full path on the computer that
made the edit: sesh-edit stops and names any that aren't there. Put each one on this
computer and change its `"path"` under `"inserts"` (or `"file"` under `"intro"`) in the
decisions file; for the intro, `--intro <file>` or `--no-intro` also works.

```sh
uv run sesh-edit <recording>.mp4 --from-decisions <name>.decisions.json --no-intro -o <scratch>/<name>.edited.mp4
```

**An interview with a recipe** (`sessions/<id>/` in the repo) re-renders from it and the raw
recording instead: see the next section.

**Steps** (from the repo root; keep everything for a real interview outside the repo, e.g.
`C:\Users\<you>\Videos\sesh-out\reel\`):

1. Pick the span. Spans are in **clean-cut seconds**. A time from the finished edit or its
   `.srt` is clean time plus the intro offset (~3.93 s), and a quote is the safest anchor:
   `bun scripts/reel/find-words.ts <name>.decisions.json "the quoted words" --near 12:34`
   prints each match in clean and edit time with the words around it.
2. Pick the crops: `bun scripts/reel/stills.ts <name>.reel.json` (or a video) writes stills
   with a 100 px grid and every crop in `shots` drawn on, to `work/reel-stills/<slug>/`.
   A crop is `{x, y, width, height}` in source pixels, 9:16 (height = width × 16 / 9);
   a span without `shot` gets the centre crop.
3. Write `<name>.reel.json` next to the episode (shape: `src/reel/data/example.reel.json`;
   paths are relative to the file): `episode.clean`, `episode.decisions`, `segments`
   (`start`, `end`, optional `shot`), `shots`, `artist`, `cta`, optional `wordFixes`
   (`{t, w}` in clean time for a misheard word, `{t, drop: true}` to take a stutter out of
   the captions; the sound is never changed), optional `"banner"`: every reel gets a "Full
   interview on YouTube" banner with YouTube's play button over the whole clip, under the
   logo (the end bumper still plays after it); `"banner": "none"` leaves it off.
4. `bun run reel <name>.reel.json` → `<slug>.reel.mp4` next to it, about 2 minutes on the GPU
   box. `--reuse-cut` re-renders without cutting again; `--cut-only` stops before the
   render and prints a props file for Studio (`bun run dev -- --props=<file>`).

**Sound:** the intro is gained to the clip's loudness, capped so its own true peak stays under
−1 dBTP (as `intro.mix_audio` does for the 16:9 edit). The YouTube bumper's tail is pre-gained by
the opposite of the master's gain, so it ends up at its designed level. Then the whole reel gets one gain to
−14 LUFS and a 192 kHz true-peak limiter; the encoded file is measured and must land at
−14 ± 0.5 LUFS and ≤ −1 dBTP. Remotion's file is 42.7 ms late on sound (AAC priming); that is
trimmed before mastering (checked by cross-correlation: within 2 ms after).

## An interview's recipe (sessions/)

Everyone has the raw recording (uploaded to Dropbox by hand, posted on Trello); nothing
else goes to Dropbox. What turns it into the edit and the reels is the interview's
**recipe**, committed to the repo in `sessions/<id>/` (#64). Teammates change it by
**suggesting** (by talking to Claude); Dean accepts or rejects each suggestion, then renders
from the recipe on his own copy of the raw. `scripts/recipe/` does all of it; AGENTS.md,
"Suggesting a change to an interview", says when Claude runs what.

```sh
bun run recipe write <name>.decisions.json --id <yyyy-mm-dd-guest> [--trello <card url>] [--link <dropbox link>] [--guest-private]
bun run recipe words <id> [--recording <raw>] [--print]      # this computer's words (transcribes the raw once)
bun run recipe suggest <id> --why "<reason>" --cut 12:40-12:52 | --reel <slug> --replace 2 --phrase "<first words>" --until "<last words>" | --fix Marlo=Marlowe | --note "<text>"
bun run recipe suggestions <id>                              # every suggestion, from every branch on GitHub
bun run recipe accept <id> <suggestion>... | reject <id> <suggestion> --why "<reason>"
bun run recipe render <id> [--recording <raw>] [--only edit|<reel>] [--with <suggestion>] [--exact] [--cut-only]
bun run recipe check                                         # is everything in sessions/ fine to be public
```

**What's in `sessions/<id>/`** (the repo is public, so only numbers, settings and file names):

- `recording.json`: the raw recording's name, size, fingerprint (sha256 of its size and its
  first and last 16 MiB), length, frame rate and frame size, and the Trello card if known;
- `edit.json`: `sesh-recipe export` of the edit's decisions (`sesh_edit/recipe.py`): the keep
  segments, the A/V offset, the take start, inserts and title cards, the intro, the mix,
  caption fixes, the caption style, a fingerprint of the transcript the captions were made
  from, the commit and intro that last rendered it, and the cold open if there is one (its
  highlights in raw time, topics, hand-given chapter points, censored bleep words; see "Cold
  open"). No caption words, no review list, no pre-take text, no cut contexts, no paths;
- `reels/<slug>.json`: a reel's definition (make-reel's, see above) with its spans and word
  fixes in raw time, and the clean cut its crops are measured in (sesh-edit's own, or an
  upscale: method and size);
- `suggestions/<s>.json`: one per suggestion, never changed after it's made: who, when, the
  change in plain words (`what`) and why, and the change itself, exactly (`change`, raw
  times); `base` names the version of the edit its edit times refer to;
- `reviewed.json`: Dean's verdict on each suggestion, accepted or rejected (with why);
- `private/` (gitignored, per computer): `transcript.json` (sesh-edit's cached transcript),
  `private.json` (where the raw is on this computer, the Dropbox link, a guest's name that
  isn't public yet, where inserted clips are).

**Times.** Every time in a recipe is **raw**: seconds into the raw recording's picture. A
change to one part of the edit never moves another part or a reel. An insert or title card
is anchored to the start of the keep segment it plays before (`before_raw`), so it stays put
when a part was moved to the front or a cut took that start away. **Clean** time is the
clean cut's (the keep segments in order, inserts between: what make-reel's spans use), and
**edit** time is the finished edit's, clean + `edit_offset_s` (the intro runs alone first;
3.92 s for Fuse-Drums at 25 fps). Teammates give edit times or words; `recipe suggest`
turns both into raw time through the edit's timeline (`scripts/recipe/recipe.ts`), never by
adding an offset, and keeps every edge out of the words (inside a word it moves to the
nearer end, in a pause at least 0.12 s from the words). The timeline is the one people
watched: after an accepted cut, `edit.json` keeps the last render's timeline in
`as_rendered` until the recipe is rendered again, and edit times are read against that.
Words that come up more than once need `--near`; a caption fix is one word for one word.

**The words** come from the raw on each computer: `sesh-recipe decisions` builds the full
decisions file (into `out/sessions/<id>/`, with the caption words) from the recipe and the
transcript, transcribing the raw first when this computer has none (`private/transcript.json`
then keeps it). It places the words exactly as `build_plan` did (`plan.caption_words`), so
the same transcript gives the same captions; another computer's transcript may differ in a
word or a timing, and the render says so. Finding words doesn't need an inserted clip or a
custom intro on the computer (`--words-only`); a render does. A plain cut never starts a
transcription: without the words its edges are moved into pauses when Dean accepts it.

**Writing the recipe** (Dean, after an edit or reel render): `recipe write` takes the edit's
decisions, finds the raw (the decisions' own path, `--recording`, or by name in the usual
folders), the transcript next to the edit and every reel definition next to it (or in its
`reel/` folder) made from it, checks that nothing private would be committed (the guard
below, with the transcript's words), then writes `sessions/<id>/` and `private/`. It
refreshes an existing recipe of the same recording, keeping its suggestions, verdicts and
reels, but refuses one that would drop changes from accepted suggestions (a re-edit made
without them: render from the recipe and write from that, or `--replace-accepted`) and one
from a preview render (decisions rebuilt from a recipe that aren't the recipe).
`--guest-private` keeps the guest's name (the reels' `artist`) in `private/` only, from then
on; the id and the raw file's name should then not hold the name either.

**Suggestions and verdicts.** A teammate's branch only ever adds a suggestion file, so no two
teammates' changes collide. `recipe suggestions` reads them from this checkout and every
branch on GitHub (`git fetch`, then each `origin/*` branch), with the open pull request if
`gh` knows it. `recipe accept` applies each change in order to `edit.json` / `reels/`
(refusing, and changing nothing, when one no longer fits: the bit was cut already, someone
else swapped that clip), copies the suggestion file in and records the verdict; `reject`
records the verdict only. A cut by edit time made without the raw (no words to find the
pauses) gets its edges moved into pauses when accepted on a computer that has the words. A
change resets that part's `rendered` stamp.

**Rendering** (`recipe render`):

1. finds the raw (`--recording`, where it was last time, or by name in `~/Movies/waterhouse/in`,
   `Videos/sesh-in`, `Downloads`, `Desktop`) and checks it: fingerprint, size, length, frame
   rate and frame size;
2. checks the code against the commit that last rendered each part (sesh-edit's code for the
   edit, the rest for a reel; docs, tests, `sessions/` and the suggestion commands never
   count), and this computer's intro against the one the edit was last rendered with (it's
   built per computer). A difference is a warning; `--exact` refuses and names the commit to
   render from (`git worktree add ../recipe-<sha> <sha>`, `bun install` and `cd longform &&
   uv sync` there). A reel cut from an x4plus upscale needs `--x4plus` (hours: GPU box);
3. builds the decisions (`sesh-recipe decisions`), then `sesh-edit <raw> --from-decisions`
   renders the edit and its clean cut into `out/sessions/<id>/`;
4. redoes each upscale a reel's clean cut was (`sesh-upscale`), checks its size against the
   recipe's, and renders every reel (make-reel; `--cut-only` stops before Remotion).

`--with <suggestion>` previews suggestions that aren't accepted yet; nothing in `sessions/`
changes. A recipe rendered as it is, from saved code, records which code rendered it when it
didn't say yet. Same raw, same recipe, same code and the same transcript give the same clean
cut and edit (frame count, length and captions; tested on a synthetic recording).

**Nothing private in git.** `scripts/no-tracked-private.test.ts` checks every tracked file
under `sessions/`: only the files above, only their known fields, no link but a Trello card,
no path, no quote (three or more words in quote marks), no long text. `recipe write`,
`suggest` and `check` run the same check with the interview's transcript on that computer,
and also refuse five words in a row from it. That last check needs the words: on a
computer without them (a teammate without the raw) and in the test, a quote without quote
marks can't be told from a teammate's own words, so it's best effort; the agent rules say
never to quote.

**If the repo goes private,** the transcript can be committed too, and then no teammate
needs the raw to find words: in `.gitignore` un-ignore `sessions/*/private/transcript.json`,
drop its line in `scripts/no-tracked-private.test.ts` and allow it in `TRACKED_SESSION_FILE`
(`scripts/recipe/recipe.ts`). The Dropbox link can move into `recording.json` (allow a
`link` field and Dropbox links there). `private.json` stays per computer either way: it
holds paths on that computer.

## Machines & getting videos in (Dropbox → GPU box)

Heavy work (transcription, the x4plus upscale) runs on the **GPU box**, the Windows 10 PC
in the studio (RTX 3070). An Apple Silicon Mac runs everything too (MPS), just slower for
the upscale. Access to the GPU box is arranged by Dean; on it, PowerShell chains commands
with `;`, never `&`.

GPU box layout:

| path | what |
|---|---|
| `C:\Users\<you>\git\waterhouse\waterhouse-video` | this repo (`main`); the tool is in `longform\` |
| `C:\Users\<you>\Videos\sesh-in\` | **inbox**: source videos |
| `C:\Users\<you>\Videos\sesh-out\` | **outbox**: edits, decisions, upscales |
| `C:\Users\<you>\tools\realesrgan\` | Real-ESRGAN ncnn-vulkan (Windows build, v0.2.5.0). User env `SESH_REALESRGAN` points here |

ffmpeg, uv, git and the `claude` CLI are on the user PATH. On Windows `uv sync` installs
the CUDA build of torch (`[tool.uv.sources]` in `pyproject.toml`, cu124 wheels; macOS and
Linux keep PyPI's torch), and transcription runs on the RTX 3070 in fp16. On a 2:42 test
clip the speech model loaded in ~5 s (~20 s cold), transcribed in 7 s and aligned in 2 s:
roughly 3 s of GPU time per minute of interview. Check with
`uv run python -c "import torch; print(torch.cuda.is_available())"`; sesh-edit logs
`asr on cuda (float16)`. Upscaling uses the GPU through Vulkan.

Remotion needs Node 22 and the box's system Node is v14. Before `bun run render:intro`, put
the portable one first on PATH in that PowerShell window:

```powershell
$env:PATH = "C:\Users\<you>\tools\node-v22.23.5-win-x64;C:\Users\<you>\.bun\bin;" + $env:PATH
```

### Download from a Dropbox share link

Change `dl=0` to `dl=1` and keep the `rlkey=` parameter (newer `/scl/fi/` links need it).
`st=` can be dropped. On the GPU box (Windows ships `curl.exe`):

```powershell
New-Item -ItemType Directory -Force C:\Users\<you>\Videos\sesh-in | Out-Null
curl.exe -L -o "C:\Users\<you>\Videos\sesh-in\<name>.mp4" "https://www.dropbox.com/scl/fi/<id>/<name>.mp4?rlkey=<key>&dl=1"
```

On Mac/Linux it's the same `curl -L -o … "…&dl=1"`.

- A **folder** link downloads as one `.zip`: `Expand-Archive <zip> <dir>`.
- Check the size afterwards. A few-KB file is an HTML error page (bad or expired link,
  or a missing `rlkey`).
- A share link is readable by anyone who has it. Expire or delete it after the pull.
- Disk: C: had ~76 GB free on 2026-11-04. x4plus works in chunks (~4 GB of PNGs at a time),
  but don't run several upscales at once.

### A batch of interviews: `sesh-batch`

`sesh-batch` runs a list of share links through download → `sesh-edit --review` → approval →
render → a small preview, one job after another, and remembers where each job got to. The
manifest is a JSON file **outside the repo**: it holds share links. (`batch*.json`,
`*.batch.json` and `*.status.json` are gitignored, and `scripts/no-tracked-private.test.ts`
fails if a manifest or a real share link is committed.) E.g. `C:\Users\<you>\Videos\week47.batch.json`:

```json
{"jobs": [
  {"name": "oscar", "url": "https://www.dropbox.com/scl/fi/<id>/oscar.mp4?rlkey=<key>&dl=0"},
  {"name": "mira",  "url": "https://www.dropbox.com/scl/fi/<id>/mira.mov?rlkey=<key>&dl=0",
   "args": ["--cut", "20:03-20:29", "--replace", "Waterhose=Waterhouse"], "upscale": true}
]}
```

```powershell
$m = "C:\Users\<you>\Videos\week47.batch.json"
uv run sesh-batch $m                          # download + plan every job; render the approved ones
uv run sesh-batch $m --approve oscar          # after reading oscar.review.txt (or --approve all)
uv run sesh-batch $m --yes                    # no review stop: plan and render straight through
uv run sesh-batch $m --approve-upscale mira   # after watching mira.upscale-compare.mp4
uv run sesh-batch $m --status                 # where every job is
```

| job key | default | |
|---|---|---|
| `name` | required | file name for everything the job writes (letters, digits, `.` `_` `-`) |
| `url` | required | Dropbox share link (`dl=0` becomes `dl=1`, `rlkey=` is kept), any http(s) link, or a local path |
| `args` | `[]` | extra `sesh-edit` flags: `--cut`, `--replace`, `--move-to-front`, `--title-card`, `--av-offset`, ... |
| `highlights` | none | the ["Cold open"](#cold-open): up to 2 `{"range": "12:04.2-12:12.6", "topic": "...", "chapter": "11:30"}` (input times; `chapter` optional) |
| `approved` | false | render without stopping for review |
| `upscale` | off | `true`/`"x4plus"` or `"lanczos"`: after the preview, make a comparison sample and stop. The full upscale only starts after `--approve-upscale NAME`; there is no manifest key to skip that stop |
| `sample_start` / `sample_duration` | 25% in / 25 s | where the sample comes from, in clean-cut time: seconds or `"mm:ss"`. x4plus takes ~1 s per frame on the 3070, so 25 s is ~10 min |

Top-level `in_dir` / `out_dir` override `~\Videos\sesh-in` / `~\Videos\sesh-out`
(`~/Movies/waterhouse/in` / `out` on a Mac).

What each job writes into `out_dir`:

| file | |
|---|---|
| `<name>.review.txt` | the plan and review list from `sesh-edit --review`: read it before approving |
| `<name>.edited.mp4`, `.edited.srt`, `.decisions.json`, `.clean.mp4` | as from sesh-edit: Fuse-Drums intro, no outro, captions burned in. Rendered from the reviewed decisions (`--from-decisions`), so it is exactly the plan that was approved |
| `<name>.preview.mp4` | the edit at 360p, mono audio, ~180 kbit/s (~1.3 MB per minute): for checking timing and sound |
| `<name>.upscale-compare.mp4` | only with `upscale`: the sample side by side (centre half of the frame), the original scaled up plainly on the left, the upscale on the right |
| `<name>.edited.1080p.mp4` | only after `--approve-upscale`: `sesh-upscale` + `sesh-overlay` |
| `<name>.log` | everything the tools printed |

State is in `<manifest>.status.json` beside the manifest: `queued`, `downloading`, `planning`,
`awaiting-review`, `rendering`, `previewing`, `upscale-sample`, `awaiting-upscale-approval`,
`upscaling`, `done` or `failed` (with the error). Re-running the manifest skips finished
work: a download from the same link that is there and readable, a plan made with the same
link and `args`, a render of that plan. A failed job is recorded and the others carry on;
re-run to retry it (a broken-off download resumes where the server allows). Changing a job's
`args` re-plans it (cached transcript, ~40 s) and waits for a new approval. Correcting its
`url` deletes the old download (and any partial one: `<name>.source` in `in_dir` records
which link a file came from), downloads again and re-plans. Changing `upscale` makes a new
sample, and a full upscale whose cut or method changed starts from scratch instead of
resuming the old frames. `--yes` never approves an upscale. `--cleanup` deletes each job's
`.work/` cache after its preview (and the clean cut, unless the job is upscaled): saves disk,
but a later re-plan transcribes again. `--only NAME` runs one job.

One run at a time works on a manifest: it holds `<manifest>.lock` (its pid). While it runs,
`--approve` / `--approve-upscale` from a second window only record the approval and exit; the
running batch picks it up before it finishes. Any other second run is refused. A lock left
by a crashed or closed run is taken over automatically. `--status` always works.

Run it from a session that stays open (a T3 thread on the GPU box, or a held-open ssh): a
detached `Start-Process` over ssh dies. Pull previews to the Mac with
`scp <gpu-box>:Videos/sesh-out/<name>.preview.mp4 ~/Movies/waterhouse/out/`.

### Full run on the GPU box (trim → upscale → caption)

```powershell
cd C:\Users\<you>\git\waterhouse\waterhouse-video\longform
$in  = "C:\Users\<you>\Videos\sesh-in\<name>.mp4"
$out = "C:\Users\<you>\Videos\sesh-out\<name>"
uv run sesh-edit $in -o "$out.edited.mp4"                     # trim + 360p preview + <name>.clean.mp4 + decisions.json
uv run sesh-upscale "$out.clean.mp4" -o "$out.clean.1080p.mp4" --method x4plus --tile 512 --jobs 1:1:2
uv run sesh-overlay "$out.decisions.json" "$out.clean.1080p.mp4" -o "$out.edited.1080p.mp4"
```

x4plus takes hours. Re-run the same `sesh-upscale` command to resume, and check progress
with `uv run sesh-upscale --status "$out.clean.1080p.mp4.upscale-work"`. Long jobs need a
Windows session that stays logged in; don't start one from a laptop that will sleep.

## Pipeline

1. **Transcribe, keeping fillers.** Standard Whisper drops "um/uh". On a test clip,
   mlx-whisper (even with a filler-laden prompt) found 2 fillers where
   [CrisperWhisper](https://huggingface.co/nyrahealth/CrisperWhisper), a verbatim Whisper
   large-v3 fine-tune, found 19. So CrisperWhisper is used, on MPS. Audio is split at the
   quietest points into ≤28s chunks and decoded in batches (text only). Chunks that look
   like a hallucination loop (gzip ratio > 2.4, or 8+ identical words in a row) are
   re-decoded with beam search, then split if still looping. Word timings come from
   **wav2vec2 CTC forced alignment**: our own Viterbi, the same algorithm as
   torchaudio/WhisperX, at 20ms resolution with real gaps between words. Numbers are
   spelled out for alignment. 21 min takes about 1m45s.
2. **Cut fillers** (deterministic list: `um umm uh uhh uhm ehm eh euh erm hmm hm`;
   CrisperWhisper writes them as `[UM]`/`[UH]`). CTC gives fillers tiny (40-80ms) and
   sometimes misplaced spans. So when the transcript says a gap between two kept words
   holds only fillers, **all voiced audio in that gap** (20ms level > noise floor + 5 dB)
   is treated as the filler. The gap then keeps its natural pause, capped at 0.2s if
   longer than 0.6s. Safety: if that voiced audio is longer than 1.2s (+0.5s per extra
   filler), or 6 dB louder than the neighbouring words, the ASR probably missed real words
   or a laugh. Then nothing is cut and the spot goes on the review list
   (`filler_not_cut`).
3. **Pre-take chatter.** The LLM reads a compact timestamped transcript and returns where
   the real take starts. Everything before it is cut. A proposed start later than
   max(120s, 25% of the file) is never auto-cut, only flagged. This matters because
   intros are sometimes recorded at the end. In the same call the LLM produces the
   **review list**: restarts, bad takes, production chatter, out-of-order intros. These
   are never auto-cut.
4. **Tighten silences.** Any gap > 0.6s between kept words becomes 0.2s, but only if
   ffmpeg `silencedetect` confirms ≥70% of it is silent. The threshold adapts to the
   room: 10th-percentile level + 10 dB, measured on the same mono mix silencedetect runs
   on. Gaps holding untranscribed sound (crosstalk, laughs, missed words) keep that sound;
   only the confirmed dead-air stretches inside them are tightened. Every cut point snaps
   to the quietest millisecond within ±25ms and gets a **10ms fade out/in**.
5. **A/V lag.** *Primary (MediaPipe):* heads are located with a tiled scan of upscaled
   crops (faces in these wide shots are ~40px). FaceLandmarker then measures mouth
   openness around every b/p-initial word (lips close, then release at the burst). Mouth
   openness and the audio RMS envelope are each averaged across ~180 such events (±0.8s,
   10ms grid; sub-frame jitter between events gives better-than-frame resolution). The
   two averages are cross-correlated over ±400ms. The result is an offset, plus a
   confidence from bootstrap spread and peak r. Plain continuous cross-correlation was
   tried first and gave noise on this footage, because two speakers share one envelope
   and mics cover mouths. *Secondary (LLM):* a contact sheet of mouth crops around 6
   plosives, with the frame implied by the offset outlined in blue, goes to `claude -p`
   for a sanity verdict. Both results are saved; only the MediaPipe offset is applied, and
   only if confidence ≥ 0.3. The audio is shifted before any cutting, and all cut
   decisions are made in video time.
6. **Captions**: Inter Bold (OFL, bundled), single line of ≤7 words (breaks at sentence
   ends, long pauses, or 88% width), centred 84.5% down, 68px at 1080p (calibrated
   against the text width of reference frames, which are not in git: the repo is
   public), scaled by frame height, soft drop shadow, no
   outline. Spoken words are white; the current word is white on a rounded `#00AEFF` box;
   upcoming words are 50% white. Rendered with Pillow; each (line, word) state is cached.
7. **Audio finishing** (default; `--keep-stereo` turns it off). Each RODE mic is recorded
   to its own channel, so as-is each voice plays in one ear. The two channels are
   level-matched (median speech level of each mic while it leads), then summed to an
   identical L/R (centred) track. Each mic also picks up the other speaker ~16 dB down
   and ~2.4 ms late, so a straight sum comb-filters ("phasey" sound; measured 2.4 dB
   spectral ripple on one voice). To avoid that, the channel that is >3 dB quieter is
   ducked by up to 15 dB (fast open, 200ms close), which brings the ripple to 0.9 dB. Both
   stay open when both people talk. Loudness: gentle speech compression (3:1 above
   -28 dBFS), one linear gain to -14 LUFS, and a 4x-oversampled limiter at -1.3 dBFS. The
   gain is corrected once for the limiter, then the result is re-measured. ffmpeg's
   loudnorm alone falls back to its dynamic AGC here, because speech peaks sit ~24 dB
   above its loudness. This step takes 2-6 min.
8. **Render**: audio is cut sample-accurately in numpy. Video frames are resampled
   through the cut time-map: output frame *n* shows source frame
   `round(to_src(n/fps)·fps)`, so A/V never drifts across hundreds of cuts. Captions are
   alpha-blended in, then piped to a single ffmpeg encode (libx264 crf 18 + aac 192k).

## Tunables

All in `src/sesh_edit/plan.py` (`Params`) and `src/sesh_edit/captions.py` (`Style`).
They are echoed into every `decisions.json`:

- `fillers`, `silence_max` 0.6, `silence_target` 0.2, `silence_cover` 0.7,
  `silence_margin_db` 10, `pretake_pad` 0.25s, `snap_window` 25ms, `fade_ms` 10
- filler safety: `filler_expand_margin_db` 5 ("voiced" threshold over the noise floor),
  `filler_max` 1.2s (+`filler_max_extra` 0.5s/filler), `filler_loud_over_words_db` 6
- captions: `font_px_1080` 68, `center_y` 0.845, `max_words` 7, `max_width` 0.88,
  `box_color` #00AEFF, `upcoming_alpha` 0.5, `shadow_alpha` 0.6
- A/V: apply threshold `min_conf` 0.3 (`cli.py`); `MAX_LAG` 0.4s and `EVENT_HALF` 0.8s
  (`avsync.py`)

## Known limits

- Filler recall is bounded by the ASR. Re-transcribing an edited 4-minute slice found
  about 10 fillers left: most were never in the source transcript, a few were flagged and
  deliberately left in, and one was swallowed into a neighbouring word's span.
- ASR sometimes skips quiet or overlapping speech. Those words are missing from the
  captions, but the audio is never cut (see `skipped_gaps` in decisions.json).
- The LLM steps are not deterministic. Their replies are cached in the work dir, so a
  re-run gives the same plan. Delete `<name>.work/llm_*.json` to ask again.
