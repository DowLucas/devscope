import { Bot } from "lucide-react";
import type { DeveloperKind } from "@devscope/shared";
import { isBotDeveloper } from "@/lib/developerKind";

/** Small "bot" pill shown next to a bot developer's name. */
export function BotBadge({ className = "" }: { className?: string }) {
  return (
    <span
      title="Automated sessions sent with a bot API key"
      className={
        "inline-flex items-center gap-0.5 rounded-full border border-violet-500/40 bg-violet-500/10 px-1.5 py-0 text-[10px] font-medium leading-4 text-violet-500 dark:text-violet-300 align-middle " +
        className
      }
    >
      <Bot className="h-2.5 w-2.5" />
      bot
    </span>
  );
}

/** A developer's name, with the bot badge when it is a bot. */
export function DeveloperName({
  name,
  id,
  kind,
}: {
  name: string | null | undefined;
  id?: string;
  kind?: DeveloperKind | null;
}) {
  return (
    <>
      {name}
      {isBotDeveloper({ id, kind }) && <BotBadge className="ml-1" />}
    </>
  );
}
