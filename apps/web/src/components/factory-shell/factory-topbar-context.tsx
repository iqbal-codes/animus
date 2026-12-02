import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

const DEFAULT_TOPBAR_TITLE = "Animus";
const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

interface TitleEntry {
  owner: symbol;
  title: string | undefined;
}

interface FactoryTopbarContextValue {
  title: string;
  actionsContainer: HTMLDivElement | null;
  activeActionsOwner: symbol | null;
  setActionsContainer: (node: HTMLDivElement | null) => void;
  setTitleEntry: (owner: symbol, title: string | undefined) => void;
  removeTitleEntry: (owner: symbol) => void;
  registerActionsOwner: (owner: symbol) => void;
  unregisterActionsOwner: (owner: symbol) => void;
}

const FactoryTopbarContext = createContext<FactoryTopbarContextValue | null>(null);

export function FactoryTopbarProvider({ children }: { children: ReactNode }) {
  const [titleStack, setTitleStack] = useState<TitleEntry[]>([]);
  const [actionsOwners, setActionsOwners] = useState<symbol[]>([]);
  const [actionsContainer, setActionsContainer] = useState<HTMLDivElement | null>(null);

  const setTitleEntry = useCallback((owner: symbol, title: string | undefined) => {
    setTitleStack((prev) => {
      const existingIndex = prev.findIndex((entry) => entry.owner === owner);
      if (existingIndex === -1) {
        return [...prev, { owner, title }];
      }
      if (prev[existingIndex]?.title === title) {
        return prev;
      }
      const next = [...prev];
      next[existingIndex] = { owner, title };
      return next;
    });
  }, []);

  const removeTitleEntry = useCallback((owner: symbol) => {
    setTitleStack((prev) => {
      if (!prev.some((entry) => entry.owner === owner)) {
        return prev;
      }
      return prev.filter((entry) => entry.owner !== owner);
    });
  }, []);

  const registerActionsOwner = useCallback((owner: symbol) => {
    setActionsOwners((prev) => {
      if (prev[prev.length - 1] === owner) {
        return prev;
      }
      return [...prev.filter((id) => id !== owner), owner];
    });
  }, []);

  const unregisterActionsOwner = useCallback((owner: symbol) => {
    setActionsOwners((prev) => {
      if (!prev.includes(owner)) {
        return prev;
      }
      return prev.filter((id) => id !== owner);
    });
  }, []);

  const rawTitle = titleStack[titleStack.length - 1]?.title;
  const title = rawTitle && rawTitle.trim().length > 0 ? rawTitle.trim() : DEFAULT_TOPBAR_TITLE;
  const activeActionsOwner = actionsOwners[actionsOwners.length - 1] ?? null;

  const value = useMemo<FactoryTopbarContextValue>(
    () => ({
      title,
      actionsContainer,
      activeActionsOwner,
      setActionsContainer,
      setTitleEntry,
      removeTitleEntry,
      registerActionsOwner,
      unregisterActionsOwner,
    }),
    [
      title,
      actionsContainer,
      activeActionsOwner,
      setTitleEntry,
      removeTitleEntry,
      registerActionsOwner,
      unregisterActionsOwner,
    ],
  );

  return <FactoryTopbarContext.Provider value={value}>{children}</FactoryTopbarContext.Provider>;
}

export function useFactoryTopbar() {
  const ctx = useContext(FactoryTopbarContext);
  return {
    title: ctx?.title ?? DEFAULT_TOPBAR_TITLE,
    setActionsContainer: ctx?.setActionsContainer,
  };
}

/**
 * Registers the active route's page title in `FactoryTopbar`.
 * Safe under React StrictMode double-mounts and TanStack Router overlapping transitions
 * where the destination route mounts before the outgoing route unmounts.
 */
export function useFactoryTopbarTitle(title: string | undefined) {
  const ctx = useContext(FactoryTopbarContext);
  const setTitleEntry = ctx?.setTitleEntry;
  const removeTitleEntry = ctx?.removeTitleEntry;
  const ownerRef = useRef<symbol | null>(null);
  if (ownerRef.current === null) {
    ownerRef.current = Symbol("factory-topbar-title");
  }
  const owner = ownerRef.current;

  useIsoLayoutEffect(() => {
    if (!setTitleEntry) return;
    setTitleEntry(owner, title);
  }, [owner, setTitleEntry, title]);

  useIsoLayoutEffect(() => {
    if (!removeTitleEntry) return;
    return () => {
      removeTitleEntry(owner);
    };
  }, [owner, removeTitleEntry]);
}

/**
 * Portals route-specific action controls into the right side of `FactoryTopbar`.
 * Preserves React context (such as TanStack Form `Form` context) while preventing
 * overlapping route transitions or StrictMode double-mounts from clobbering or
 * duplicating topbar actions.
 */
export function FactoryTopbarActions({ children }: { children: ReactNode }) {
  const ctx = useContext(FactoryTopbarContext);
  const registerActionsOwner = ctx?.registerActionsOwner;
  const unregisterActionsOwner = ctx?.unregisterActionsOwner;
  const ownerRef = useRef<symbol | null>(null);
  if (ownerRef.current === null) {
    ownerRef.current = Symbol("factory-topbar-actions");
  }
  const owner = ownerRef.current;

  useIsoLayoutEffect(() => {
    if (!registerActionsOwner || !unregisterActionsOwner) return;
    registerActionsOwner(owner);
    return () => {
      unregisterActionsOwner(owner);
    };
  }, [owner, registerActionsOwner, unregisterActionsOwner]);

  if (!ctx?.actionsContainer || ctx.activeActionsOwner !== owner) {
    return null;
  }

  return createPortal(children, ctx.actionsContainer);
}
