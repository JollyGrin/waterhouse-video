/**
 * `bun run recipe <command>`: interviews' recipes, the team's suggestions, renders (#64).
 * Claude runs these; nobody needs to type them. AGENTS.md, "Suggesting a change to an
 * interview", says when to run which.
 *
 *   list                                  every interview with a recipe, its reels' clips in edit time
 *   which <raw file>                      which interview a downloaded raw recording is (by fingerprint)
 *   write <name>.decisions.json [--id <id>] [--recording <raw>] [--trello <url>] [--link <dropbox>] [--guest-private] [--replace-accepted]
 *                                         write or refresh sessions/<id>/ after a render (Dean)
 *   words <id> [--recording <raw>] [--print]
 *                                         get the words ready on this computer (transcribes the raw once);
 *                                         --print shows them with their edit times (private: never paste them anywhere)
 *   find <id> "<words>" [--near <edit time>]
 *                                         where words are, in edit and raw time
 *   suggest <id> --why "<reason>" [--by <name>] [--recording <raw>] [--dry-run] and one of:
 *       --cut <edit from>-<edit to>
 *       --reel <slug> (--replace <clip> | --add) (--edit <from>-<to> | --phrase "<first words>" [--until "<last words>"] [--near <edit time>]) [--shot <name>]
 *       --reel <slug> --remove <clip>
 *       --fix <wrong>=<right> [--at <edit time>]
 *       --note "<what, in plain words>"
 *   suggestions <id> [--no-fetch]         every suggestion, from every branch: open, accepted, rejected
 *   accept <id> <suggestion>... [--recording <raw>] [--no-fetch]
 *   reject <id> <suggestion>... [--why "<reason>"] [--no-fetch]
 *   render <id> [--recording <raw>] [--only edit|<reel>,...] [--with <suggestion>,...] [--exact] [--cut-only] [--x4plus]
 *   check [<id>...]                       is everything in sessions/ fine to be public
 *
 * Times: edit times are what people see in the finished edit (m:ss or m:ss.s).
 */

import { basename, resolve } from "node:path";
import { gather } from "./branches";
import { fingerprint } from "./pin";
import { renderSession } from "./render";
import {
  cleanToEdit,
  clock,
  editSpan,
  editToClean,
  keptWords,
  listSessions,
  parseClock,
  parseRange,
  phraseSpan,
  rawToClean,
  readSession,
  readSuggestions,
  sessionProblems,
  timeline,
  transcriptWords,
} from "./recipe";
import { decide, effect, line, suggest, wordsFor } from "./suggest";
import { writeRecipe } from "./write";

const FLAGS = new Set(["--add", "--dry-run", "--exact", "--cut-only", "--no-fetch", "--guest-private", "--print", "--replace-accepted", "--x4plus"]);

function parse(argv: string[]) {
  const pos: string[] = [];
  const opt: Record<string, string> = {};
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (FLAGS.has(a)) flags.add(a);
    else if (a.startsWith("--")) {
      if (argv[i + 1] === undefined) throw new Error(`${a} needs a value`);
      opt[a.slice(2)] = argv[++i];
    } else pos.push(a);
  }
  return { pos, opt, flags };
}

function need(pos: string[], n: number, usage: string) {
  if (pos.length < n) throw new Error(`usage: bun run recipe ${usage}`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, opt, flags } = parse(rest);
  const fetch = !flags.has("--no-fetch");
  const known = (o: string[]) => {
    const bad = Object.keys(opt).filter((k) => !o.includes(k));
    if (bad.length) throw new Error(`unknown option --${bad[0]}`);
  };

  switch (cmd) {
    case "list": {
      const ids = listSessions();
      if (!ids.length) return console.log("No interview has a recipe yet.");
      for (const id of ids) {
        const s = readSession(id);
        const len = cleanToEdit(s.edit, timeline(s.edit).total);
        console.log(`${id}: raw ${s.recording.name} (${clock(s.recording.duration)}), edit ${clock(len)}, ${readSuggestions(id).length} suggestion file(s) here`);
        if (s.edit.as_rendered) console.log("  (accepted changes since the last render: times below are of the recipe as it is now)");
        for (const r of Object.values(s.reels)) {
          console.log(`  reel ${r.slug}: "${r.title}"`);
          r.spans.forEach((sp, i) => console.log(`    clip ${i + 1}: ${editSpan(s, sp.raw)}${sp.shot ? ` (${sp.shot})` : ""}`));
        }
      }
      return;
    }

    case "which": {
      need(pos, 1, "which <raw file>");
      const fp = fingerprint(resolve(pos[0]));
      const hit = listSessions().find((id) => readSession(id).recording.fingerprint === fp);
      return console.log(hit ? `${basename(pos[0])} is the raw recording of "${hit}".` : `${basename(pos[0])} isn't the raw recording of any interview with a recipe.`);
    }

    case "write": {
      need(pos, 1, "write <name>.decisions.json [--id <id>] [--recording <raw>] [--trello <url>] [--link <dropbox url>] [--guest-private] [--replace-accepted]");
      known(["id", "recording", "trello", "link"]);
      const r = writeRecipe({
        decisions: pos[0],
        id: opt.id,
        recording: opt.recording,
        trello: opt.trello,
        link: opt.link,
        guestPrivate: flags.has("--guest-private"),
        replace: flags.has("--replace-accepted"),
      });
      console.log(`Wrote the recipe of "${r.id}": ${r.dir}`);
      console.log(`  edit ${clock(cleanToEdit(r.session.edit, timeline(r.session.edit).total))}; reels: ${Object.keys(r.session.reels).join(", ") || "none"}`);
      for (const n of r.notes) console.log(`  Note: ${n}`);
      return;
    }

    case "words": {
      need(pos, 1, "words <id> [--recording <raw>] [--print]");
      known(["recording"]);
      const s = readSession(pos[0]);
      const words = wordsFor(s, { recording: opt.recording, need: true });
      if (!words) throw new Error("no words");
      const kept = keptWords(timeline(s.edit), words);
      console.log(`The words of "${s.id}" are ready on this computer (${kept.length} in the edit). Private: never put them in a file, a suggestion or a message.`);
      if (flags.has("--print")) {
        const tm = timeline(s.edit);
        let lineStart = -1;
        let buf: string[] = [];
        const flush = () => buf.length && console.log(`${clock(cleanToEdit(s.edit, lineStart))}  ${buf.join(" ")}`);
        for (const w of kept) {
          const c = rawToClean(tm, w.start, "start")!;
          if (buf.length && (buf.length >= 14 || /[.?!]$/.test(buf[buf.length - 1]))) (flush(), (buf = []));
          if (!buf.length) lineStart = c;
          buf.push(w.word);
        }
        flush();
      }
      return;
    }

    case "find": {
      need(pos, 2, 'find <id> "<words>" [--near <edit time>] [--recording <raw>]');
      known(["near", "recording"]);
      const s = readSession(pos[0]);
      const words = wordsFor(s, { recording: opt.recording, need: true })!;
      const tm = timeline(s.edit);
      const kept = keptWords(tm, words);
      const near = opt.near ? rawFromEdit(s, parseClock(opt.near)) : undefined;
      const [a, b] = phraseSpan(kept, pos.slice(1).join(" "), undefined, near);
      const ca = rawToClean(tm, a, "start")!;
      const cb = rawToClean(tm, b, "end")!;
      return console.log(`edit ${clock(cleanToEdit(s.edit, ca))}–${clock(cleanToEdit(s.edit, cb))}   (raw ${a.toFixed(3)}–${b.toFixed(3)})`);
    }

    case "suggest": {
      need(pos, 1, "suggest <id> --why <reason> (--cut <from>-<to> | --reel <slug> ... | --fix <wrong>=<right> | --note <text>)");
      known(["why", "by", "recording", "cut", "reel", "replace", "remove", "edit", "phrase", "until", "near", "shot", "fix", "at", "note"]);
      if (!opt.why) throw new Error('say why, in the teammate\'s own words (paraphrased, no quotes from the interview): --why "..." (or --why "no reason given")');
      const { sug, file, effect: eff } = suggest({
        id: pos[0],
        by: opt.by,
        why: opt.why,
        recording: opt.recording,
        cut: opt.cut ? parseRange(opt.cut) : undefined,
        reel: opt.reel,
        replace: opt.replace ? Number(opt.replace) : undefined,
        remove: opt.remove ? Number(opt.remove) : undefined,
        add: flags.has("--add"),
        edit: opt.edit ? parseRange(opt.edit) : undefined,
        phrase: opt.phrase,
        until: opt.until,
        near: opt.near ? parseClock(opt.near) : undefined,
        shot: opt.shot,
        fix: opt.fix,
        at: opt.at ? parseClock(opt.at) : undefined,
        note: opt.note,
        dryRun: flags.has("--dry-run"),
      });
      console.log(`${flags.has("--dry-run") ? "Would save" : "Saved"} suggestion ${sug.id} by ${sug.by}:`);
      console.log(`  ${sug.what}. Why: ${sug.why}`);
      console.log(`  If Dean accepts it: ${eff}.`);
      if ("snapped" in sug.change && !sug.change.snapped) console.log("  (Without the raw recording here its edges are as given; Dean's computer moves them into pauses.)");
      if (!flags.has("--dry-run")) console.log(`  File: ${file}`);
      return;
    }

    case "suggestions": {
      need(pos, 1, "suggestions <id> [--no-fetch]");
      known([]);
      const s = readSession(pos[0]);
      const { found, skipped } = gather(s.id, { fetch });
      const open = found.filter((f) => !f.verdict);
      const acc = found.filter((f) => f.verdict?.status === "accepted");
      const rej = found.filter((f) => f.verdict?.status === "rejected");
      console.log(`Suggestions for "${s.id}": ${open.length} open, ${acc.length} accepted, ${rej.length} rejected.`);
      if (open.length) {
        console.log("\nOPEN");
        open.forEach((f, i) => console.log(`  ${line(f, i + 1)}`));
      }
      if (acc.length) console.log("\nACCEPTED"), acc.forEach((f) => console.log(`  ${line(f)} (accepted ${f.verdict!.on})`));
      if (rej.length) console.log("\nREJECTED"), rej.forEach((f) => console.log(`  ${line(f)} (rejected ${f.verdict!.on}${f.verdict!.why ? `: ${f.verdict!.why}` : ""})`));
      for (const k of skipped) console.log(`Skipped (not a valid suggestion): ${k}`);
      return;
    }

    case "accept":
    case "reject": {
      need(pos, 2, `${cmd} <id> <suggestion>...${cmd === "reject" ? ' [--why "<reason>"]' : " [--recording <raw>]"}`);
      known(cmd === "reject" ? ["why", "by"] : ["by", "recording"]);
      const before = readSession(pos[0]);
      const lines = decide(pos[0], pos.slice(1), cmd === "accept" ? "accepted" : "rejected", { why: opt.why, by: opt.by, fetch, recording: opt.recording });
      for (const l of lines) console.log(l);
      if (cmd === "accept") console.log(`Recipe: ${effect(before, readSession(pos[0]))}.`);
      return;
    }

    case "render": {
      need(pos, 1, "render <id> [--recording <raw>] [--only edit|<reel>,...] [--with <suggestion>,...] [--exact] [--cut-only] [--x4plus]");
      known(["recording", "only", "with"]);
      const withIds = (opt.with ?? "").split(",").filter(Boolean);
      const sugs = withIds.length ? gather(pos[0], { fetch }).found : [];
      const preview = withIds.map((w) => {
        const f = sugs.find((x) => x.sug.id === w);
        if (!f) throw new Error(`there's no suggestion "${w}"`);
        return f.sug;
      });
      const results = await renderSession({
        id: pos[0],
        recording: opt.recording,
        only: (opt.only ?? "").split(",").filter(Boolean),
        with: preview,
        exact: flags.has("--exact"),
        cutOnly: flags.has("--cut-only"),
        x4plus: flags.has("--x4plus"),
      });
      console.log(`\nDone.\n${results.join("\n")}`);
      return;
    }

    case "check": {
      const ids = pos.length ? pos : listSessions();
      const problems = ids.flatMap((id) => sessionProblems(id, undefined, transcriptWords(id)));
      if (problems.length) {
        console.log(`Not fine to be public:\n  ${problems.join("\n  ")}`);
        process.exit(1);
      }
      return console.log(`Fine to be public: ${ids.join(", ") || "(no interviews)"}`);
    }

    default:
      throw new Error("usage: bun run recipe list | which | write | words | find | suggest | suggestions | accept | reject | render | check (see scripts/recipe/cli.ts)");
  }
}

/** The raw time at an edit time (the start of what plays there). */
function rawFromEdit(s: ReturnType<typeof readSession>, t: number): number | undefined {
  const tm = timeline(s.edit);
  const c = Math.max(0, editToClean(s.edit, t));
  const i = tm.cum.findIndex((x, k) => k < tm.items.length && x <= c && c < tm.cum[k + 1]);
  const it = tm.items[i];
  return it && it.kind === "main" ? it.start + c - tm.cum[i] : undefined;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
