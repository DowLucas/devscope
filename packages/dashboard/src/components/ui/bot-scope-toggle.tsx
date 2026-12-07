import { Bot, Users } from "lucide-react";
import { useBotScopeStore } from "@/stores/botScopeStore";

/**
 * "People only" / "Including bots" switch for metric pages. The label always
 * says which one the numbers on the page are, so org-wide totals are never
 * ambiguous about automation.
 */
export function BotScopeToggle() {
  const includeBots = useBotScopeStore((s) => s.includeBots);
  const setIncludeBots = useBotScopeStore((s) => s.setIncludeBots);
  return (
    <button
      type="button"
      onClick={() => setIncludeBots(!includeBots)}
      aria-pressed={includeBots}
      title={
        includeBots
          ? "Numbers include sessions sent with bot API keys. Click to count people only."
          : "Bots (sessions sent with bot API keys) are left out. Click to include them."
      }
      className={
        "inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors " +
        (includeBots
          ? "border-violet-500/50 bg-violet-500/10 text-violet-600 dark:text-violet-300"
          : "text-muted-foreground hover:bg-accent")
      }
    >
      {includeBots ? <Bot className="h-3.5 w-3.5" /> : <Users className="h-3.5 w-3.5" />}
      {includeBots ? "Including bots" : "People only"}
    </button>
  );
}
