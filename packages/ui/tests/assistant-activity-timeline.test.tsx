import { describe, expect, test } from "bun:test";
import {
  AssistantRuntimeProvider,
  groupPartByType,
  MessagePrimitive,
  ThreadPrimitive,
  useExternalStoreRuntime,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  AssistantActivityGroup,
  AssistantActivityThoughtRow,
  AssistantActivityToolRow,
  formatActivityDuration,
  type ActivityMessageMetadata,
} from "../src/components/assistant";

function ActivityTimelineHarness({
  messages,
  isRunning = false,
}: {
  messages: ThreadMessageLike[];
  isRunning?: boolean;
}) {
  const runtime = useExternalStoreRuntime({
    isRunning,
    messages,
    convertMessage: (m) => m,
    onNew: async () => {},
  });

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Root>
        <ThreadPrimitive.Messages>
          {({ message }) =>
            message.role === "assistant" ? (
              <MessagePrimitive.Root>
                <MessagePrimitive.GroupedParts
                  groupBy={groupPartByType({
                    reasoning: ["group-activity"],
                    "tool-call": ["group-activity"],
                  })}
                >
                  {({ part, children }) => {
                    if (part.type === "group-activity") {
                      return (
                        <AssistantActivityGroup group={part}>{children}</AssistantActivityGroup>
                      );
                    }
                    if (part.type === "reasoning") {
                      return (
                        <AssistantActivityThoughtRow
                          text={part.text}
                          streaming={part.status.type === "running"}
                        />
                      );
                    }
                    if (part.type === "tool-call") {
                      return <AssistantActivityToolRow {...part} />;
                    }
                    if (part.type === "text") {
                      return <p>{part.text}</p>;
                    }
                    return null;
                  }}
                </MessagePrimitive.GroupedParts>
              </MessagePrimitive.Root>
            ) : null
          }
        </ThreadPrimitive.Messages>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}

describe("activity-timeline", () => {
  test("formats durations concisely", () => {
    expect(formatActivityDuration(250)).toBe("<1s");
    expect(formatActivityDuration(14_000)).toBe("14s");
    expect(formatActivityDuration(107_000)).toBe("1m 47s");
    expect(formatActivityDuration(120_000)).toBe("2m");
  });

  test("renders collapsed worked duration header for completed assistant turns", () => {
    const metadata: ActivityMessageMetadata = {
      durationMs: 107_000,
      finishedAt: "2026-12-02T11:16:00.000Z",
      toolMeta: {
        tc_1: { kind: "read", startedAt: "2026-12-02T11:15:00.000Z" },
        tc_2: { kind: "execute", startedAt: "2026-12-02T11:15:30.000Z" },
      },
    };

    const html = renderToStaticMarkup(
      <ActivityTimelineHarness
        messages={[
          {
            id: "msg-1",
            role: "assistant",
            metadata: { custom: metadata },
            content: [
              { type: "reasoning", text: "Checking repository structure" },
              {
                type: "tool-call",
                toolCallId: "tc_1",
                toolName: "read_file",
                args: { path: "apps/web/src/routes/_factory/chat.tsx" },
                result: "Showing lines 1-29",
              },
              {
                type: "tool-call",
                toolCallId: "tc_2",
                toolName: "run_command",
                args: { command: "vp run check" },
                result: "pass",
              },
              { type: "text", text: "Done." },
            ],
          },
        ]}
      />,
    );

    expect(html).toContain('data-slot="activity-timeline"');
    expect(html).toContain("Worked for 1m 47s");
    expect(html).toContain("Done.");
  });

  test("expands live activity timeline while streaming with summary and rows", () => {
    const html = renderToStaticMarkup(
      <ActivityTimelineHarness
        isRunning
        messages={[
          {
            id: "msg-live",
            role: "assistant",
            status: { type: "running" },
            content: [
              { type: "reasoning", text: "Inspecting registered factories" },
              {
                type: "tool-call",
                toolCallId: "tc_live",
                toolName: "list_factories",
                args: {},
              },
            ],
          },
        ]}
      />,
    );

    expect(html).toContain("Working…");
    expect(html).toContain("Read 1 source");
    expect(html).toContain("Inspecting registered factories");
    expect(html).toContain("list_factories");
  });
});
