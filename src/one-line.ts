/**
 * One line, whatever the source sent.
 *
 * A name or description that came from outside this program (an MCP server, a skill file in the
 * working directory) is text, not prompt structure: a newline in one of them puts the rest on its
 * own prompt line, where it reads like something the host wrote. The listings are each documented
 * as one line per item, so control whitespace is collapsed instead.
 */
export function oneLine(text: string): string {
  // Any Unicode line/paragraph separator ends a line for some consumer, not only `\n`/`\r`/
  // `\t`: U+2028 in a resource name produced a second prompt line that read like one the host
  // wrote (the regex used to cover only the ASCII controls). `\s` also covers the Unicode
  // spaces (NBSP, em spaces, U+2028/9), and U+0085 (NEL) is outside it.
  return text.replace(/[\s\u0085]+/g, " ").trim();
}
