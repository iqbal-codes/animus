import {
  BotIcon,
  ClipboardListIcon,
  Code2Icon,
  FlaskConicalIcon,
  GitPullRequestIcon,
  HistoryIcon,
  ScanEyeIcon,
} from "lucide-react";

export const agentIconChoices = [
  { value: "bot", label: "Robot", Icon: BotIcon },
  { value: "planner", label: "Clipboard", Icon: ClipboardListIcon },
  { value: "code", label: "Code", Icon: Code2Icon },
  { value: "flask", label: "Flask", Icon: FlaskConicalIcon },
  { value: "reviewer", label: "Review", Icon: ScanEyeIcon },
  { value: "review", label: "Pull request", Icon: GitPullRequestIcon },
  { value: "retrospective", label: "History", Icon: HistoryIcon },
];

const iconAliases = new Map([
  ["orchestrator", "bot"],
  ["pm", "planner"],
  ["fullstack", "code"],
  ["developer", "code"],
  ["qa", "flask"],
]);

export function getAgentIcon(agentId: string, icon?: string) {
  const key = icon || agentId;
  return (
    agentIconChoices.find((choice) => choice.value === (iconAliases.get(key) ?? key))?.Icon ??
    BotIcon
  );
}

export const agentColorChoices = [
  { value: "var(--info)", label: "Blue" },
  { value: "var(--warning)", label: "Amber" },
  { value: "var(--success)", label: "Green" },
  { value: "var(--chart-4)", label: "Violet" },
  { value: "var(--chart-5)", label: "Coral" },
  { value: "var(--muted-foreground)", label: "Gray" },
];

const defaultAgentColors = new Map([
  ["orchestrator", "var(--info)"],
  ["pm", "var(--warning)"],
  ["planner", "var(--warning)"],
  ["qa", "var(--success)"],
  ["fullstack", "var(--chart-4)"],
  ["developer", "var(--chart-4)"],
  ["reviewer", "var(--chart-5)"],
  ["retrospective", "var(--muted-foreground)"],
]);

export function getAgentColor(agentId: string, index: number, color?: string) {
  return (
    color ||
    defaultAgentColors.get(agentId) ||
    agentColorChoices[index % agentColorChoices.length]!.value
  );
}
