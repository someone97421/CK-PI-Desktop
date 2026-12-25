import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { IconChevronDown, IconChevronUp } from "../../../components/icons";
import { Button } from "../../../components/ui";
import { disclosureKey, useAutomaticDisclosure } from "./disclosure";
import { useMessageRevealRequest } from "./shared";

export function CollapsibleUserText({ messageId, dir, preview, children }: {
  messageId: string;
  dir?: "ltr" | "rtl" | "auto";
  preview?: ReactNode;
  children: ReactNode | (() => ReactNode);
}) {
  const { t } = useTranslation();
  const contentId = useId();
  const previewRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const limitRef = useRef<HTMLDivElement>(null);
  const [measuredOverflow, setOverflowing] = useState(false);
  const bounded = preview !== undefined;
  const overflowing = bounded || measuredOverflow;
  const request = useMessageRevealRequest(messageId);
  const { open, toggle, titleRef } = useAutomaticDisclosure<HTMLDivElement>(false, request, disclosureKey("user-text", messageId));

  useLayoutEffect(() => {
    if (bounded) return;
    const text = textRef.current;
    const limit = limitRef.current;
    if (!text || !limit) return;
    const measure = () => {
      if (!text.clientWidth) return;
      const height = limit.getBoundingClientRect().height;
      if (height > 0) setOverflowing(text.getBoundingClientRect().height > height + 0.5);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(text);
    observer.observe(limit);
    return () => observer.disconnect();
  }, [bounded]);

  return (
    <div className="user-text-disclosure" ref={titleRef} data-collapsed={overflowing && !open ? "true" : undefined}>
      <div className="user-text-preview" ref={previewRef}>
        <div className="user-text-preview-limit" ref={limitRef} aria-hidden="true" />
        <div
          id={contentId}
          ref={textRef}
          className="message-user-text selectable"
          dir={dir}
          onFocusCapture={(event) => {
            const preview = previewRef.current;
            if (preview && overflowing && !open &&
              event.target.getBoundingClientRect().bottom > preview.getBoundingClientRect().bottom) toggle();
          }}
        >
          {bounded && !open ? preview : typeof children === "function" ? children() : children}
        </div>
      </div>
      {overflowing ? (
        <Button type="button" variant="ghost" size="sm" className="user-text-toggle"
          aria-expanded={open} aria-controls={contentId} onClick={toggle}>
          {t(open ? "chat.subagentTaskCollapse" : "chat.subagentTaskExpand")}
          {open ? <IconChevronUp size={14} aria-hidden /> : <IconChevronDown size={14} aria-hidden />}
        </Button>
      ) : null}
    </div>
  );
}
