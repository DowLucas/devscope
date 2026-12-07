import type { DeveloperKind } from "@devscope/shared";

/** Bot developer ids are `bot:<org>:<slug>` (migration 059); kind is the authority when present. */
export function isBotDeveloper(dev: { kind?: DeveloperKind | null; developerKind?: DeveloperKind | null; id?: string; developerId?: string }): boolean {
  const kind = dev.kind ?? dev.developerKind;
  if (kind) return kind === "bot";
  const id = dev.id ?? dev.developerId ?? "";
  return id.startsWith("bot:");
}
