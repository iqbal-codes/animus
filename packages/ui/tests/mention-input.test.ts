import { describe, expect, test } from "bun:test";

import {
  filterTriggerItems,
  parseStringToMentionDoc,
  serializeMentionDocToString,
  type MentionTriggerConfig,
} from "../src/components/rich-text/mention-input";

const TRIGGERS: readonly MentionTriggerConfig[] = [
  {
    char: "@",
    label: "Agents",
    pluginKey: "agents",
    items: [
      { id: "planner", label: "Planner" },
      { id: "fullstack", label: "Fullstack" },
      { id: "qa", label: "QA" },
    ],
    serialize: (id) => `\`${id}\``,
  },
  {
    char: "/",
    label: "Tools",
    pluginKey: "tools",
    items: [
      { id: "promote_pr_ready", label: "promote_pr_ready" },
      { id: "settle_run", label: "settle_run" },
    ],
    serialize: (id) => `\`${id}\``,
  },
];

describe("InlineMentionInput serialization", () => {
  test("hydrates backticked and bare @agent /tool tokens and round-trips to markdown", () => {
    const input =
      "Spawn `planner` and @qa with `ticket`, then call /promote_pr_ready and `settle_run`.";
    const doc = parseStringToMentionDoc(input, TRIGGERS);
    const mentions = (doc.content[0]?.content ?? []).filter(
      (node: Record<string, unknown>) => node.type === "inlineMention",
    );

    expect(mentions.map((m: Record<string, unknown>) => m.attrs)).toEqual([
      { triggerChar: "@", id: "planner" },
      { triggerChar: "@", id: "qa" },
      { triggerChar: "/", id: "promote_pr_ready" },
      { triggerChar: "/", id: "settle_run" },
    ]);

    const serialized = serializeMentionDocToString(doc, TRIGGERS);
    expect(serialized).toBe(
      "Spawn `planner` and `qa` with `ticket`, then call `promote_pr_ready` and `settle_run`.",
    );
  });

  test("ranks exact and prefix id matches ahead of description substring matches", () => {
    const items = [
      {
        id: "fullstack",
        label: "Fullstack Engineer",
        description: "Implements changes and addresses review/QA findings.",
      },
      {
        id: "qa",
        label: "QA Engineer",
        description: "Executes post-implementation verification.",
      },
      {
        id: "qa-lead",
        label: "QA Lead",
        description: "Coordinates verification.",
      },
    ];

    const ranked = filterTriggerItems(items, "qa");
    expect(ranked.map((item) => item.id)).toEqual(["qa", "qa-lead", "fullstack"]);
  });
});
