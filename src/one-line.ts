/**
 * One line, whatever the source sent.
 *
 * A name or description that came from outside this program (an MCP server, a skill file in the
 * working directory) is text, not prompt structure: a newline in one of them puts the rest on its
 * own prompt line, where it reads like something the host wrote. The listings are each documented
 * as one line per item, so control whitespace is collapsed instead.
 */
export function oneLine(text: string): string {
  // Invisible control characters first: a terminal acts on ESC (ANSI sequences, OSC 52 clipboard
  // writes) and BEL even though `\s` does not match them, and server-supplied elicitation text
  // and skill listings reach a terminal. Then any Unicode line/paragraph separator, which ends a
  // line for some consumer: U+2028 in a resource name produced a second prompt line that read
  // like one the host wrote. `\s` also covers the Unicode spaces (NBSP, em spaces, U+2028/9),
  // and U+0085 (NEL) is outside it, so it is named explicitly.
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, " ")
    .replace(/[\s\u0085]+/g, " ")
    .trim();
}
