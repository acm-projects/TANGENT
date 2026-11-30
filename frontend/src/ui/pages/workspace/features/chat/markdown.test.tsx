import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./markdown";
import { markdownTree } from "./markdownTree";

describe("markdownTree", () => {
  it("parses gfm and maths, with no source positions", () => {
    const tree = markdownTree("| a | b |\n|---|---|\n| 1 | 2 |\n\n$x^2$ and <b>raw</b>");
    const json = JSON.stringify(tree);
    expect(json).toContain('"tagName":"table"');
    expect(json).toContain("katex");
    expect(json).not.toContain('"position"');
    // raw HTML is shown as its text, as react-markdown did
    expect(json).toContain('"type":"text","value":"<b>"');
  });
});

describe("Markdown", () => {
  it("renders with the given components where there's no worker", () => {
    const html = renderToStaticMarkup(<Markdown text="see **this**" components={{ strong: ({ children }) => <em>{children}</em> }} />);
    expect(html).toBe("<p>see <em>this</em></p>");
  });
});
