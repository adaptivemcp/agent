/**
 * Release notes, derived from the commits since the last tag.
 *
 * The grouping is a decision, not an action, so it lives here and is checked by a test — the
 * script that prints it runs git and exits. Two callers use it: the local two-phase release
 * (`prepare` stores the notes, `publish` tags with them) and the tag-triggered workflow
 * (`notes --version`, then `gh release create --notes-file`). Keeping one implementation is
 * what stops those two paths from describing a release differently.
 */

/** Conventional-commit types that get their own section. Everything else goes to `Other`. */
const TYPES = /^(feat|fix|docs|test|chore|refactor|perf|build|ci)(\([^)]*\))?!?:\s*(.+)$/;

export interface NoteGroups {
  features: string[];
  fixes: string[];
  other: string[];
}

/**
 * Group commit subjects into the three sections, newest last.
 *
 * `release:` commits are dropped: the version bump is the release's own bookkeeping, and
 * listing it would make every set of notes describe itself. Subjects are reversed because
 * `git log` is newest-first and notes read oldest-first.
 */
export function groupSubjects(subjects: readonly string[]): NoteGroups {
  const groups: NoteGroups = { features: [], fixes: [], other: [] };
  const ordered = [...subjects]
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^release:/i.test(line))
    .reverse();

  for (const subject of ordered) {
    const match = TYPES.exec(subject);
    if (!match) {
      groups.other.push(subject);
      continue;
    }
    const [, type, , text = ""] = match;
    const line = text.charAt(0).toUpperCase() + text.slice(1);
    if (type === "feat") groups.features.push(line);
    else if (type === "fix") groups.fixes.push(line);
    else groups.other.push(line);
  }
  return groups;
}

export interface NotesInput {
  version: string;
  /** The tag this release is measured against, when there is one. */
  previous?: string;
  /** Commit subjects, newest first, exactly as `git log --pretty=%s` returns them. */
  subjects: readonly string[];
  packageName: string;
  repo: string;
}

/** The markdown the tag message, the GitHub Release and `.release/notes-*.md` all carry. */
export function releaseNotes(input: NotesInput): string {
  const { features, fixes, other } = groupSubjects(input.subjects);
  const sections: string[] = [`${input.packageName} ${input.version}`, ""];

  if (features.length > 0) sections.push("Features", ...features.map((l) => `- ${l}`), "");
  if (fixes.length > 0) sections.push("Fixes", ...fixes.map((l) => `- ${l}`), "");
  if (other.length > 0) sections.push("Other", ...other.map((l) => `- ${l}`), "");
  if (input.previous) {
    sections.push(
      `Full diff: https://github.com/${input.repo}/compare/${input.previous}...v${input.version}`,
    );
  }
  return `${sections.join("\n").trimEnd()}\n`;
}

/**
 * Whether the notes carry any entry.
 *
 * An empty body is almost always a symptom, not a release with nothing in it: a shallow
 * checkout hands `git log` one commit (the release commit, which is filtered out), so the
 * generator produces the heading and nothing else. The caller warns on this instead of
 * publishing and opening a Release that says only its own name.
 */
export function hasEntries(notes: string): boolean {
  return /^- /m.test(notes);
}
