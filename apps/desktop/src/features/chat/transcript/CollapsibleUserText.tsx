import { useContext, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { IconChevronDown, IconChevronUp } from "../../../components/icons";
import { Button } from "../../../components/ui";
import { disclosureKey, useAutomaticDisclosure } from "./disclosure";
import { TranscriptSearchContext } from "../../../lib/transcript-search-context";
import { foldSearchText } from "../../../lib/session-search";
import { SearchHighlight } from "../../../components/SearchHighlight";

type UserTextProps = { messageId: string } & (
  | { voice?: undefined; dir?: "ltr" | "rtl" | "auto"; preview?: ReactNode; children: ReactNode | (() => ReactNode) }
  | { voice: { ref: string; text: string }; dir?: never; preview?: never; children?: never }
);

export function CollapsibleUserText({ messageId, dir, preview, children, voice }: UserTextProps) {
  const { t } = useTranslation();
  const contentId = useId();
  const previewRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const limitRef = useRef<HTMLSpanElement>(null);
  const [measuredOverflow, setOverflowing] = useState(false);
  const bounded = preview !== undefined;
  const overflowing = bounded || measuredOverflow;
  const target = useContext(TranscriptSearchContext);
  const search = target?.messageId === messageId ? target : null;
  const query = voice && search ? search.query.trim() : "";
  const matched = voice && query && foldSearchText(voice.text).includes(foldSearchText(query));
  const request = !voice || matched ? search?.requestId : undefined;
  const key = voice ? disclosureKey("voice-transcript", messageId, voice.ref) : disclosureKey("user-text", messageId);
  const { open, toggle, titleRef } = useAutomaticDisclosure<HTMLSpanElement>(false, request, key);

  useLayoutEffect(() => {
    if (bounded) return;
    const text = textRef.current;
    const limit = limitRef.current;
    if (!text || !limit) return;
    const measure = () => {
      if (!text.clientWidth) return;
      const height = limit.getBoundingClientRect().height;
      // 混排录音逐段折叠，不让正文的六行预览再次裁掉录音和展开按钮。
      if (height > 0) setOverflowing(!text.querySelector(".voice-transcript") && text.getBoundingClientRect().height > height + 0.5);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(text);
    observer.observe(limit);
    return () => observer.disconnect();
  }, [bounded]);

  const content = voice
    ? matched ? <SearchHighlight text={voice.text} query={query} /> : voice.text
    : bounded && !open ? preview : typeof children === "function" ? children() : children;
  return (
    <span className={voice ? "user-text-disclosure voice-transcript" : "user-text-disclosure"}
      ref={titleRef} data-collapsed={overflowing && !open ? "true" : undefined}>
      <span className="user-text-preview" ref={previewRef}>
        <span className="user-text-preview-limit" ref={limitRef} aria-hidden="true" />
        <span
          id={contentId}
          ref={textRef}
          className="message-user-text selectable"
          dir={voice ? "auto" : dir}
          onFocusCapture={(event) => {
            const preview = previewRef.current;
            if (preview && overflowing && !open &&
              event.target.getBoundingClientRect().bottom > preview.getBoundingClientRect().bottom) toggle();
          }}
        >
          {content}
        </span>
      </span>
      {overflowing ? (
        <Button type="button" variant="ghost" size="sm" className="user-text-toggle"
          aria-expanded={open} aria-controls={contentId} onClick={toggle}>
          {t(open ? "chat.subagentTaskCollapse" : "chat.subagentTaskExpand")}
          {open ? <IconChevronUp size={14} aria-hidden /> : <IconChevronDown size={14} aria-hidden />}
        </Button>
      ) : null}
    </span>
  );
}
