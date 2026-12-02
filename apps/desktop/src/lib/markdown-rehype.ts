import { rehypeWindowsFileLinks } from "./chat-links";
import rehypeKatex from "rehype-katex";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import type { Options } from "react-markdown";

// Only explicitly rendered media elements and the code classes KaTeX needs
// extend the default schema. Raw HTML always passes through this sanitizer.
const sanitizeSchema = {
  ...defaultSchema,
  protocols: { ...defaultSchema.protocols, href: [...(defaultSchema.protocols?.href ?? []), "pi-desktop", "annotation"] },
  attributes: {
    ...defaultSchema.attributes,
    code: [["className", /^language-./, "math-inline", "math-display"]],
    img: [...(defaultSchema.attributes?.img || []), "src", "alt", "title", "className"],
    audio: ["src", "controls", "preload", "className"],
    video: ["src", "controls", "preload", "className", "poster"],
    source: ["src", "type"],
  },
  tagNames: [...(defaultSchema.tagNames || []), "audio", "video", "source"],
};

export const rehypePlugins = [rehypeRaw, rehypeWindowsFileLinks, [rehypeSanitize, sanitizeSchema], rehypeKatex] as NonNullable<Options["rehypePlugins"]>;
