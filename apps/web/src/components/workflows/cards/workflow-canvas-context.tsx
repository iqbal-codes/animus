import { createContext, useContext } from "react";
import type {
  AnimusAgentConfig,
  AnimusBuiltinActionDescriptor,
  AnimusTriggerConfig,
  AnimusWorkflowDefinition,
  AnimusWorkflowStage,
  AnimusWorkflowTransitionTarget,
  AnimusWorkflowValidationIssue,
} from "@/lib/animus-client";
import type { ProjectedCanvasNode } from "../workflow-model";

export interface PortActivationInfo {
  nodeId: string;
  handleId: string;
  kind: "source" | "target";
  label?: string;
}

export interface WorkflowCanvasEditContextValue {
  readOnly: boolean;
  definition: AnimusWorkflowDefinition;
  triggers: AnimusTriggerConfig[];
  agents: AnimusAgentConfig[];
  actions: AnimusBuiltinActionDescriptor[];
  validationIssues: AnimusWorkflowValidationIssue[];
  activeStageIds: string[];
  pendingStageIds: string[];
  pendingConnection: { sourceNodeId: string; sourceHandle: string } | null;
  validTargetNodeIds: Set<string>;
  onPortActivate?: (info: PortActivationInfo) => void;
  onSelectNode?: (nodeId: string) => void;
  onDeleteNode?: (nodeId: string) => void;
  onUpdateStage?: (stageId: string, nextStage: AnimusWorkflowStage) => void;
  onUpdateTrigger?: (triggerId: string, nextTrigger: AnimusTriggerConfig) => void;
  onRemoveTrigger?: (triggerId: string) => void;
  onLaunchManualTrigger?: (trigger: AnimusTriggerConfig) => void;
  onUpdateTransitionOwner?: (
    node: ProjectedCanvasNode,
    nextTransition: AnimusWorkflowTransitionTarget,
  ) => void;
  onToggleOnError?: (stageId: string, enabled: boolean) => void;
  onSetStartStage?: (stageId: string) => void;
}

const WorkflowCanvasEditContext = createContext<WorkflowCanvasEditContextValue | null>(null);

export const WorkflowCanvasEditProvider = WorkflowCanvasEditContext.Provider;

export function stopCanvasPointer(e: React.SyntheticEvent) {
  e.stopPropagation();
}

export function useWorkflowCanvasEdit(): WorkflowCanvasEditContextValue | null {
  return useContext(WorkflowCanvasEditContext);
}
