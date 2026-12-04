import type { Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';

/**
 * The remark plugin list every `ReactMarkdown` call site shares — the chat
 * bubble (both the segmented and the legacy renderer), the notes body, the
 * toast and the harness-improvement card. It lives here rather than as a
 * literal `[remarkGfm]` at each site so one call site cannot silently render
 * different markdown than the others.
 *
 * `singleTilde: false` is the reason this module exists. GFM's default is
 * `true`, which makes a *single* `~` a strikethrough delimiter — and everyday
 * Chinese prose uses lone tildes to mean "to": `7~9 km/h`, `2.6~5.5℃`,
 * `13~15 点`, `湿度 40~50%`. Two unrelated tildes in one sentence then pair up
 * as an opener and a closer, and the text between them renders struck out:
 *
 *   风:上午偏北 7~9 km/h(阵风近 20),午后转小 4~6 km/h
 *
 * rendered as "风:上午偏北 7" + a struck-through 9 km/h(阵风近 20),午后转小 4 +
 * "6 km/h": the first `~` opened where the author meant a range and the second
 * one closed a clause later. With the option off a tilde is plain text and only
 * the explicit `~~删除线~~` form strikes out.
 *
 * This cannot be fixed at the text level by `fixCjkEmphasis()`: that pass
 * repairs delimiter runs the flanking rules *reject*, while here the parser
 * happily accepts the run and draws a line where the author wrote a range.
 *
 * Typed as `Options['remarkPlugins']` so a react-markdown upgrade that changes
 * the plugin list shape fails the build here instead of at one call site.
 */
export const REMARK_PLUGINS: Options['remarkPlugins'] = [[remarkGfm, { singleTilde: false }]];
