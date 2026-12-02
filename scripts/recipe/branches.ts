/**
 * The team's suggestions for an interview, from everywhere they can be (#64): this
 * checkout, the shared version (main) and every branch on GitHub, open pull request or
 * not. A suggestion is one file that never changes after it's made, so the same file on
 * several branches is the same suggestion; Dean's verdicts are in reviewed.json.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT } from "../template-media";
import { git } from "./pin";
import { fileProblems, readReviewed, sessionDir, type Suggestion, type Verdict } from "./recipe";

export type Found = {
  file: string;
  sug: Suggestion;
  /** Where it was found: "here", "main", or a branch name. */
  where: string[];
  pr?: { number: number; url: string };
  verdict?: Verdict;
  /** It differs between branches (someone changed it after making it): the first one listed is used. */
  differs?: boolean;
};

/** Every branch on GitHub (origin), "main" first. */
export function remoteBranches(root = ROOT): string[] {
  const refs = git(["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"], root);
  if (!refs.ok) return [];
  const names = refs.out
    .split("\n")
    .filter((r) => r && r !== "origin" && r !== "origin/HEAD")
    .map((r) => r.replace(/^origin\//, ""));
  return [...names.filter((n) => n === "main"), ...names.filter((n) => n !== "main")];
}

/** Open pull requests by branch, when gh can tell (not for a stand-in origin). */
function openPrs(root: string): Map<string, { number: number; url: string }> {
  const out = new Map<string, { number: number; url: string }>();
  if (!Bun.which("gh")) return out;
  const res = spawnSync("gh", ["pr", "list", "--state", "open", "--limit", "200", "--json", "number,url,headRefName"], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (res.status !== 0) return out;
  try {
    for (const p of JSON.parse(res.stdout) as { number: number; url: string; headRefName: string }[]) out.set(p.headRefName, { number: p.number, url: p.url });
  } catch {
    // no PR info
  }
  return out;
}

export function gather(id: string, opts: { root?: string; fetch?: boolean } = {}): { found: Found[]; skipped: string[] } {
  const root = opts.root ?? ROOT;
  if (opts.fetch !== false) git(["fetch", "origin", "--prune", "--quiet"], root);
  const rel = `sessions/${id}/suggestions`;
  const byFile = new Map<string, Found>();
  const skipped: string[] = [];
  const add = (where: string, file: string, content: string) => {
    const path = `${rel}/${file}`;
    const problems = fileProblems(path, content);
    if (problems.length) return void skipped.push(`${file} on ${where}: ${problems[0]}`);
    const sug = JSON.parse(content) as Suggestion;
    const f = byFile.get(file);
    if (!f) byFile.set(file, { file, sug, where: [where] });
    else {
      f.where.push(where);
      if (JSON.stringify(f.sug) !== JSON.stringify(sug)) f.differs = true;
    }
  };

  const dir = join(sessionDir(id, root), "suggestions");
  if (existsSync(dir)) {
    const ls = git(["ls-files", "--others", "--cached", "--exclude-standard", "--", rel], root);
    const names = ls.ok && ls.out ? ls.out.split("\n").map((p) => p.split("/").pop()!) : [];
    for (const n of names) if (n.endsWith(".json") && existsSync(join(dir, n))) add("here", n, readFileSync(join(dir, n), "utf8"));
  }
  for (const branch of remoteBranches(root)) {
    const ls = git(["ls-tree", "--name-only", `origin/${branch}`, "--", `${rel}/`], root);
    if (!ls.ok || !ls.out) continue;
    for (const p of ls.out.split("\n")) {
      const n = p.split("/").pop()!;
      if (!n.endsWith(".json")) continue;
      const show = git(["show", `origin/${branch}:${p}`], root);
      if (show.ok) add(branch, n, show.out);
    }
  }

  const prs = openPrs(root);
  const verdicts = readReviewed(id, root);
  const found = [...byFile.values()].sort((a, b) => a.sug.on.localeCompare(b.sug.on) || a.file.localeCompare(b.file));
  for (const f of found) {
    f.verdict = verdicts[f.sug.id];
    const pr = f.where.map((w) => prs.get(w)).find(Boolean);
    if (pr) f.pr = pr;
  }
  return { found, skipped };
}
