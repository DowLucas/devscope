import { useCallback, useEffect, useState } from "react";
import { Link } from "wouter";
import { Bot, Activity, Wrench, AlertTriangle, KeyRound, Share2, Loader2 } from "lucide-react";
import { toast } from "sonner";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Legend,
} from "recharts";
import type { BotsOverview, BotSummary, Session } from "@devscope/shared";
import { apiFetch } from "@/lib/api";
import { useDateRange } from "@/hooks/useDateRange";
import { DateRangePicker } from "@/components/ui/date-range-picker";
import { PageHeader } from "@/components/ui/page-header";
import { MetricCard } from "@/components/ui/metric-card";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { BotBadge } from "@/components/ui/bot-badge";
import { ProjectLabel } from "@/components/ProjectLabel";
import { ChartCard } from "@/components/insights/ChartCard";
import { ChartTooltip } from "@/components/insights/charts/ChartTooltip";
import { CHART_COLORS, AXIS_STYLE, GRID_STYLE } from "@/components/insights/charts/chartConfig";

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function relative(ts: string | null | undefined): string {
  if (!ts) return "never";
  const diff = Date.now() - new Date(ts).getTime();
  const m = Math.round(diff / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

function failureRate(b: { toolCalls: number; toolFailures: number }): string {
  return b.toolCalls > 0 ? `${((b.toolFailures / b.toolCalls) * 100).toFixed(1)}%` : "–";
}

/**
 * /dashboard/bots: automated sessions sent with bot API keys (agents, CI,
 * scheduled `claude -p` runs). Bots are kept out of team metrics; this is
 * where their activity is shown. Tokens and cost are only shown to a bot's
 * owner, or when the owner shares the bot's sessions with the team.
 */
export function BotsView() {
  const { days } = useDateRange();
  const [overview, setOverview] = useState<BotsOverview | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const json = (r: Response) => {
      if (!r.ok) throw new Error(String(r.status));
      return r.json();
    };
    Promise.all([apiFetch(`/api/bots?days=${days}`).then(json), apiFetch(`/api/bots/sessions?limit=25`).then(json)])
      .then(([o, s]) => {
        if (cancelled) return;
        setOverview(o as BotsOverview);
        setSessions(Array.isArray(s) ? (s as Session[]) : []);
        setError(false);
      })
      .catch(() => {
        // Never show a failed request as "no bots".
        if (!cancelled) setError(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [days, reload]);

  const refresh = useCallback(() => setReload((n) => n + 1), []);
  const totals = overview?.totals;
  const bots = overview?.bots ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Bots"
        description="Automated Claude Code sessions sent with bot API keys. They never count as the person who owns the key, and are left out of team metrics."
      >
        <div className="flex items-center gap-2">
          <Link
            href="/dashboard/account/api-keys"
            className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm hover:bg-accent"
          >
            <KeyRound className="h-3.5 w-3.5" />
            Create a bot key
          </Link>
          <DateRangePicker />
        </div>
      </PageHeader>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <MetricCard label="Bots" value={totals?.bots ?? 0} icon={Bot} />
        <MetricCard label="Active bot sessions" value={totals?.activeSessions ?? 0} icon={Activity} />
        <MetricCard label={`Bot sessions (${days} d)`} value={totals?.sessions ?? 0} icon={Wrench} />
        <MetricCard
          label="Bot tool failure rate"
          value={totals ? failureRate(totals) : "–"}
          icon={AlertTriangle}
        />
      </div>

      <ChartCard title="Bot activity per day" description="All bots together: sessions with activity and tool calls." loading={loading}>
        <ResponsiveContainer width="100%" height={260}>
          <BarChart data={overview?.daily ?? []}>
            <CartesianGrid {...GRID_STYLE} />
            <XAxis dataKey="day" {...AXIS_STYLE} tickFormatter={(v: string) => v.slice(5)} />
            <YAxis {...AXIS_STYLE} />
            <Tooltip content={ChartTooltip} />
            <Legend />
            <Bar dataKey="sessions" name="Sessions" fill={CHART_COLORS.primary} radius={[4, 4, 0, 0]} />
            <Bar dataKey="toolCalls" name="Tool calls" fill={CHART_COLORS.secondary} radius={[4, 4, 0, 0]} />
            <Bar dataKey="toolFailures" name="Tool failures" fill={CHART_COLORS.destructive} radius={[4, 4, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </ChartCard>

      <Card>
        <CardHeader>
          <CardTitle>Bots in this organization</CardTitle>
          <CardDescription>
            Usage (tokens, cost) shows for your own bots, and for bots whose owner shares their sessions.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading bots...
            </div>
          ) : error ? (
            <p className="py-4 text-sm text-destructive">Couldn't load bots. Try again in a moment.</p>
          ) : bots.length === 0 ? (
            <p className="py-4 text-sm text-muted-foreground">
              No bots yet. Create a bot key under Settings → API Keys and point an agent's DevScope plugin at it.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-muted-foreground">
                  <tr className="border-b">
                    <th className="py-2 pr-4 font-medium">Bot</th>
                    <th className="py-2 pr-4 font-medium">Owner</th>
                    <th className="py-2 pr-4 font-medium">Last active</th>
                    <th className="py-2 pr-4 font-medium text-right">Active</th>
                    <th className="py-2 pr-4 font-medium text-right">Sessions</th>
                    <th className="py-2 pr-4 font-medium text-right">Prompts</th>
                    <th className="py-2 pr-4 font-medium text-right">Tool calls</th>
                    <th className="py-2 pr-4 font-medium text-right">Failure rate</th>
                    <th className="py-2 pr-4 font-medium text-right">Tokens</th>
                    <th className="py-2 pr-4 font-medium text-right">Cost</th>
                    <th className="py-2 font-medium">Sharing</th>
                  </tr>
                </thead>
                <tbody>
                  {bots.map((b) => (
                    <BotRow key={b.id} bot={b} onChanged={refresh} />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Recent bot sessions</CardTitle>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading sessions...
            </div>
          ) : error ? (
            <p className="py-2 text-sm text-destructive">Couldn't load bot sessions.</p>
          ) : sessions.length === 0 ? (
            <p className="py-2 text-sm text-muted-foreground">No bot sessions yet.</p>
          ) : (
            <div className="space-y-2">
              {sessions.map((s) => (
                <Link
                  key={s.id}
                  href={`/dashboard/sessions/${s.id}`}
                  className="flex items-center justify-between rounded-lg border px-4 py-2.5 text-sm hover:bg-accent/50"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="font-medium">{(s as Session & { developerName?: string }).developerName}</span>
                    <BotBadge />
                    <span className="text-muted-foreground">in</span>
                    <ProjectLabel name={s.projectName} className="font-mono text-xs text-muted-foreground" />
                    {s.currentTitle && <span className="truncate text-muted-foreground">· {s.currentTitle}</span>}
                  </div>
                  <div className="flex shrink-0 items-center gap-3 text-xs text-muted-foreground">
                    <span className={s.status === "active" ? "text-emerald-500" : ""}>{s.status}</span>
                    <span>{relative(s.startedAt)}</span>
                  </div>
                </Link>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function BotRow({ bot, onChanged }: { bot: BotSummary; onChanged: () => void }) {
  const [saving, setSaving] = useState(false);

  async function toggleSharing() {
    setSaving(true);
    try {
      const res = await apiFetch(`/api/bots/${encodeURIComponent(bot.id)}/sharing`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ share_details: !bot.shareDetails }),
      });
      if (!res.ok) throw new Error();
      toast.success(bot.shareDetails ? `${bot.name}'s sessions are private to you again` : `${bot.name}'s sessions are shared with the team`);
      onChanged();
    } catch {
      toast.error("Failed to update sharing");
    } finally {
      setSaving(false);
    }
  }

  return (
    <tr className="border-b last:border-0">
      <td className="py-2.5 pr-4">
        <div className="flex items-center gap-1.5 font-medium">
          {bot.name}
          <BotBadge />
          {bot.liveKeys === 0 && (
            <span className="text-[10px] text-muted-foreground" title="Every key of this bot was revoked">
              revoked
            </span>
          )}
        </div>
      </td>
      <td className="py-2.5 pr-4 text-muted-foreground">{bot.mine ? "You" : bot.ownerName ?? "–"}</td>
      <td className="py-2.5 pr-4 text-muted-foreground">{relative(bot.lastSeen)}</td>
      <td className="py-2.5 pr-4 text-right tabular-nums">{bot.activeSessions}</td>
      <td className="py-2.5 pr-4 text-right tabular-nums">{bot.sessions}</td>
      <td className="py-2.5 pr-4 text-right tabular-nums">{bot.prompts}</td>
      <td className="py-2.5 pr-4 text-right tabular-nums">{bot.toolCalls}</td>
      <td className="py-2.5 pr-4 text-right tabular-nums">{failureRate(bot)}</td>
      <td className="py-2.5 pr-4 text-right tabular-nums">{bot.tokens == null ? "–" : formatTokens(bot.tokens)}</td>
      <td className="py-2.5 pr-4 text-right tabular-nums">{bot.costUsd == null ? "–" : `$${bot.costUsd.toFixed(2)}`}</td>
      <td className="py-2.5">
        {bot.mine ? (
          <button
            onClick={toggleSharing}
            disabled={saving}
            className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-accent disabled:opacity-50"
            title="Share this bot's sessions (prompts, tools, usage) with the team"
          >
            <Share2 className="h-3 w-3" />
            {bot.shareDetails ? "Shared" : "Private"}
          </button>
        ) : (
          <span className="text-xs text-muted-foreground">{bot.shareDetails ? "Shared" : "Private"}</span>
        )}
      </td>
    </tr>
  );
}
