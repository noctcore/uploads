// Renders the Markdown fields of the release data (summaries, paragraphs) to
// HTML at build time. The data is repo-controlled, but nothing is passed
// through: raw HTML in the source becomes escaped text, only the tags below
// survive and a link keeps its target only when it is http(s), mailto, a
// root-relative path or a fragment.
import { hastToHtml, markdownToHast } from 'satteri';

type Properties = Record<string, unknown>;
interface Node {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Properties;
  children?: Node[];
}

const KEPT = new Set([
  'p',
  'strong',
  'em',
  'del',
  'code',
  'pre',
  'a',
  'ul',
  'ol',
  'li',
  'blockquote',
  'br',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
]);

const SAFE_HREF = /^(?:https?:\/\/|mailto:|\/(?!\/)|#)/iu;
const SAFE_LANGUAGE = /^language-[\w-]+$/u;

function properties(tag: string, original: Properties | undefined): Properties {
  const out: Properties = {};

  if (tag === 'a' && typeof original?.href === 'string' && SAFE_HREF.test(original.href)) {
    out.href = original.href;
  }

  if (tag === 'code' && Array.isArray(original?.className)) {
    const language = original.className.find(
      (name): name is string => typeof name === 'string' && SAFE_LANGUAGE.test(name),
    );

    if (language) out.className = [language];
  }

  if ((tag === 'th' || tag === 'td') && typeof original?.align === 'string') {
    out.align = original.align;
  }

  return out;
}

/** Keeps allowed elements, turns raw HTML into text, unwraps everything else. */
function clean(node: Node): Node[] {
  if (node.type === 'raw') return [{ type: 'text', value: node.value ?? '' }];

  if (node.type !== 'element') {
    return node.type === 'text' ? [node] : [];
  }

  const children = (node.children ?? []).flatMap(clean);
  const tag = node.tagName ?? '';

  if (!KEPT.has(tag)) return children;

  return [
    { type: 'element', tagName: tag, properties: properties(tag, node.properties), children },
  ];
}

/** Block Markdown (paragraphs, lists, code) to safe HTML. */
export function renderBlock(source: string): string {
  const tree = markdownToHast(source) as unknown as Node;

  return hastToHtml({
    type: 'root',
    children: (tree.children ?? []).flatMap(clean),
  } as Parameters<typeof hastToHtml>[0]);
}

/** One line of Markdown to inline HTML, without the paragraph around it. */
export function renderInline(source: string): string {
  const tree = markdownToHast(source) as unknown as Node;
  const blocks = (tree.children ?? []).flatMap(clean);
  const children = blocks.flatMap((block) =>
    block.type === 'element' && block.tagName === 'p' ? (block.children ?? []) : [block],
  );

  return hastToHtml({ type: 'root', children } as Parameters<typeof hastToHtml>[0]);
}

/** Starts a labelled paragraph ("the hooks now run ...") with a capital letter. */
export function capitalise(source: string): string {
  return source.replace(/^[a-z]/u, (letter) => letter.toUpperCase());
}
