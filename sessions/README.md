# sessions/

One folder per edited Waterhouse Sessions interview: its **recipe**, everything
that turns the raw recording into Dean's edit and its reels, without the
interview's words (this repo is public). Made by `bun run recipe write` after
Dean's render; changed only through suggestions that Dean accepts.

```
sessions/<yyyy-mm-dd-guest>/
  recording.json        the raw recording: name, size, fingerprint, length, frame rate and size, Trello card
  edit.json             the edit: keep segments, A/V offset, inserts, intro, mix, caption fixes and style
  reels/<slug>.json     one per reel: its clips, crops, titles
  suggestions/<s>.json  one per suggestion from the team: who, what, why, and the exact change
  reviewed.json         Dean's verdicts: accepted or rejected
  private/              never in git: the transcript, the Dropbox link, where the raw is on this computer
```

Every time in these files is **raw** time: seconds into the raw recording's
picture. The clean cut and the finished edit (intro first) are worked out from
it; the files say so in `_times`.

Nothing here may quote the interview, link to Dropbox or name a path on
someone's computer: `bun run recipe check`, and `bun run test` checks every
tracked file here. If the repo ever goes private, the transcript can be
committed too: see [longform/README.md, "An interview's recipe"](../longform/README.md#an-interviews-recipe-sessions).

Teammates: just tell Claude what you'd change ([GETTING-STARTED.md, section 7](../GETTING-STARTED.md#7-suggesting-a-change-to-an-interview)).
