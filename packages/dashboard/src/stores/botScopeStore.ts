import { create } from "zustand";

const STORAGE_KEY = "devscope.includeBots";

function initial(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Whether team metrics include bot developers (migration 059). Off by default:
 * the server leaves bots out of metrics unless a request sends include_bots=1,
 * which apiFetch adds while this is on. Lists (live feed, sessions,
 * developers, topology) always show bots, with a badge.
 */
interface BotScopeState {
  includeBots: boolean;
  setIncludeBots: (v: boolean) => void;
}

export const useBotScopeStore = create<BotScopeState>((set) => ({
  includeBots: initial(),
  setIncludeBots: (v) => {
    try {
      localStorage.setItem(STORAGE_KEY, v ? "1" : "0");
    } catch {
      // Private mode: keep it for this tab only.
    }
    set({ includeBots: v });
  },
}));
