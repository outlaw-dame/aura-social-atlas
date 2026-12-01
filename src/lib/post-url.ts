/** The single pure URL parser used by BOTH the post renderer and
 * translation/link-preservation validators. A translated URL must never
 * be interpreted differently by validation and the rendered click target.
 */
export const POST_HTTP_URL_RE = /\bhttps?:\/\/[^\s<>"]+/gi;

/** Strip trailing sentence punctuation, or an unmatched closing parenthesis,
 * exactly as the post renderer has historically done.
 */
export function trimPostUrl(raw: string): string {
  let url = raw;
  for (;;) {
    const before = url;
    url = url.replace(/[.,;:!?'"\u2019\u201d\u00bb]+$/u, '');
    if (url.endsWith(')') &&
        (url.match(/\(/g) ?? []).length < (url.match(/\)/g) ?? []).length)
      url = url.slice(0, -1);
    if (url === before) return url;
  }
}
