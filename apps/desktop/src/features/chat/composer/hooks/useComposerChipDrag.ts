import { useLayoutEffect, useRef, type DragEvent } from "react";
import { editorIndexAt, readEditorValue } from "../editor";

type EditorDrag = DragEvent<HTMLDivElement>;
const CHIP_DRAG_TYPE = "application/x-pi-composer-chip";

export function moveComposerChip(text: string, from: number, target: number) {
  // 落点按移除前的草稿计算；向右移动时要扣掉原位置的一个占位符。
  const to = target > from ? target - 1 : target;
  if (to === from) return null;
  const rest = text.slice(0, from) + text.slice(from + 1);
  return { text: rest.slice(0, to) + text[from] + rest.slice(to), caret: to + 1 };
}

function dropRange(event: EditorDrag) {
  const { currentTarget: editor, clientX, clientY } = event;
  const chip = event.target instanceof Element && event.target.closest(".composer-chip");
  const range = document.caretRangeFromPoint(clientX, clientY);
  if (!range || !editor.contains(range.startContainer)) return null;
  // 不进入不可编辑的标签内部。任务指令始终留在草稿开头。
  if (chip) {
    const rect = chip.getBoundingClientRect();
    if (chip.hasAttribute("data-task-mode") || clientX >= rect.left + rect.width / 2) range.setStartAfter(chip);
    else range.setStartBefore(chip);
  } else if (range.startContainer === editor && range.startOffset === 0 && editor.firstElementChild?.hasAttribute("data-task-mode")) {
    range.setStartAfter(editor.firstElementChild);
  }
  range.collapse(true);
  return range;
}

function showDropCaret(marker: HTMLSpanElement, editor: HTMLElement, range: Range) {
  const { startContainer: node, startOffset: offset } = range;
  let rect = range.getBoundingClientRect();
  let left = rect.left;
  if (!rect.height) {
    const next = node.childNodes[offset];
    const neighbor = next ?? node.childNodes[offset - 1];
    if (!neighbor) return;
    if (neighbor instanceof Element) {
      rect = neighbor.getBoundingClientRect();
    } else {
      range.selectNode(neighbor);
      const rects = range.getClientRects();
      rect = rects[next ? 0 : rects.length - 1];
      if (!rect) return;
    }
    left = next ? rect.left : rect.right;
  }
  const bounds = editor.getBoundingClientRect();
  marker.style.left = `${left - bounds.left}px`;
  marker.style.top = `${rect.top - bounds.top}px`;
  marker.style.height = `${rect.height}px`;
  marker.hidden = false;
}

export function useComposerChipDrag(value: string, onMove: (text: string, caret: number) => void) {
  const source = useRef<HTMLElement | null>(null);
  const marker = useRef<HTMLSpanElement>(null);
  const hide = () => { if (marker.current) marker.current.hidden = true; };
  const finish = () => {
    source.current = null;
    hide();
  };
  // 草稿重绘会移除原节点，浏览器不一定再派发 dragend。
  useLayoutEffect(() => {
    source.current = null;
    if (marker.current) marker.current.hidden = true;
  }, [value]);
  const handlers = {
    onDragStart(event: EditorDrag) {
      const chip = event.target;
      if (!(chip instanceof HTMLElement) || !chip.matches('.composer-chip[draggable="true"]')) return;
      if (!event.currentTarget.isContentEditable) return event.preventDefault();
      source.current = chip;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(CHIP_DRAG_TYPE, "move");
    },
    onDragOver(event: EditorDrag) {
      if (!source.current || !event.dataTransfer.types.includes(CHIP_DRAG_TYPE)) return;
      event.preventDefault();
      const editor = event.currentTarget;
      const range = editor.isContentEditable && editor.contains(source.current) ? dropRange(event) : null;
      event.dataTransfer.dropEffect = range ? "move" : "none";
      if (range && marker.current) showDropCaret(marker.current, editor, range);
      else hide();
    },
    onDragLeave(event: EditorDrag) {
      if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) hide();
    },
    onDragEnd: finish,
    onDrop(event: EditorDrag) {
      const chip = source.current;
      if (!chip || !event.dataTransfer.types.includes(CHIP_DRAG_TYPE)) return;
      event.preventDefault();
      finish();
      const editor = event.currentTarget;
      if (!editor.isContentEditable || !editor.contains(chip)) return;
      const range = dropRange(event);
      if (!range) return;
      const origin = document.createRange();
      origin.selectNode(chip);
      const from = editorIndexAt(editor, origin.startContainer, origin.startOffset);
      const text = readEditorValue(editor);
      if (text[from] !== chip.dataset.token) return;
      const moved = moveComposerChip(text, from, editorIndexAt(editor, range.startContainer, range.startOffset));
      if (moved) onMove(moved.text, moved.caret);
    },
  };
  return { handlers, marker };
}
