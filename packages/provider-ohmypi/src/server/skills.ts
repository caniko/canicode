import { matchInlineSkills } from "@t3tools/shared/inlineSkills";

// omp has no `$skill` syntax; it loads skills through `/skill:<name>`.
export function rewriteOmpSkillMentions(text: string, skillNames: ReadonlySet<string>): string {
  if (skillNames.size === 0) return text;
  const leadingSkill = /^\s*\/skill:(\S+)/u.exec(text)?.[1];
  let rewritten = "";
  let cursor = 0;
  for (const { start, end, skill } of matchInlineSkills(
    text,
    [...skillNames].map((name) => ({ name })),
  )) {
    if (skill.name === leadingSkill) {
      const separator = text[start - 1];
      rewritten += text.slice(
        cursor,
        start > cursor && (separator === " " || separator === "\t") ? start - 1 : start,
      );
    } else {
      rewritten += `${text.slice(cursor, start)}/skill:${skill.name}`;
    }
    cursor = end;
  }
  return rewritten + text.slice(cursor);
}

/** omp advertises skills as `/skill:<name>` commands. */
export const OMP_SKILL_PREFIXES: ReadonlyArray<string> = ["skill:"];
