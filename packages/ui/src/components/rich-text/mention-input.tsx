"use client";

import * as React from "react";
import { Node, mergeAttributes, type Editor, type Range } from "@tiptap/core";
import { Placeholder } from "@tiptap/extensions";
import { PluginKey } from "@tiptap/pm/state";
import { EditorContent, ReactRenderer, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Suggestion, { type SuggestionKeyDownProps, type SuggestionProps } from "@tiptap/suggestion";
import { cn } from "cn";

export interface MentionTriggerItem {
  id: string;
  label: string;
  description?: string;
  group?: string;
  badge?: string;
  color?: string;
  keywords?: readonly string[];
}

export interface MentionTriggerConfig {
  char: string;
  label: string;
  pluginKey: string;
  items: readonly MentionTriggerItem[];
  /** How an inserted chip serializes back into markdown/plain text. Defaults to `` `${char}${id}` ``. */
  serialize?: (id: string) => string;
}

export interface InlineMentionInputProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  onSubmitShortcut?: () => void;
  autoFocus?: boolean;
  focusSignal?: number;
  placeholder?: string;
  disabled?: boolean;
  triggers: readonly MentionTriggerConfig[];
  className?: string;
  editorClassName?: string;
  "aria-label"?: string;
  "aria-invalid"?: boolean;
}

interface MentionSuggestionProps extends SuggestionProps<MentionTriggerItem, MentionTriggerItem> {
  triggerChar: string;
  menuLabel: string;
}

interface MentionMenuHandle {
  onKeyDown: (props: SuggestionKeyDownProps) => boolean;
}

const PLACEHOLDER_CLASSES = [
  "[&_.ProseMirror_p.is-editor-empty:first-child::before]:pointer-events-none",
  "[&_.ProseMirror_p.is-editor-empty:first-child::before]:float-start",
  "[&_.ProseMirror_p.is-editor-empty:first-child::before]:h-0",
  "[&_.ProseMirror_p.is-editor-empty:first-child::before]:text-muted-foreground",
  "[&_.ProseMirror_p.is-editor-empty:first-child::before]:content-[attr(data-placeholder)]",
].join(" ");

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildLookupMaps(triggers: readonly MentionTriggerConfig[]) {
  const byChar = new Map<string, MentionTriggerConfig>();
  const itemByCharAndId = new Map<string, MentionTriggerItem>();
  const idToTrigger = new Map<string, MentionTriggerConfig>();

  for (const trigger of triggers) {
    byChar.set(trigger.char, trigger);
    for (const item of trigger.items) {
      itemByCharAndId.set(`${trigger.char}:${item.id}`, item);
      if (!idToTrigger.has(item.id)) {
        idToTrigger.set(item.id, trigger);
      }
    }
  }
  return { byChar, itemByCharAndId, idToTrigger };
}

export function serializeMentionDocToString(
  doc: ReturnType<Editor["getJSON"]>,
  triggers: readonly MentionTriggerConfig[],
): string {
  const { byChar } = buildLookupMaps(triggers);
  const paragraphs = doc.content ?? [];
  const lines: string[] = [];

  for (const block of paragraphs) {
    let line = "";
    for (const child of block.content ?? []) {
      if (child.type === "text" && "text" in child) {
        line += typeof child.text === "string" ? child.text : "";
      } else if (child.type === "hardBreak") {
        line += "\n";
      } else if (child.type === "inlineMention" && "attrs" in child) {
        const attrs = child.attrs as Record<string, unknown> | undefined;
        const triggerChar = String(attrs?.triggerChar ?? "@");
        const id = String(attrs?.id ?? "");
        const trigger = byChar.get(triggerChar);
        if (id) {
          line += trigger?.serialize ? trigger.serialize(id) : `${triggerChar}${id}`;
        }
      }
    }
    lines.push(line);
  }

  return lines.join("\n");
}

export function parseStringToMentionDoc(value: string, triggers: readonly MentionTriggerConfig[]) {
  const { idToTrigger, byChar } = buildLookupMaps(triggers);
  const triggerChars = triggers.map((t) => escapeRegExp(t.char)).join("");
  const allIds = Array.from(idToTrigger.keys());

  const lines = value.split(/\r?\n/);
  const content = lines.map((line) => {
    if (!line) {
      return { type: "paragraph", content: [] };
    }

    if (allIds.length === 0 && !triggerChars) {
      return { type: "paragraph", content: [{ type: "text", text: line }] };
    }

    const tokenRe = new RegExp(
      "`([^`\\n]+)`" +
        (triggerChars ? `|(?<![a-zA-Z0-9_.:/-])([${triggerChars}])([a-z0-9][a-z0-9-_]*)` : ""),
      "g",
    );

    const nodes: Array<Record<string, unknown>> = [];
    let lastIndex = 0;

    for (const match of line.matchAll(tokenRe)) {
      const start = match.index ?? 0;
      if (start > lastIndex) {
        nodes.push({ type: "text", text: line.slice(lastIndex, start) });
      }

      const backtickInner = match[1];
      const prefixChar = match[2];
      const bareId = match[3];

      if (backtickInner !== undefined) {
        const trimmed = backtickInner.trim();
        const maybeChar = trimmed[0];
        const maybeTrigger = maybeChar ? byChar.get(maybeChar) : undefined;
        const normalizedId = maybeTrigger ? trimmed.slice(1) : trimmed;
        const matchedTrigger =
          maybeTrigger && maybeTrigger.items.some((i) => i.id === normalizedId)
            ? maybeTrigger
            : idToTrigger.get(normalizedId);

        if (matchedTrigger) {
          nodes.push({
            type: "inlineMention",
            attrs: {
              triggerChar: matchedTrigger.char,
              id: normalizedId,
            },
          });
        } else {
          nodes.push({ type: "text", text: match[0] });
        }
      } else if (prefixChar && bareId) {
        const trigger = byChar.get(prefixChar);
        if (trigger && trigger.items.some((i) => i.id === bareId)) {
          nodes.push({
            type: "inlineMention",
            attrs: {
              triggerChar: trigger.char,
              id: bareId,
            },
          });
        } else {
          nodes.push({ type: "text", text: match[0] });
        }
      }

      lastIndex = start + match[0].length;
    }

    if (lastIndex < line.length) {
      nodes.push({ type: "text", text: line.slice(lastIndex) });
    }

    return { type: "paragraph", content: nodes };
  });

  return {
    type: "doc",
    content: content.length > 0 ? content : [{ type: "paragraph", content: [] }],
  };
}

const MentionMenuList = React.forwardRef<MentionMenuHandle, MentionSuggestionProps>(
  function MentionMenuList({ items, command, triggerChar, menuLabel }, ref) {
    const [selectedIndex, setSelectedIndex] = React.useState(0);
    const listRef = React.useRef<HTMLDivElement>(null);

    const safeIndex = items.length > 0 ? Math.min(selectedIndex, items.length - 1) : 0;

    React.useEffect(() => {
      setSelectedIndex(0);
    }, [items]);

    React.useEffect(() => {
      const container = listRef.current;
      if (!container) return;
      const active = container.querySelector<HTMLElement>('[aria-selected="true"]');
      active?.scrollIntoView({ block: "nearest" });
    }, [safeIndex]);

    const selectItem = React.useCallback(
      (index: number) => {
        const item = items[index];
        if (item) command(item);
      },
      [items, command],
    );

    React.useImperativeHandle(
      ref,
      () => ({
        onKeyDown: ({ event }) => {
          if (items.length === 0) return false;
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setSelectedIndex((prev) => (prev + 1) % items.length);
            return true;
          }
          if (event.key === "ArrowUp") {
            event.preventDefault();
            setSelectedIndex((prev) => (prev + items.length - 1) % items.length);
            return true;
          }
          if (event.key === "Enter" || event.key === "Tab") {
            event.preventDefault();
            selectItem(safeIndex);
            return true;
          }
          return false;
        },
      }),
      [items.length, selectItem, safeIndex],
    );

    return (
      <div
        ref={listRef}
        role="listbox"
        tabIndex={-1}
        aria-label={menuLabel}
        onMouseDown={(event) => event.preventDefault()}
        className="z-50 flex max-h-64 w-80 flex-col gap-0.5 overflow-y-auto overscroll-contain border border-border bg-popover p-1 text-popover-foreground shadow-lg"
      >
        <div className="flex items-center justify-between px-2 py-1 text-[10px] font-semibold tracking-wider uppercase text-muted-foreground">
          <span>{menuLabel}</span>
          <span>Enter / Tab</span>
        </div>
        {items.length === 0 ? (
          <div className="px-2.5 py-2 text-xs text-muted-foreground">No matches found</div>
        ) : (
          items.map((item, index) => {
            const isSelected = index === safeIndex;
            return (
              <button
                key={`${triggerChar}-${item.id}`}
                type="button"
                role="option"
                aria-selected={isSelected}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => selectItem(index)}
                className={cn(
                  "flex w-full flex-col items-start gap-0.5 px-2.5 py-1.5 text-left transition-colors outline-none",
                  isSelected
                    ? "bg-accent text-accent-foreground"
                    : "text-popover-foreground hover:bg-muted/60",
                )}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-mono text-xs font-medium">
                    {item.color ? (
                      <span
                        className="size-2 shrink-0"
                        style={{ backgroundColor: item.color }}
                        aria-hidden="true"
                      />
                    ) : null}
                    <span>
                      {triggerChar}
                      {item.id}
                    </span>
                  </span>
                  <div className="flex items-center gap-1">
                    {item.badge ? (
                      <span className="border border-border bg-muted px-1 py-0.5 text-[9px] uppercase text-muted-foreground">
                        {item.badge}
                      </span>
                    ) : null}
                    {item.group ? (
                      <span className="text-[10px] text-muted-foreground">{item.group}</span>
                    ) : null}
                  </div>
                </div>
                {item.description ? (
                  <span className="line-clamp-1 text-[11px] text-muted-foreground">
                    {item.description}
                  </span>
                ) : null}
              </button>
            );
          })
        )}
      </div>
    );
  },
);

function positionFloatingMenu(el: HTMLElement, rect: DOMRect | null | undefined) {
  if (!rect || typeof window === "undefined") return;
  const menuWidth = el.offsetWidth || 320;
  const menuHeight = el.offsetHeight || 240;
  const padding = 12;

  const fitsBelow = rect.bottom + 6 + menuHeight <= window.innerHeight - padding;
  const top = fitsBelow ? rect.bottom + 6 : Math.max(padding, rect.top - menuHeight - 6);
  const left = Math.min(
    Math.max(padding, rect.left),
    Math.max(padding, window.innerWidth - menuWidth - padding),
  );

  el.style.position = "fixed";
  el.style.top = `${top}px`;
  el.style.left = `${left}px`;
  el.style.zIndex = "100";
}

function scoreTriggerItem(item: MentionTriggerItem, normalized: string): number {
  const id = item.id.toLowerCase();
  const label = item.label.toLowerCase();
  if (id === normalized) return 0;
  if (id.startsWith(normalized)) return 1;
  if (label === normalized) return 2;
  if (label.startsWith(normalized)) return 3;
  if (id.includes(normalized) || label.includes(normalized)) return 4;
  if (item.keywords?.some((k) => k.toLowerCase().includes(normalized))) return 5;
  if (item.description?.toLowerCase().includes(normalized)) return 6;
  return -1;
}

export function filterTriggerItems(items: readonly MentionTriggerItem[], query: string) {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...items];
  return items
    .map((item, index) => ({ item, index, score: scoreTriggerItem(item, normalized) }))
    .filter((entry) => entry.score >= 0)
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((entry) => entry.item);
}

function createInlineMentionNode(triggersRef: React.RefObject<readonly MentionTriggerConfig[]>) {
  return Node.create({
    name: "inlineMention",
    group: "inline",
    inline: true,
    atom: true,
    selectable: false,

    addAttributes() {
      return {
        triggerChar: {
          default: "@",
          parseHTML: (el) => el.getAttribute("data-trigger") ?? "@",
        },
        id: {
          default: "",
          parseHTML: (el) => el.getAttribute("data-id") ?? "",
        },
      };
    },

    parseHTML() {
      return [{ tag: "span[data-inline-mention]" }];
    },

    renderHTML({ HTMLAttributes }) {
      const triggerChar = String(HTMLAttributes.triggerChar ?? "@");
      const id = String(HTMLAttributes.id ?? "");
      const triggers = triggersRef.current ?? [];
      const item = triggers.find((t) => t.char === triggerChar)?.items.find((i) => i.id === id);

      const isAgent = triggerChar === "@";
      const missingAgent = isAgent && !item;

      return [
        "span",
        mergeAttributes({
          "data-inline-mention": "true",
          "data-trigger": triggerChar,
          "data-id": id,
          contenteditable: "false",
          style: item?.color ? `--mention-accent: ${item.color};` : undefined,
          class: cn(
            "mx-0.5 inline-flex items-center gap-1 border px-1.5 py-0.5 align-baseline font-mono text-[11px] leading-none font-medium select-none",
            missingAgent
              ? "border-destructive/60 bg-destructive-subtle text-destructive-subtle-foreground"
              : isAgent
                ? "border-border bg-secondary/80 text-foreground"
                : "border-info/35 bg-info-subtle/50 text-info-subtle-foreground",
          ),
        }),
        `${triggerChar}${id}`,
      ];
    },
  });
}

function createMentionSuggestionExtension(
  trigger: MentionTriggerConfig,
  triggersRef: React.RefObject<readonly MentionTriggerConfig[]>,
) {
  return Node.create({
    name: `mentionTrigger_${trigger.pluginKey}`,
    addProseMirrorPlugins() {
      return [
        Suggestion<MentionTriggerItem, MentionTriggerItem>({
          pluginKey: new PluginKey(trigger.pluginKey),
          editor: this.editor,
          char: trigger.char,
          allowedPrefixes: [" ", "(", "[", "{", '"', "'", ":", "-", ",", ";", "\n"],
          items: ({ query }) => {
            const currentTrigger =
              triggersRef.current?.find((t) => t.char === trigger.char) ?? trigger;
            return filterTriggerItems(currentTrigger.items, query);
          },
          command: ({
            editor,
            range,
            props,
          }: {
            editor: Editor;
            range: Range;
            props: MentionTriggerItem;
          }) => {
            editor
              .chain()
              .focus()
              .insertContentAt(range, [
                {
                  type: "inlineMention",
                  attrs: { triggerChar: trigger.char, id: props.id },
                },
                { type: "text", text: " " },
              ])
              .run();
          },
          render: () => {
            let renderer: ReactRenderer<MentionMenuHandle, MentionSuggestionProps> | null = null;
            let container: HTMLDivElement | null = null;
            let latestClientRect: (() => DOMRect | null) | null | undefined = null;

            const reposition = () => {
              if (!container || !latestClientRect) return;
              positionFloatingMenu(container, latestClientRect());
            };

            const cleanup = () => {
              if (typeof window !== "undefined") {
                window.removeEventListener("scroll", reposition, true);
                window.removeEventListener("resize", reposition);
              }
              renderer?.destroy();
              renderer = null;
              container?.remove();
              container = null;
              latestClientRect = null;
            };

            return {
              onStart: (props) => {
                if (typeof document === "undefined") return;
                const currentTrigger =
                  triggersRef.current?.find((t) => t.char === trigger.char) ?? trigger;
                renderer = new ReactRenderer(MentionMenuList, {
                  props: {
                    ...props,
                    triggerChar: currentTrigger.char,
                    menuLabel: currentTrigger.label,
                  },
                  editor: props.editor,
                });
                container = document.createElement("div");
                container.appendChild(renderer.element);
                document.body.appendChild(container);
                latestClientRect = props.clientRect;
                reposition();
                requestAnimationFrame(reposition);
                window.addEventListener("scroll", reposition, true);
                window.addEventListener("resize", reposition);
              },
              onUpdate: (props) => {
                const currentTrigger =
                  triggersRef.current?.find((t) => t.char === trigger.char) ?? trigger;
                renderer?.updateProps({
                  ...props,
                  triggerChar: currentTrigger.char,
                  menuLabel: currentTrigger.label,
                });
                latestClientRect = props.clientRect;
                reposition();
                requestAnimationFrame(reposition);
              },
              onKeyDown: (props) => {
                if (props.event.key === "Escape") {
                  cleanup();
                  return true;
                }
                return renderer?.ref?.onKeyDown(props) ?? false;
              },
              onExit: () => {
                cleanup();
              },
            };
          },
        }),
      ];
    },
  });
}

export function InlineMentionInput({
  id,
  value,
  onChange,
  onFocus,
  onBlur,
  onSubmitShortcut,
  autoFocus = false,
  focusSignal,
  placeholder = "Describe step… Type @ for agents or / for tools",
  disabled = false,
  triggers,
  className,
  editorClassName,
  "aria-label": ariaLabel,
  "aria-invalid": ariaInvalid,
}: InlineMentionInputProps) {
  const generatedId = React.useId();
  const editorId = id ?? `mention-input-${generatedId}`;
  const triggersRef = React.useRef(triggers);
  triggersRef.current = triggers;

  const placeholderRef = React.useRef(placeholder);
  placeholderRef.current = placeholder;

  const onChangeRef = React.useRef(onChange);
  onChangeRef.current = onChange;

  const onSubmitShortcutRef = React.useRef(onSubmitShortcut);
  onSubmitShortcutRef.current = onSubmitShortcut;

  const lastSerializedRef = React.useRef(value);
  const initialDoc = React.useMemo(
    () => parseStringToMentionDoc(value, triggers),
    // Snapshot only for initial mount; external changes sync via effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const extensions = React.useMemo(() => {
    return [
      StarterKit.configure({
        heading: false,
        blockquote: false,
        bulletList: false,
        orderedList: false,
        codeBlock: false,
        horizontalRule: false,
      }),
      Placeholder.configure({
        placeholder: () => placeholderRef.current,
      }),
      createInlineMentionNode(triggersRef),
      ...triggers.map((t) => createMentionSuggestionExtension(t, triggersRef)),
    ];
    // Triggers shape (chars + pluginKeys) is stable across renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [triggers.map((t) => `${t.char}:${t.pluginKey}`).join(",")]);

  const editor = useEditor({
    extensions,
    content: initialDoc,
    editable: !disabled,
    editorProps: {
      attributes: {
        id: editorId,
        role: "textbox",
        "aria-multiline": "true",
        ...(ariaLabel ? { "aria-label": ariaLabel } : {}),
        ...(ariaInvalid ? { "aria-invalid": "true" } : {}),
      },
      handleKeyDown: (_view, event) => {
        if (
          (event.metaKey || event.ctrlKey) &&
          event.key === "Enter" &&
          onSubmitShortcutRef.current
        ) {
          event.preventDefault();
          onSubmitShortcutRef.current();
          return true;
        }
        return false;
      },
    },
    onUpdate: ({ editor: instance }) => {
      const next = serializeMentionDocToString(instance.getJSON(), triggersRef.current);
      lastSerializedRef.current = next;
      onChangeRef.current(next);
    },
    onFocus: () => onFocus?.(),
    onBlur: () => onBlur?.(),
  });

  React.useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (autoFocus) {
      editor.commands.focus("end");
    }
  }, [editor, autoFocus, focusSignal]);

  React.useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (editor.isEditable !== !disabled) {
      editor.setEditable(!disabled, false);
    }
  }, [editor, disabled]);

  React.useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (value === lastSerializedRef.current) return;
    const currentText = serializeMentionDocToString(editor.getJSON(), triggersRef.current);
    if (value === currentText) {
      lastSerializedRef.current = value;
      return;
    }
    lastSerializedRef.current = value;
    const nextDoc = parseStringToMentionDoc(value, triggersRef.current);
    editor.chain().setMeta("addToHistory", false).setContent(nextDoc, { emitUpdate: false }).run();
  }, [editor, value]);

  return (
    <div
      data-slot="inline-mention-input"
      data-disabled={disabled || undefined}
      data-invalid={ariaInvalid || undefined}
      className={cn(
        "w-full min-w-0 border border-input bg-background text-sm transition-[color,border-color,box-shadow] focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/30 data-[disabled=true]:cursor-not-allowed data-[disabled=true]:opacity-60 data-[invalid=true]:border-destructive dark:bg-input/30",
        className,
      )}
    >
      <div
        className={cn(
          "w-full min-w-0 px-2.5 py-2 text-xs leading-relaxed",
          PLACEHOLDER_CLASSES,
          "[&_.ProseMirror]:min-h-8 [&_.ProseMirror]:outline-none [&_.ProseMirror_p]:m-0",
          editorClassName,
        )}
      >
        <EditorContent editor={editor} />
      </div>
    </div>
  );
}
