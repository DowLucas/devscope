import { useBotScopeStore } from "@/stores/botScopeStore";

/** Adds include_bots=1 to API calls while the "Include bots" toggle is on. */
function withBotScope(url: string): string {
  if (!url.startsWith("/api/") || !useBotScopeStore.getState().includeBots) return url;
  if (/[?&]include_bots=/.test(url)) return url;
  return url + (url.includes("?") ? "&" : "?") + "include_bots=1";
}

export function apiFetch(url: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set("x-requested-with", "devscope-dashboard");
  return fetch(withBotScope(url), { ...init, headers, credentials: "include" });
}
