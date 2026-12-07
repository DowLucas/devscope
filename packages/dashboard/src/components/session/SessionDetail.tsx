import { useEffect, useState } from "react";
import { useSearch } from "wouter";
import { motion } from "motion/react";
import { ArrowLeft, Clock, Wrench, MessageSquare, User, Sparkles, Lock, Zap, DollarSign } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { SessionTurnCard } from "./SessionTurnCard";
import { SessionFeedbackPanel } from "./SessionFeedbackPanel";
import { buildTurns } from "@/lib/buildTurns";
import type { SessionDetail as SessionDetailType, SessionTitle, SessionVisibility } from "@devscope/shared";
import type { SessionTurn, TokenSource } from "@devscope/shared";
import { parseUTC, formatTokenCount, formatCost } from "@/lib/utils";
import { apiFetch } from "@/lib/api";
import { ProjectLabel } from "@/components/ProjectLabel";
import { DeveloperName } from "@/components/ui/bot-badge";

// Costs are API list prices for the tokens used, not what a subscription plan pays.
const COST_SOURCE_HINT: Record<TokenSource, string> = {
  exact: "API-equivalent cost, summed from the session transcript",
  estimated: "API-equivalent cost, estimated from the session's events (recorded by an older plugin)",
  legacy: "Recorded by a plugin before 0.23.0, which counted only one API call. Replaced by an estimate once the session ends.",
};

interface SessionDetailProps {
  sessionId: string;
}

export function SessionDetail({ sessionId }: SessionDetailProps) {
  const [data, setData] = useState<SessionDetailType | null>(null);
  const [turns, setTurns] = useState<SessionTurn[]>([]);
  const [titles, setTitles] = useState<SessionTitle[]>([]);
  const [visibility, setVisibility] = useState<SessionVisibility>("activity");
  const [loadedSessionId, setLoadedSessionId] = useState<string | null>(null);
  const loading = loadedSessionId !== sessionId;
  const [now, setNow] = useState(() => Date.now());
  // ?turn=<prompt event id>: the turn a search result linked to.
  const highlightTurn = new URLSearchParams(useSearch()).get("turn");

  useEffect(() => {
    const currentId = sessionId;
    apiFetch(`/api/sessions/${sessionId}`)
      .then((r) => r.json())
      .then((d: SessionDetailType) => {
        setData(d);
        setTurns(buildTurns(d.events));
        setVisibility(d.visibility ?? "activity");
        setLoadedSessionId(currentId);
      })
      .catch(() => setLoadedSessionId(currentId));

    apiFetch(`/api/sessions/${sessionId}/titles`)
      .then((r) => r.json())
      .then((t: SessionTitle[]) => setTitles(t))
      .catch(() => {});
  }, [sessionId]);

  const endTime = data?.session?.endedAt ? parseUTC(data.session.endedAt) : null;
  useEffect(() => {
    if (endTime) return;
    const id = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(id);
  }, [endTime]);

  useEffect(() => {
    if (loading || !highlightTurn) return;
    // Wait a frame so the turn cards have mounted.
    const id = requestAnimationFrame(() =>
      document.getElementById(`turn-${highlightTurn}`)?.scrollIntoView({ behavior: "smooth", block: "start" }),
    );
    return () => cancelAnimationFrame(id);
  }, [loading, highlightTurn]);

  if (loading) {
    return (
      <div className="text-muted-foreground text-center py-12 text-sm">
        Loading session...
      </div>
    );
  }

  if (!data) {
    return (
      <div className="text-muted-foreground text-center py-12 text-sm">
        Session not found.
      </div>
    );
  }

  const { session } = data;
  const startTime = parseUTC(session.startedAt);
  const sessionEndTime = session.endedAt ? parseUTC(session.endedAt) : null;
  const durationMs = sessionEndTime ? sessionEndTime.getTime() - startTime.getTime() : now - startTime.getTime();
  const durationMin = Math.round(durationMs / 60000);

  const totalTools = turns.reduce((sum, t) => sum + t.toolCalls.length, 0);
  const totalFails = turns.reduce((sum, t) => sum + t.toolCalls.filter((tc) => tc.success === false).length, 0);

  const isSelfView = visibility === "self";
  // Owner, or a teammate the owner opted in to sharing with.
  const showDetails = visibility !== "activity";

  const sessionTokens = (session.totalInputTokens ?? 0) + (session.totalOutputTokens ?? 0);
  const sessionCost = session.estimatedCostUsd ?? 0;

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <button
          onClick={() => window.history.back()}
          className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground transition-colors"
        >
          <ArrowLeft className="h-4 w-4" />
          Back
        </button>
      </div>

      <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center justify-between mb-3">
              <div>
                <h2 className="text-lg font-semibold">
                  <ProjectLabel name={session.projectName} fallback="Private session" />
                </h2>
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <User className="h-3.5 w-3.5" />
                  <DeveloperName name={session.developerName} id={session.developerId} kind={session.developerKind} />
                </div>
              </div>
              <div className="flex items-center gap-2">
                {session.privacyMode === "private" && (
                  <Badge variant="outline" className="gap-1 text-amber-400 border-amber-400/30">
                    <Lock className="h-3 w-3" />
                    Private
                  </Badge>
                )}
                <Badge
                  variant={session.status === "active" ? "default" : "secondary"}
                  className={session.status === "active" ? "bg-emerald-600" : ""}
                >
                  {session.status}
                </Badge>
              </div>
            </div>

            <div className="grid grid-cols-3 md:grid-cols-6 gap-4 text-sm">
              <div className="flex items-center gap-2">
                <Clock className="h-3.5 w-3.5 text-muted-foreground" />
                <span>{durationMin}m</span>
              </div>
              {showDetails && (<>
              <div className="flex items-center gap-2">
                <MessageSquare className="h-3.5 w-3.5 text-muted-foreground" />
                <span>{turns.length} turns</span>
              </div>
              <div className="flex items-center gap-2">
                <Wrench className="h-3.5 w-3.5 text-muted-foreground" />
                <span>{totalTools} tools</span>
              </div>
              <div className="flex items-center gap-2 text-destructive">
                {totalFails > 0 && <span>{totalFails} failures</span>}
              </div>
              {/*
                Mission constraint (DEV-98): per-session tokens and cost show
                only to the owner and to teammates the owner opted in to
                sharing with (developers.share_details). They never appear in
                lists or rankings — aggregate surfaces (TokenUsageCards) only.
              */}
              {sessionTokens > 0 && (
                <div className="flex items-center gap-2">
                  <Zap className="h-3.5 w-3.5 text-muted-foreground" />
                  <span>{formatTokenCount(sessionTokens)} tokens</span>
                </div>
              )}
              {sessionCost > 0 && (
                <div
                  className="flex items-center gap-2"
                  title={COST_SOURCE_HINT[session.tokenSource ?? "exact"]}
                >
                  <DollarSign className="h-3.5 w-3.5 text-muted-foreground" />
                  <span>
                    {session.tokenSource === "estimated" ? "~" : ""}
                    {formatCost(sessionCost)}
                    {session.tokenSource === "legacy" && (
                      <span className="text-muted-foreground"> (undercounted)</span>
                    )}
                  </span>
                </div>
              )}
              </>)}
            </div>

            <p className="text-xs text-muted-foreground mt-2">
              {startTime.toLocaleString()}
              {endTime && ` - ${endTime.toLocaleString()}`}
            </p>
          </CardContent>
        </Card>
      </motion.div>

      {titles.length > 0 && (
        <Card>
          <CardContent className="p-4">
            <h3 className="flex items-center gap-2 text-sm font-medium mb-3">
              <Sparkles className="h-4 w-4 text-amber-400" />
              Session Focus Timeline
            </h3>
            <div className="space-y-2">
              {titles.map((t) => (
                <div key={t.id} className="flex items-baseline gap-3 text-sm">
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {new Date(t.generatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                  </span>
                  <span className="italic text-gray-300">{t.title}</span>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {!showDetails && (
        <div className="flex items-center gap-2 rounded-lg bg-muted/30 border border-border px-3 py-2 text-sm text-muted-foreground">
          <Lock className="h-4 w-4 shrink-0" />
          {session.developerName} isn't sharing this session with the team, so you can see
          that it happened but not what it was about.
        </div>
      )}

      {showDetails && titles.length === 0 && session.status === "active" && (
        <div className="flex items-center gap-2 rounded-lg bg-muted/30 border border-border px-3 py-2 text-xs text-muted-foreground">
          Session title generating...
        </div>
      )}

      {showDetails && (session.status === "ended" || durationMin >= 5) && (
        <Card>
          <CardContent className="p-4">
            <SessionFeedbackPanel
              sessionId={session.id}
              privacyMode={session.privacyMode ?? null}
              isSelfView={isSelfView}
            />
          </CardContent>
        </Card>
      )}

      {showDetails && <div className="space-y-3">
        <h3 className="text-sm font-medium text-muted-foreground">
          Conversation ({turns.length} turns)
        </h3>
        {[...turns].reverse().map((turn, i) => (
          <SessionTurnCard
            key={turn.prompt?.eventId ?? i}
            turn={turn}
            index={i}
            showContent={showDetails}
            highlighted={!!highlightTurn && turn.prompt?.eventId === highlightTurn}
          />
        ))}
        {turns.length === 0 && (
          <div className="text-muted-foreground text-center py-8 text-sm">
            No conversation turns recorded.
          </div>
        )}
      </div>}
    </div>
  );
}
