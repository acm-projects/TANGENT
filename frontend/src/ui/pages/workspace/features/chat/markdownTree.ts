import type { Root, Nodes } from "hast";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";

/* A message's markdown and maths, parsed to a hast tree: the same pipeline react-markdown ran (gfm, math, KaTeX), as
 * plain data, so it can run in a worker (markdown.worker.ts) and cross to the page by structured clone. */

const processor = unified().use(remarkParse).use(remarkGfm).use(remarkMath).use(remarkRehype, { allowDangerousHtml: true }).use(rehypeKatex);

/** Raw HTML is kept, and shows as its text (what react-markdown did), and source positions go: nobody reads them,
 * and they were most of the tree's weight to clone and most of the cost of turning it into React. */
function clean(node: Nodes): Nodes {
  if (node.type === "raw") return { type: "text", value: node.value };
  delete node.position;
  if ("children" in node) node.children = node.children.map(clean) as typeof node.children;
  return node;
}

export function markdownTree(text: string): Root {
  return clean(processor.runSync(processor.parse(text))) as Root;
}
