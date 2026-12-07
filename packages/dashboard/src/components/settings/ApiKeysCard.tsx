import { useCallback, useEffect, useState } from "react";
import { Key, Copy, Check, Trash2, Loader2, Bot, User } from "lucide-react";
import type { BotKeyInfo } from "@devscope/shared";
import { apiFetch } from "@/lib/api";
import { BotBadge } from "@/components/ui/bot-badge";
import { toast } from "sonner";
import { authClient } from "@/lib/auth-client";
import { useListApiKeys } from "@/hooks/useListApiKeys";
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  CardAction,
} from "@/components/ui/card";

const INSTALL_COMMAND =
  "curl -fsSL https://raw.githubusercontent.com/DowLucas/devscope-plugin/main/install.sh | bash";

function getServerUrl() {
  return (
    import.meta.env.VITE_API_BASE_URL ||
    (import.meta.env.DEV
      ? `${window.location.protocol}//${window.location.hostname}:6767`
      : window.location.origin)
  );
}

function CopyButton({
  text,
  label = "Copy",
  size = "sm",
}: {
  text: string;
  label?: string;
  size?: "sm" | "xs";
}) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    toast.success("Copied to clipboard");
    setTimeout(() => setCopied(false), 2000);
  }

  const sizeClasses =
    size === "xs"
      ? "px-2 py-1 text-xs gap-1"
      : "px-3 py-1.5 text-sm gap-1.5";

  return (
    <button
      onClick={handleCopy}
      className={`inline-flex items-center rounded-md border hover:bg-accent transition-colors ${sizeClasses}`}
    >
      {copied ? (
        <Check className="h-3 w-3 text-green-500" />
      ) : (
        <Copy className="h-3 w-3" />
      )}
      {label}
    </button>
  );
}

function SetupSnippet({ apiKey, botName }: { apiKey: string; botName?: string | null }) {
  const serverUrl = getServerUrl();
  const curlCmd = `curl -X POST ${serverUrl}/api/verify-connection -H "x-api-key: ${apiKey}"`;
  const botEnv = `DEVSCOPE_URL=${serverUrl} DEVSCOPE_API_KEY=${apiKey} claude -p "say hi"`;

  return (
    <div className="mt-4 space-y-3 rounded-lg border bg-muted/30 p-4">
      <p className="text-sm font-medium">Quick setup</p>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <p className="text-xs text-muted-foreground">
            1. Install the plugin
          </p>
          <CopyButton text={INSTALL_COMMAND} label="Copy" size="xs" />
        </div>
        <code className="block rounded-md border bg-muted px-3 py-2 text-xs font-mono break-all">
          {INSTALL_COMMAND}
        </code>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <p className="text-xs text-muted-foreground">
            2. Test your connection
          </p>
          <CopyButton text={curlCmd} label="Copy" size="xs" />
        </div>
        <code className="block rounded-md border bg-muted px-3 py-2 text-xs font-mono break-all">
          {curlCmd}
        </code>
      </div>

      {botName && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <p className="text-xs text-muted-foreground">
              3. Run {botName} with this key (the environment overrides the plugin's config file)
            </p>
            <CopyButton text={botEnv} label="Copy" size="xs" />
          </div>
          <code className="block rounded-md border bg-muted px-3 py-2 text-xs font-mono break-all">
            {botEnv}
          </code>
        </div>
      )}

      <p className="text-xs text-muted-foreground">
        When the installer prompts you, enter:{" "}
        <strong>Server URL:</strong>{" "}
        <code className="rounded bg-muted px-1 py-0.5 font-mono">
          {serverUrl}
        </code>
      </p>
    </div>
  );
}

interface ApiKeyInfo {
  id: string;
  name: string | null;
  start: string;
  expiresAt: string | null;
  [key: string]: unknown;
}

function KeyRow({
  apiKey,
  botName,
  onDelete,
}: {
  apiKey: ApiKeyInfo;
  /** Set for bot keys: events sent with it land on this bot, not on you. */
  botName?: string;
  onDelete: (id: string) => void;
}) {
  const [deleting, setDeleting] = useState(false);

  async function handleDelete() {
    if (!confirm("Delete this API key? This cannot be undone.")) return;
    setDeleting(true);
    try {
      await authClient.apiKey.delete({ keyId: apiKey.id });
      onDelete(apiKey.id);
      toast.success("API key deleted");
    } catch {
      toast.error("Failed to delete API key");
    } finally {
      setDeleting(false);
    }
  }

  const expires = apiKey.expiresAt
    ? `Expires ${new Date(apiKey.expiresAt).toLocaleDateString("en", { month: "short", day: "numeric", year: "numeric" })}`
    : "Never expires";

  return (
    <div className="flex items-center gap-3 rounded-lg border px-4 py-3">
      <Key className="h-4 w-4 shrink-0 text-muted-foreground" />
      <div className="flex flex-col min-w-0">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium truncate">
            {botName ?? (apiKey.name || "Untitled")}
          </span>
          {botName && <BotBadge />}
          <span className="text-sm text-muted-foreground truncate">
            {apiKey.start}******
          </span>
        </div>
        <span className="text-xs text-muted-foreground">
          {botName ? `Bot key: sessions count as ${botName}, never as you · ` : ""}
          {expires}
        </span>
      </div>
      <button
        onClick={handleDelete}
        disabled={deleting}
        className="ml-auto shrink-0 inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm text-muted-foreground hover:text-destructive hover:border-destructive/50 transition-colors disabled:opacity-50"
      >
        {deleting ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Trash2 className="h-3.5 w-3.5" />
        )}
        Delete
      </button>
    </div>
  );
}

export function ApiKeysCard() {
  const { data: apiKeys, isPending, refetch } = useListApiKeys();
  const [creating, setCreating] = useState(false);
  const [keyName, setKeyName] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [createdKey, setCreatedKey] = useState<string | null>(null);
  const [createdBotName, setCreatedBotName] = useState<string | null>(null);
  const [kind, setKind] = useState<"personal" | "bot">("personal");
  const [botKeys, setBotKeys] = useState<Map<string, string>>(new Map());

  const loadBotKeys = useCallback(async () => {
    try {
      const res = await apiFetch("/api/bot-keys");
      if (!res.ok) return;
      const rows = (await res.json()) as BotKeyInfo[];
      setBotKeys(new Map(rows.map((r) => [r.keyId, r.botName])));
    } catch {
      // Older server without bot keys: every key shows as personal.
    }
  }, []);

  useEffect(() => {
    void loadBotKeys();
  }, [loadBotKeys]);

  async function handleCreate() {
    if (kind === "bot" && !keyName.trim()) {
      toast.error("A bot key needs a bot name");
      return;
    }
    setCreating(true);
    try {
      let key: string | undefined;
      if (kind === "bot") {
        const res = await apiFetch("/api/bot-keys", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: keyName.trim() }),
        });
        const body = (await res.json().catch(() => ({}))) as { key?: string; error?: string };
        if (!res.ok) throw new Error(body.error ?? "Failed to create bot key");
        key = body.key;
      } else {
        const res = await authClient.apiKey.create({
          name: keyName || undefined,
        });
        key = (res as { data?: { key?: string } })?.data?.key;
      }
      if (!key) throw new Error("No key returned");
      setCreatedKey(key);
      setCreatedBotName(kind === "bot" ? keyName.trim() : null);
      setShowCreate(false);
      setKeyName("");
      await Promise.all([refetch(), loadBotKeys()]);
      toast.success(kind === "bot" ? "Bot key created" : "API key created");
    } catch (err) {
      toast.error(err instanceof Error && err.message !== "No key returned" ? err.message : "Failed to create API key");
    } finally {
      setCreating(false);
    }
  }

  function handleDelete() {
    refetch();
    void loadBotKeys();
  }

  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>API Keys</CardTitle>
          <CardDescription>
            Manage API keys for the DevScope plugin. Use a bot key for automated sessions, so they never count as you.
          </CardDescription>
        </div>
        {!showCreate && !createdKey && (
          <CardAction>
            <button
              onClick={() => setShowCreate(true)}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
            >
              <Key className="h-4 w-4" />
              Create API Key
            </button>
          </CardAction>
        )}
      </CardHeader>

      <CardContent className="space-y-4">
        {/* Create form */}
        {showCreate && (
          <div className="rounded-lg border p-4 space-y-3">
            <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Key type">
              {([
                ["personal", User, "Personal key", "Your own Claude Code sessions. They count as you."],
                ["bot", Bot, "Bot key", "Automation: agents, CI, scheduled claude -p runs. Sessions land on a separate bot, never on you, and stay out of team metrics."],
              ] as const).map(([value, Icon, title, text]) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={kind === value}
                  onClick={() => setKind(value)}
                  className={
                    "flex flex-col items-start gap-1 rounded-md border p-3 text-left transition-colors " +
                    (kind === value ? "border-primary bg-primary/5" : "hover:bg-accent")
                  }
                >
                  <span className="flex items-center gap-1.5 text-sm font-medium">
                    <Icon className="h-3.5 w-3.5" />
                    {title}
                  </span>
                  <span className="text-xs text-muted-foreground">{text}</span>
                </button>
              ))}
            </div>
            <div className="space-y-1.5">
              <label htmlFor="new-key-name" className="text-sm font-medium">
                {kind === "bot" ? "Bot name" : "Key name"}{" "}
                <span className="text-muted-foreground">{kind === "bot" ? "(required)" : "(optional)"}</span>
              </label>
              <input
                id="new-key-name"
                type="text"
                maxLength={kind === "bot" ? 60 : undefined}
                placeholder={kind === "bot" ? "e.g. Oppy" : "e.g. My Laptop"}
                value={keyName}
                onChange={(e) => setKeyName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleCreate();
                }}
                className="w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={handleCreate}
                disabled={creating || (kind === "bot" && !keyName.trim())}
                className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                {creating ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Key className="h-4 w-4" />
                )}
                Generate
              </button>
              <button
                onClick={() => {
                  setShowCreate(false);
                  setKeyName("");
                }}
                className="rounded-md border px-4 py-2 text-sm hover:bg-accent transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* Newly created key display + curl */}
        {createdKey && (
          <div className="rounded-lg border border-green-500/30 bg-green-500/5 p-4 space-y-3">
            <div className="flex items-center gap-2 text-green-600 dark:text-green-400">
              <Check className="h-4 w-4" />
              <span className="text-sm font-medium">
                {createdBotName ? `Bot key for ${createdBotName} created` : "API key created"}
              </span>
            </div>

            <div className="space-y-1.5">
              <label className="text-sm font-medium">Your API Key</label>
              <div className="flex items-center gap-2">
                <code className="flex-1 rounded-md border bg-muted px-3 py-2 text-sm font-mono break-all">
                  {createdKey}
                </code>
                <CopyButton text={createdKey} label="Copy" />
              </div>
              <p className="text-xs text-amber-500 dark:text-amber-400">
                This key is only shown once. Copy it now.
              </p>
            </div>

            <SetupSnippet apiKey={createdKey} botName={createdBotName} />

            <button
              onClick={() => {
                setCreatedKey(null);
                setCreatedBotName(null);
              }}
              className="rounded-md border px-4 py-2 text-sm hover:bg-accent transition-colors"
            >
              Done
            </button>
          </div>
        )}

        {/* Existing keys list */}
        {isPending ? (
          <div className="flex items-center gap-2 py-4 text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span className="text-sm">Loading keys...</span>
          </div>
        ) : apiKeys && apiKeys.length > 0 ? (
          <div className="space-y-2">
            {apiKeys.map((key) => (
              <KeyRow key={key.id} apiKey={key} botName={botKeys.get(key.id)} onDelete={handleDelete} />
            ))}
          </div>
        ) : (
          !createdKey && (
            <p className="text-sm text-muted-foreground py-2">
              No API keys yet. Create one to connect the DevScope plugin.
            </p>
          )
        )}
      </CardContent>
    </Card>
  );
}
