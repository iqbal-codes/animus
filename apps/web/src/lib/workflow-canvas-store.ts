import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";

export interface CanvasPoint {
  x: number;
  y: number;
}

export interface CanvasViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface WorkflowCanvasPrefsEntry {
  positions: Record<string, CanvasPoint>;
  viewport?: CanvasViewport;
  showMiniMap?: boolean;
  interactionMode?: "select" | "pan";
}

interface WorkflowCanvasPrefsState {
  entries: Record<string, WorkflowCanvasPrefsEntry>;
  setNodePosition: (key: string, nodeId: string, pos: CanvasPoint) => void;
  setNodePositions: (key: string, positions: Record<string, CanvasPoint>) => void;
  replaceNodePositions: (key: string, positions: Record<string, CanvasPoint>) => void;
  setViewport: (key: string, viewport: CanvasViewport) => void;
  setShowMiniMap: (key: string, showMiniMap: boolean) => void;
  setInteractionMode: (key: string, interactionMode: "select" | "pan") => void;
  resetLayout: (key: string) => void;
}

export function buildWorkflowCanvasPrefsKey(params: {
  userKey?: string | null;
  factoryId: string;
  workflowId: string;
}): string {
  const user = params.userKey?.trim() || "local";
  return `${user}::${params.factoryId}::${params.workflowId || "unsaved"}`;
}

const memoryStorage = new Map<string, string>();
const safeStorage: StateStorage = {
  getItem: (name) => {
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        return window.localStorage.getItem(name);
      }
    } catch {
      // Fallback to in-memory storage
    }
    return memoryStorage.get(name) ?? null;
  },
  setItem: (name, value) => {
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        window.localStorage.setItem(name, value);
        return;
      }
    } catch {
      // Fallback to in-memory storage
    }
    memoryStorage.set(name, value);
  },
  removeItem: (name) => {
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        window.localStorage.removeItem(name);
        return;
      }
    } catch {
      // Fallback to in-memory storage
    }
    memoryStorage.delete(name);
  },
};

export const useWorkflowCanvasStore = create<WorkflowCanvasPrefsState>()(
  persist(
    (set) => ({
      entries: {},
      setNodePosition: (key, nodeId, pos) =>
        set((state) => {
          const prev = state.entries[key] ?? { positions: {} };
          return {
            entries: {
              ...state.entries,
              [key]: {
                ...prev,
                positions: {
                  ...prev.positions,
                  [nodeId]: { x: Math.round(pos.x), y: Math.round(pos.y) },
                },
              },
            },
          };
        }),
      setNodePositions: (key, positions) =>
        set((state) => {
          const prev = state.entries[key] ?? { positions: {} };
          const rounded: Record<string, CanvasPoint> = {};
          for (const [id, p] of Object.entries(positions)) {
            rounded[id] = { x: Math.round(p.x), y: Math.round(p.y) };
          }
          return {
            entries: {
              ...state.entries,
              [key]: {
                ...prev,
                positions: { ...prev.positions, ...rounded },
              },
            },
          };
        }),
      setViewport: (key, viewport) =>
        set((state) => {
          const prev = state.entries[key] ?? { positions: {} };
          return {
            entries: {
              ...state.entries,
              [key]: {
                ...prev,
                viewport,
              },
            },
          };
        }),
      replaceNodePositions: (key, positions) =>
        set((state) => ({
          entries: {
            ...state.entries,
            [key]: { ...state.entries[key], positions },
          },
        })),
      setShowMiniMap: (key, showMiniMap) =>
        set((state) => {
          const prev = state.entries[key] ?? { positions: {} };
          return {
            entries: {
              ...state.entries,
              [key]: {
                ...prev,
                showMiniMap,
              },
            },
          };
        }),
      setInteractionMode: (key, interactionMode) =>
        set((state) => {
          const prev = state.entries[key] ?? { positions: {} };
          return {
            entries: {
              ...state.entries,
              [key]: {
                ...prev,
                interactionMode,
              },
            },
          };
        }),
      resetLayout: (key) =>
        set((state) => {
          const prev = state.entries[key];
          if (!prev) return state;
          return {
            entries: {
              ...state.entries,
              [key]: {
                ...prev,
                positions: {},
                viewport: undefined,
              },
            },
          };
        }),
    }),
    {
      name: "animus:workflow-canvas-prefs:v1",
      storage: createJSONStorage(() => safeStorage),
    },
  ),
);
