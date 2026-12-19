import { describe, expect, it } from "vitest";
import { markdownToHtml } from "../../src/core/format.js";

describe("markdownToHtml", () => {
  it("renders headings, lists, quotes, and tables with Matrix-compatible markup", () => {
    expect(markdownToHtml("# Heading")).toBe("<h1>Heading</h1>");
    expect(markdownToHtml("- one\n- two")).toBe("<ul>\n<li>one</li>\n<li>two</li>\n</ul>");
    expect(markdownToHtml("3. three\n4. four")).toBe(
      '<ol start="3">\n<li>three</li>\n<li>four</li>\n</ol>',
    );
    expect(markdownToHtml("> quoted")).toBe("<blockquote>\n<p>quoted</p>\n</blockquote>");

    const table = markdownToHtml("| A | B |\n| :- | -: |\n| x | y |");
    expect(table).toContain("<table>");
    expect(table).toContain("<th>A</th>");
    expect(table).toContain("<td>y</td>");
    expect(table).not.toContain("align=");
  });

  it("renders code, inline code, links, and emphasis", () => {
    expect(markdownToHtml("```ts\nconst x = 1 < 2;\n```")).toBe(
      '<pre><code class="language-ts">const x = 1 &lt; 2;\n</code></pre>',
    );
    expect(markdownToHtml("`x < y`")).toBe("<p><code>x &lt; y</code></p>");
    expect(markdownToHtml("[site](https://example.com?a=1&b=2)")).toBe(
      '<p><a href="https://example.com?a=1&amp;b=2">site</a></p>',
    );
    expect(markdownToHtml("**bold** *italic* ~~deleted~~")).toBe(
      "<p><strong>bold</strong> <em>italic</em> <del>deleted</del></p>",
    );
  });

  it("masks block and inline raw HTML instead of passing it through", () => {
    const block = markdownToHtml("<script>alert(1)</script>");
    expect(block).toBe("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(block).not.toMatch(/<script\b/i);

    const inline = markdownToHtml("before <img src=x onerror=alert(1)> after");
    expect(inline).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(inline).not.toMatch(/<img\b/i);

    const imageBlock = markdownToHtml("<img src=x onerror=alert(1)>");
    expect(imageBlock).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(imageBlock).not.toMatch(/<img\b/i);

    const rawText = markdownToHtml("<script>\n<img src=x onerror=alert(1)>\n</script>");
    expect(rawText).not.toMatch(/<(?:script|img)\b/i);
    expect(rawText).toContain("&lt;img src=x onerror=alert(1)&gt;");

    const inlineScript = markdownToHtml("before <script>alert(1)</script> after");
    expect(inlineScript).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(inlineScript).not.toMatch(/<script\b/i);
  });

  it("does not link dangerous, relative, or obfuscated destinations", () => {
    const sources = [
      "[x](javascript:alert(1))",
      "[x](JaVaScRiPt:alert(1))",
      "[x](data:text/html,hello)",
      "[x](vbscript:msgbox(1))",
      "[x](/relative)",
      "[x](relative)",
      "[x](#fragment)",
      "[x](//example.com)",
      "[x](ftp://example.com)",
      "[x]( javascript:alert(1))",
      "[x](\tjavascript:alert(1))",
      "[x](java\nscript:alert(1))",
      "[x](javascript&colon;alert(1))",
      "[x](javascript&#58;alert(1))",
      "[x](&#x6a;avascript:alert(1))",
      "[x](&Tab;javascript:alert(1))",
      "[x](%6aavascript:alert(1))",
    ];
    for (const source of sources) {
      const html = markdownToHtml(source);
      expect(html, source).not.toContain("<a");
      expect(html, source).toContain("x");
    }
  });

  it("applies the same URL policy to autolinks and reference links", () => {
    expect(markdownToHtml("<javascript:alert(1)>")).not.toContain("<a");
    expect(markdownToHtml("<data:text/html,hello>")).not.toContain("<a");
    expect(markdownToHtml("[x][id]\n\n[id]: javascript:alert(1)")).not.toContain("<a");

    expect(markdownToHtml("<https://example.com>")).toBe(
      '<p><a href="https://example.com">https://example.com</a></p>',
    );
    expect(markdownToHtml("<mailto:user@example.com>")).toBe(
      '<p><a href="mailto:user@example.com">mailto:user@example.com</a></p>',
    );
    expect(markdownToHtml("[x][id]\n\n[id]: https://example.com")).toBe(
      '<p><a href="https://example.com">x</a></p>',
    );
  });

  it("allows only http, https, and mailto with case-insensitive schemes", () => {
    expect(markdownToHtml("[x](HTTP://example.com)")).toContain('href="HTTP://example.com"');
    expect(markdownToHtml("[x](https://example.com)")).toContain('href="https://example.com"');
    expect(markdownToHtml("[x](MAILTO:user@example.com)")).toContain(
      'href="MAILTO:user@example.com"',
    );
  });

  it("turns images into links or text, never into img elements", () => {
    expect(markdownToHtml("![alt](https://example.com/a.png)")).toBe(
      '<p><a href="https://example.com/a.png">alt</a></p>',
    );
    expect(markdownToHtml("![](https://example.com/a.png)")).toBe(
      '<p><a href="https://example.com/a.png">https://example.com/a.png</a></p>',
    );
    expect(markdownToHtml("![alt](javascript:alert(1))")).toBe("<p>alt</p>");
    expect(markdownToHtml("![](javascript:alert(1))")).toBe(
      "<p>javascript:alert(1)</p>",
    );
    expect(markdownToHtml("[![alt](https://example.com/a.png)](https://example.com)")).toBe(
      '<p><a href="https://example.com">alt</a></p>',
    );
  });

  it("escapes quotes in destinations and drops non-Matrix title attributes", () => {
    expect(markdownToHtml('[x](https://example.com/"onmouseover="alert(1))')).toBe(
      '<p><a href="https://example.com/&quot;onmouseover=&quot;alert(1)">x</a></p>',
    );
    expect(
      markdownToHtml('[x](https://example.com "title\\" onmouseover=alert(1)")'),
    ).toBe('<p><a href="https://example.com">x</a></p>');
    expect(markdownToHtml('![a" onerror="alert(1)](https://example.com/x)')).toBe(
      '<p><a href="https://example.com/x">a&quot; onerror=&quot;alert(1)</a></p>',
    );
  });

  it("renders task lists as text and omits heading IDs and unsafe code attributes", () => {
    const tasks = markdownToHtml("- [x] done\n- [ ] open");
    expect(tasks).toContain("[x] done");
    expect(tasks).toContain("[ ] open");
    expect(tasks).not.toContain("<input");

    expect(markdownToHtml("# Heading")).not.toContain(" id=");
    const code = markdownToHtml('```js" onmouseover="alert(1)\nx\n```');
    expect(code).not.toContain("onmouseover=");
    expect(code).not.toContain("<input");
  });

  it("does not leave a trailing newline", () => {
    expect(markdownToHtml("hello\n\n")).toBe("<p>hello</p>");
    expect(markdownToHtml("hello")).not.toMatch(/\n$/);
  });
});
