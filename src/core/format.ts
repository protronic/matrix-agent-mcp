import { Marked, type RendererObject } from "marked";

const ESCAPE_REPLACEMENTS: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeReplacement(character: string): string {
  return ESCAPE_REPLACEMENTS[character] ?? character;
}

/** Escape literal text, including existing character references. */
function escapeLiteral(value: string): string {
  return value.replace(/[&<>"']/g, escapeReplacement);
}

/**
 * Escape text while retaining valid character references, as Markdown does.
 * Character references in HTML data are text, not a second markup parse.
 */
function escapeText(value: string): string {
  return value.replace(
    /[<>"']|&(?!(?:#\d{1,7}|#[xX][a-fA-F0-9]{1,6}|\w+);)/g,
    escapeReplacement,
  );
}

const LEADING_URL_CHARACTERS = /^[\u0000-\x20\u007f-\u009f]+/;
const URL_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;
const ALLOWED_URL_SCHEME = /^(?:https?|mailto):/i;

/**
 * Return a destination only when its literal scheme is allowed. In particular,
 * do not decode entities into a scheme: obfuscated destinations stay text.
 * Leading ASCII whitespace/control characters are removed for both checking
 * and output; controls elsewhere are rejected rather than emitted in href.
 */
function safeHref(href: string): string | null {
  const candidate = href.replace(LEADING_URL_CHARACTERS, "");
  if (URL_CONTROL_CHARACTERS.test(candidate) || !ALLOWED_URL_SCHEME.test(candidate)) {
    return null;
  }
  return candidate;
}

function languageClass(lang: string | undefined): string {
  const language = lang?.trim().split(/\s+/, 1)[0];
  if (!language || !/^[a-zA-Z0-9_+#.-]+$/.test(language)) {
    return "";
  }
  return ` class="language-${escapeLiteral(language)}"`;
}

function createRenderer(): RendererObject {
  // An image in a link label must not produce a nested anchor.
  let linkDepth = 0;

  return {
    space() {
      return "";
    },
    code({ text, lang }) {
      const code = text ? `${text.replace(/\n$/, "")}\n` : "";
      return `<pre><code${languageClass(lang)}>${escapeLiteral(code)}</code></pre>\n`;
    },
    blockquote({ tokens }) {
      return `<blockquote>\n${this.parser.parse(tokens)}</blockquote>\n`;
    },
    html({ text }) {
      // Raw HTML is untrusted source text, never markup in the result.
      return escapeLiteral(text);
    },
    def() {
      return "";
    },
    heading({ tokens, depth }) {
      const safeDepth = Number.isInteger(depth) && depth >= 1 && depth <= 6 ? depth : 1;
      return `<h${safeDepth}>${this.parser.parseInline(tokens)}</h${safeDepth}>\n`;
    },
    hr() {
      return "<hr>\n";
    },
    list(token) {
      const tag = token.ordered ? "ol" : "ul";
      const start = token.ordered &&
        typeof token.start === "number" &&
        Number.isInteger(token.start) &&
        token.start !== 1
        ? ` start="${token.start}"`
        : "";
      let body = "";
      for (const item of token.items) {
        body += this.listitem(item);
      }
      return `<${tag}${start}>\n${body}</${tag}>\n`;
    },
    listitem(item) {
      return `<li>${this.parser.parse(item.tokens)}</li>\n`;
    },
    checkbox({ checked }) {
      return checked ? "[x] " : "[ ] ";
    },
    paragraph({ tokens }) {
      return `<p>${this.parser.parseInline(tokens)}</p>\n`;
    },
    table(token) {
      let header = "";
      for (const cell of token.header) {
        header += this.tablecell(cell);
      }
      let body = "";
      for (const row of token.rows) {
        let cells = "";
        for (const cell of row) {
          cells += this.tablecell(cell);
        }
        body += this.tablerow({ text: cells });
      }
      return `<table>\n<thead>\n${this.tablerow({ text: header })}</thead>\n${
        body ? `<tbody>${body}</tbody>` : ""
      }</table>\n`;
    },
    tablerow({ text }) {
      return `<tr>\n${text}</tr>\n`;
    },
    tablecell(token) {
      const tag = token.header ? "th" : "td";
      // Matrix does not allow marked's align attribute on table cells.
      return `<${tag}>${this.parser.parseInline(token.tokens)}</${tag}>\n`;
    },
    strong({ tokens }) {
      return `<strong>${this.parser.parseInline(tokens)}</strong>`;
    },
    em({ tokens }) {
      return `<em>${this.parser.parseInline(tokens)}</em>`;
    },
    codespan({ text }) {
      return `<code>${escapeLiteral(text)}</code>`;
    },
    br() {
      return "<br>";
    },
    del({ tokens }) {
      return `<del>${this.parser.parseInline(tokens)}</del>`;
    },
    link(token) {
      const href = safeHref(token.href);
      let label: string;
      if (token.autolink) {
        label = escapeLiteral(token.text);
      } else {
        linkDepth += 1;
        try {
          label = this.parser.parseInline(token.tokens);
        } finally {
          linkDepth -= 1;
        }
      }
      if (href === null) {
        return label;
      }
      const escapedHref = token.autolink ? escapeLiteral(href) : escapeText(href);
      return `<a href="${escapedHref}">${label}</a>`;
    },
    image(token) {
      const alt = token.tokens
        ? this.parser.parseInline(token.tokens, this.parser.textRenderer)
        : token.text;
      const label = escapeText(alt || token.href);
      const href = safeHref(token.href);
      if (href === null || linkDepth > 0) {
        return label;
      }
      // Matrix messages produced here never contain img elements.
      return `<a href="${escapeText(href)}">${label}</a>`;
    },
    text(token) {
      if ("tokens" in token && token.tokens) {
        return this.parser.parseInline(token.tokens);
      }
      // marked uses escaped=true for raw-source preservation in raw HTML
      // blocks. It does not mean that the text is safe HTML.
      return "escaped" in token && token.escaped
        ? escapeLiteral(token.text)
        : escapeText(token.text);
    },
  };
}

/** Render Markdown as a Matrix org.matrix.custom.html fragment. */
export function markdownToHtml(markdown: string): string {
  // A fresh instance and renderer keep both configuration and link state local.
  const marked = new Marked({ async: false, gfm: true, breaks: false });
  marked.use({ renderer: createRenderer() });
  return marked.parse(markdown, { async: false }).trim();
}
