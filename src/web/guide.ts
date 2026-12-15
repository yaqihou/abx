/**
 * The user guide page (`/guide`): docs/user-guide.md, embedded at build time
 * and rendered by a small Markdown subset (headings, paragraphs, lists,
 * tables, fenced code, inline code, bold, links). Enough for our own guide;
 * not a general Markdown renderer.
 */
import guideMd from "../../docs/user-guide.md" with { type: "text" };

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function inline(s: string): string {
  const parts = s.split(/(`[^`]+`)/);
  return parts.map((p) => {
    if (p.startsWith("`") && p.endsWith("`") && p.length > 1) return `<code>${esc(p.slice(1, -1))}</code>`;
    return esc(p)
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, href) => /^(https?:|#|\.?\/)/.test(href) ? `<a href="${href}">${t}</a>` : t);
  }).join("");
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

export function renderMarkdown(md: string): string {
  const lines = md.replace(/\r/g, "").split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) { i++; continue; }
    const fence = /^```/.exec(line);
    if (fence) {
      const code: string[] = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]!); i++) code.push(lines[i]!);
      i++;
      out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      const n = h[1]!.length;
      out.push(`<h${n} id="${slug(h[2]!)}">${inline(h[2]!)}</h${n}>`);
      i++;
      continue;
    }
    if (/^\|/.test(line)) {
      const rows: string[][] = [];
      for (; i < lines.length && /^\|/.test(lines[i]!); i++) {
        if (/^\|[\s:|-]+\|$/.test(lines[i]!)) continue;
        rows.push(lines[i]!.replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
      }
      const [head, ...body] = rows;
      out.push(`<table><thead><tr>${(head ?? []).map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
      continue;
    }
    if (/^\s*[-*]\s/.test(line)) {
      const items: string[] = [];
      for (; i < lines.length && (/^\s*[-*]\s/.test(lines[i]!) || (/^\s{2,}\S/.test(lines[i]!) && items.length)); i++) {
        if (/^\s*[-*]\s/.test(lines[i]!)) items.push(lines[i]!.replace(/^\s*[-*]\s/, ""));
        else items[items.length - 1] += " " + lines[i]!.trim();
      }
      out.push(`<ul>${items.map((t) => `<li>${inline(t)}</li>`).join("")}</ul>`);
      continue;
    }
    const para: string[] = [];
    for (; i < lines.length && lines[i]!.trim() && !/^(#{1,4}\s|```|\||\s*[-*]\s)/.test(lines[i]!); i++) para.push(lines[i]!.trim());
    out.push(`<p>${inline(para.join(" "))}</p>`);
  }
  return out.join("\n");
}

const STYLE = `
:root { color-scheme: light dark; --bg: light-dark(#f5f6f8, #0e1116); --panel: light-dark(#fff, #151920); --line: light-dark(#e1e5ea, #262d38);
  --text: light-dark(#1b2129, #e6eaf0); --dim: light-dark(#56606d, #949eae); --flow: light-dark(#2563d0, #5b9bf0); --code: light-dark(#eef1f5, #1a1f27); }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.6 Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 760px; margin: 0 auto; padding: 28px 22px 80px; }
.top { display: flex; justify-content: space-between; align-items: center; font-size: 13px; color: var(--dim); margin-bottom: 8px; }
a { color: var(--flow); }
h1 { font-size: 26px; margin: 8px 0 14px; } h2 { font-size: 19px; margin: 34px 0 8px; padding-top: 10px; border-top: 1px solid var(--line); } h3 { font-size: 16px; margin: 22px 0 6px; }
code { font: 13px ui-monospace, "JetBrains Mono", Menlo, monospace; background: var(--code); padding: 1px 5px; border-radius: 4px; }
pre { background: var(--code); padding: 12px 14px; border-radius: 8px; overflow: auto; } pre code { padding: 0; background: none; }
table { border-collapse: collapse; width: 100%; font-size: 14px; } th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { color: var(--dim); font-weight: 600; }
:focus-visible { outline: 2px solid var(--flow); outline-offset: 2px; }
`;

let page = "";
/** The whole guide page (rendered once). */
export function guidePage(): string {
  page ||= `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><title>User guide · ABX monitor</title><style>${STYLE}</style></head>
<body><main><div class="top"><a href="./">← Back to the monitor</a><span>ABX</span></div>${renderMarkdown(guideMd)}</main></body></html>`;
  return page;
}
