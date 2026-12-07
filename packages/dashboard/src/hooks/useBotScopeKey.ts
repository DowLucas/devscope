import { useBotScopeStore } from "@/stores/botScopeStore";

/** Remount key for a page's data components: they refetch when the scope changes. */
export function useBotScopeKey(): string {
  return useBotScopeStore((s) => (s.includeBots ? "with-bots" : "people"));
}
