import { renderToStaticMarkup } from "react-dom/server.browser";
import { MarkdownAsync, type ExtraProps } from "react-markdown";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkGfm from "remark-gfm";
import type { ThemedToken } from "shiki/core";
import type { ExportDocument } from "./session-export";
import styles from "./session-export-pdf.css?inline";
import { highlightService, resolveLang, themeForMode } from "./shiki";

type MarkdownElement = NonNullable<ExtraProps["node"]>;
let highlightId = 0;

// 在转成 React 元素之前复用聊天的高亮 Worker，打印页只接收静态文本和颜色。
async function highlightBlocks(parent: Pick<MarkdownElement, "children">): Promise<void> {
  for (const node of parent.children) {
    if (node.type !== "element") continue;
    if (node.tagName !== "code") {
      await highlightBlocks(node);
      continue;
    }
    const classes = node.properties.className;
    const text = node.children[0];
    if (!Array.isArray(classes) || text?.type !== "text") continue;
    const lang = resolveLang(String(classes[0]).replace(/^language-/, ""));
    if (!lang) continue;

    const owner = `session-pdf-${++highlightId}`;
    const lines = await new Promise<ThemedToken[][] | null>((resolve) => {
      highlightService.request(owner, text.value, lang, themeForMode("light"), resolve);
    });
    highlightService.release(owner);
    if (!lines) continue;
    node.children = [];
    lines.forEach((line, i) => {
      if (i) node.children.push({ type: "text", value: "\n" });
      for (const token of line) {
        node.children.push({
          type: "element",
          tagName: "span",
          properties: token.color ? { style: `color:${token.color}` } : {},
          children: [{ type: "text", value: token.content }],
        });
      }
    });
  }
}

function markdown(body: string, index: number, zh: boolean) {
  return MarkdownAsync({
    children: body,
    remarkPlugins: [remarkGfm, remarkCjkFriendly],
    remarkRehypeOptions: {
      clobberPrefix: `message-${index}-`,
      footnoteLabel: zh ? "脚注" : "Footnotes",
    },
    rehypePlugins: [() => highlightBlocks],
    // 不启用原始 HTML 解析；Markdown 图片只保留替代文本。
    urlTransform: (url, key) =>
      key === "href" && /^(?:https?:\/\/|mailto:|#)/i.test(url) ? url : undefined,
    components: {
      img: ({ alt }) => <em>{alt || (zh ? "[图片]" : "[Image]")}</em>,
      a: ({ href, id, children }) => href ? <a id={id} href={href}>{children}</a> : <>{children}</>,
    },
  });
}

function image(src?: string) {
  return src?.startsWith("data:image/") ? <img src={src} alt="" /> : null;
}

export async function renderSessionPdfBody(doc: ExportDocument, logo: string, zh: boolean): Promise<string> {
  const parts = [
    `<style>${styles}</style>`,
    renderToStaticMarkup(
      <header>
        <h1>{image(logo)}{doc.title}</h1>
        <div className="meta">{doc.meta}</div>
      </header>,
    ),
  ];
  for (const [index, section] of doc.sections.entries()) {
    const { kind, heading, body, meta, attachments } = section;
    const content = kind === "assistant" || kind === "agent"
      ? <div className="prose">{await markdown(body, index, zh)}</div>
      : <div className="plain">{body}</div>;
    parts.push(renderToStaticMarkup(
      <article className={kind}>
        <h2 className="role">{heading}{meta && <span className="meta">{meta}</span>}</h2>
        {content}
        {attachments?.map(({ label, image: src }, i) => (
          <figure key={i}>
            {image(src)}
            <figcaption>{label}</figcaption>
          </figure>
        ))}
      </article>,
    ));
  }
  return parts.join("");
}
