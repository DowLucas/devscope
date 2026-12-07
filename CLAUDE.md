# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What is DevScope

A real-time monitoring dashboard for Claude Code developer sessions. A Claude Code plugin (bash hooks) sends events to a backend API, which broadcasts them via WebSocket to a React dashboard.

## Commands

```bash
# Development (runs backend + dashboard concurrently)
bun run dev

# Individual packages
bun run dev:backend          # Backend on :6767 with hot reload
bun run dev:dashboard        # Dashboard on :5173 with Vite HMR

# Dashboard build & lint
cd packages/dashboard
bun run build                # tsc -b && vite build
bun run lint                 # eslint

# Backend tests
cd packages/backend
bun test
```

## Architecture

**Bun monorepo** with 3 packages under `packages/`:

- **shared** — TypeScript types (`DevscopeEvent`, `Developer`, `Session`, `EventPayload` variants). This is the contract between all packages.
- **backend** — Bun + Hono REST API + WebSocket server. Uses `Bun.sql` (built-in PostgreSQL client) with connection pooling. Runs on port 6767.
- **dashboard** — React 19 + Vite + TailwindCSS 4 + Zustand. Proxies `/api` and `/ws` to backend in dev.

The **plugin** (Bash hooks for Claude Code) lives in a separate repo: [`DowLucas/devscope-plugin`](https://github.com/DowLucas/devscope-plugin).

## Event Flow

Plugin hook → `POST /api/events` → backend persists to PostgreSQL + broadcasts via WebSocket → dashboard Zustand store updates → React components re-render.

WebSocket message types: `event.new`, `session.update`, `developer.update`.

## Key Patterns

**snake_case API responses**: PostgreSQL queries return snake_case column names (`developer_id`, `started_at`, `project_name`). The shared TypeScript types use camelCase. Dashboard components must handle both — see `SessionTimeline.tsx` (defines its own snake_case interface) and `DeveloperCards.tsx` (uses fallback access `dev.lastSeen ?? (dev as any).last_seen`).

**Async database layer**: All DB operations use `Bun.sql` tagged templates (async/Promise-based). Every query function, route handler, and background job uses `async/await`. Schema is managed via SQL migration files in `packages/backend/src/db/migrations/`.

**Dashboard imports**: Use `@/` path alias (maps to `src/`). E.g., `import { useActivityStore } from "@/stores/activityStore"`.

**UI components**: Shadcn/ui with Radix primitives in `src/components/ui/`. Icons from `lucide-react`. Animations via `motion/react` (Framer Motion).

**State**: Single Zustand store (`activityStore`) holds events (max 200), developers, active sessions, and connection status. WebSocket hook (`useWebSocket.ts`) populates it.

**Developer identity**: The plugin derives developer ID as `SHA256(git config user.email)`. This is the primary key linking developers to sessions.

**Bun.sql array parameters**: `IN (${array})` DOES NOT WORK — Bun.sql serializes JS arrays as a single comma-separated string, silently matching zero rows. Use the `inList()` helper in `packages/backend/src/db/queries.ts` which builds safe `IN (...)` clauses via `Sql.unsafe()`. Same issue affects `sql.array()` + `= ANY()`.

**Better Auth API keys**: The `apikey` table uses `referenceId` (not `userId`) for the key owner. `auth.api.verifyApiKey()` returns `result.key.referenceId`. The `member` table uses camelCase column names (`"userId"`, `"organizationId"`).

**Org-scoped queries**: Dashboard API routes use `orgScopeMiddleware` which reads `session.activeOrganizationId`, resolves developer IDs from `organization_developer` table, and passes them as `orgDeveloperIds` on the Hono context. Plugin developers are auto-linked to the API key owner's org on event ingestion (`autoLinkDeveloperToOrg` in `services/developerLink.ts`).

**Zustand init defaults**: `teamStore.loading` must default to `true`. If `false`, AuthGuard sees `!teamLoading && !currentTeam` before org data loads and redirects to `/onboarding`.

## REST API

| Endpoint | Method | Purpose |
|---|---|---|
| `/api/events` | POST | Ingest event from plugin |
| `/api/events/recent?limit=N` | GET | Recent events (default 50), redacted per viewer (see Team visibility) |
| `/api/developers` | GET | All developers + active session counts |
| `/api/sessions` | GET | All sessions with event counts; each carries `visibility` and is redacted for the viewer |
| `/api/sessions/active` | GET | Active sessions only (same redaction) |
| `/api/sessions/:id` | GET | Session + events, with `visibility`; `activity` viewers get empty payloads |
| `/api/privacy/consent/preferences` | GET/PUT | The caller's own `share_details` ("Share my sessions with my team") |
| `/api/similar/prompts?q=&kind=prompt\|response&limit=` | GET | Semantically similar past turns from the caller's and opted-in teammates' sessions, with outcomes |
| `/api/similar/sessions/:id?limit=` | GET | Sessions similar to a given session |
| `/api/similar/search?q=&mode=hybrid\|keyword\|semantic&field=both\|prompt\|response&project=&from=&to=&all_origins=&limit=` | GET | Session search (dashboard `/dashboard/search`, plugin `/devscope:search`): keyword ranking over `prompt_turns.search_tsv` fused with prompt and response KNN by reciprocal rank; snippets mark matches with « »; degrades to keyword-only when embeddings are down. Same scope as `/prompts` |
| `/api/similar/search/projects` | GET | Project names with searchable turns, for the search filter |
| `/api/similar/error` | POST | "This error came up before" recall for the plugin's PostToolUseFailure hook: caller's own earlier sessions, similarity ≥ 0.92, and the input of the first same-tool call that succeeded within 30 min (often the fix); fails open |
| `/api/similar/skill-chains` | GET | Caller's learned skill sequences, cached by the plugin at session start for next-skill hints |
| `/api/similar/preflight` | POST | "You've asked this before" recall for the plugin's prompt hook: caller's own sessions only, similarity ≥ 0.9, earlier than 2 h ago, fails open to an empty result |
| `/api/live/team-skills` | GET | Active team skills of the caller's org (`triggerPhrases`, rendered SKILL.md `content`), for the devscope-live mod to match typed prompts |
| `/api/live/nudge?session_id=` | GET | Takes the friction nudge event ingestion recorded for the caller's session (held 2 min, in memory); the mod shows it as a band |
| `/api/live/next-prompts` | POST | `{session_id, after?, project?, limit?}`: next prompts that worked after similar prompts (similarity ≥ 0.8; own + opted-in sessions, next human turn with no tool failures and not labelled down; `up` labels and merged PRs boost), or a project's opening prompts without `after`. Only habits are suggested (`NEXT_PROMPTS` in `services/nextPrompts.ts`): at most 5 words / 60 chars, not a bare reply (`yes`, `a`, `2`, `continue`, …), worked in ≥ 2 separate sessions (≥ 3 for openings) and in ≥ 60% of those it appeared in; usually the answer is empty, by design. Returns only `{text, project}`: a teammate's own labels and session titles rank results but never leave the server; empty without embeddings |
| `/api/live/labels` | POST | `{session_id, turn_started_at, label: up\|partial\|down, source: explicit\|implicit}`: a turn outcome label (`turn_labels`, matched to the nearest turn within 2 min at read time) |
| `/api/live/vcs` | POST | `{session_id, kind: commit\|pr, ref, repo_remote?}`: a commit or PR the session produced (`session_vcs_links`) |
| `/api/live/vcs/open-prs?repo_remote=` | GET | The caller's PR links in that repo still unknown/open and not checked for an hour; the mod resolves them with `gh` |
| `/api/live/vcs/status` | POST | `{ref, state: open\|merged\|closed, merged_at?, closed_at?}`: PR state for the caller's own links |
| `/api/ai/voice-models` | GET | `{models}`: the voices this server offers (`TTS_SERVICES` names), default first |
| `/api/ai/voice-summary` | POST | Spoken text for the plugin's voice features (`trigger`, `project`, optional `tool`/`detail`/`last_message`/`session_id`/`label`), starting with the session's label (`project, topic` from the caller's own session title, else branch; a sent `label` is reused as is, so the name never changes) and returning it as `label`: one sentence for the announcer, or with `trigger: "reply"` a summary of Claude's reply for `/devscope:voice auto`, as detailed as the optional `length` asks (`short` one sentence ≤ 20 words, `normal` 2-3 sentences ≤ 50 words, `long` 4-6 sentences ≤ 110 words; `REPLY_LENGTHS`); stateless, only token usage is recorded as `voice_summary`. The plugin never calls it for `private` sessions |
| `/api/ai/voice-audio` | POST | That text (or one piece of a `/devscope:voice explain` explanation) as WAV (`text`, optional `model` = a `TTS_SERVICES` name, Kokoro `voice`, `speed`, `volume`, `pad_ms` trailing silence, default 400), rewritten as a canonical PCM WAV with real sizes (`services/wav.ts`), voiced by the homelab speech services; 503 when none is configured or all fail, so the plugin falls back to a local voice. Own 20/min bucket, no Gemini budget |
| `/api/sessions/usage/backfill` | POST | Exact token usage per transcript and model from `/devscope:backfill-usage` (`{items: [{transcriptId, sessionId?, byModel}]}`, max 500); only the caller's own sessions are updated, the rest are counted as `skipped` |
| `/api/commands/summary?days=&scope=team\|me&group=signature\|program&project=&limit=` | GET | Bash commands by time the sessions waited on them, with p50/p95/max duration, failures, background/moved counts and the period before for comparison (see Command timing) |
| `/api/commands/trend?days=&scope=&group=&project=&command=&bucket=day\|week` | GET | One command's (or all commands') runs, p50/p95 and time waited per day or week |
| `/api/commands/projects?days=` | GET | Projects with command runs the caller may see, for the project filter |
| `/api/bot-keys` | GET/POST | The caller's bot API keys in the active org; POST `{name}` mints one (key returned once). Session auth only, so a key can never mint a key |
| `/api/bot-keys/:keyId` | DELETE | Revoke one of the caller's bot keys (deletes the better-auth key; the bot keeps its history) |
| `/api/bots?days=` | GET | Bots dashboard: the org's bots with sessions, prompts, tool calls/failures, live key count; tokens and cost only for the caller's own bots or bots that share. Daily activity of all bots together |
| `/api/bots/sessions?limit=&developerId=` | GET | Recent bot sessions, redacted per viewer like `/api/sessions` |
| `/api/bots/:developerId/sharing` | PUT | `{share_details}`: owner shares a bot's sessions with the team |
| `/api/health` | GET | Health check + WS client count |
| `/ws` | WS | Real-time event stream |

## Local dev: making API calls

Two flavors of auth — pick one per route:

- **API key (`x-api-key` header)** — the plugin path. Required by `/api/events` and the plugin-accessible routes (`/api/ai`, `/api/insights`, `/api/patterns`, `/api/playbooks`, `/api/skills`, `/api/topology`, `/api/workflow-profiles`, `/api/friction`, `/api/sessions`, `/api/similar`, `/api/live`, `/api/commands`). Keys are minted via better-auth's `auth.api.createApiKey({ body: { userId, name } })`; the dashboard exposes this at Settings → API Keys, but there's no UI before you have a session.
- **Session cookie** — what the dashboard uses. Sign-in via `/api/auth/sign-in/email` returns a session cookie. Most dashboard routes go through `orgScopeMiddleware`, which reads `session.activeOrganizationId` to scope queries.

Two traps that bite manual testers:

1. **Local API-key minting has no helper out of the box.** `install.sh` is a prod marketplace flow.
2. **Sign-in leaves `activeOrganizationId: null`.** The WS upgrade reads it, and a null org means `addClient(ws, undefined)` — the client lands in no org bucket and broadcasts go nowhere (`clients` stays at 0 for `/api/health` even with an open socket). The dashboard fixes this for you by calling `auth.api.setActiveOrganization` post-login; manual testers must POST `/api/auth/organization/set-active` with an `Origin: <BASE>` header (CSRF) before the WS handshake.

**Use the dev-bootstrap script instead** — it handles both:

```bash
DATABASE_URL=postgres://devscope:devscope@localhost:5432/devscope \
  bun run packages/backend/scripts/dev-bootstrap.ts
```

It is idempotent and per-run:

- Ensures an admin user (default `admin@devscope.local`) and an org with that user as owner.
- Updates any existing `auth_session` rows for the user with `activeOrganizationId` so already-open browser sessions get WS broadcasts.
- Mints a fresh API key (the script never persists the key to disk; the printed value is the only copy).
- Prints a sample `curl` for `/api/events` and the `DEVSCOPE_URL`/`DEVSCOPE_API_KEY` env to point a Claude Code session at the local stack.

Override defaults via flags: `--email=`, `--password=`, `--org=`, or via env (`DEVSCOPE_ADMIN_EMAIL`, `DEVSCOPE_ADMIN_PASSWORD`, `DEVSCOPE_ORG_NAME`). Dev-only — do not check minted keys into the repo.

## Plugin & Marketplace

The plugin lives in a **separate repo**: [`DowLucas/devscope-plugin`](https://github.com/DowLucas/devscope-plugin). It is not part of this monorepo.

The standalone repo acts as both the plugin source and its own marketplace:
- `.claude-plugin/plugin.json` — plugin manifest (name, version)
- `.claude-plugin/marketplace.json` — marketplace manifest (makes the repo discoverable as a marketplace)

Users install with:
```bash
claude plugin marketplace add DowLucas/devscope-plugin   # Add marketplace source
claude plugin install devscope                            # Install plugin
```

Or the one-liner: `bash <(curl -fsSL https://raw.githubusercontent.com/DowLucas/devscope-plugin/main/install.sh)`

### Versioning & Releases

**Version bumps are required** for users to get updates. Claude Code caches plugins by version at `~/.claude/plugins/cache/<marketplace>/<plugin>/<version>/`.

To release:
1. Bump `version` in **both** `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json` (versions must match)
2. Push to `main`
3. Users run `claude plugin update devscope` (restart required)

**Both files must be bumped** — `plugin.json` defines the plugin version and `marketplace.json` advertises it. If only one is bumped, `claude plugin update` won't pick up the new code.

### Useful CLI Commands

```bash
claude plugin list                                        # List installed plugins
claude plugin marketplace list                            # List marketplace sources
claude plugin update devscope                             # Update plugin (after version bump)
```

## Two AI models, split by job

The backend calls two providers, and the split is deliberate:

- **Gemini** (`src/ai/gemini.ts`) generates prose: reports, insights, session titles, chat answers.
- **TypeSafe System One / Jev** (`src/ai/typesafe.ts`) answers typed questions — `Choice`, `Score`, `Noul` — and returns probabilities plus calibrated confidence. It produces **no free text at all**.

That second property is the reason it is used on the mission-critical surfaces. The ethics rules below are enforced on Gemini output by prompt instructions plus a post-hoc grounding check, because a text model can always drift. A model with no text channel cannot emit a developer name in the first place, so moving a decision to TypeSafe converts an advisory guard into a structural one.

**Every TypeSafe call site must have a fallback.** `askSystemOne` never throws; it returns `null` on a missing key, timeout, rate limit, or any API error, and the caller drops back to its previous behaviour. TypeSafe's published rate limits are explicitly volatile, so availability is best-effort everywhere and especially on the live hook path.

Surfaces using it:

| Surface | Question type | Fallback when unavailable |
|---|---|---|
| `jobs/sessionIntentClassification.ts` | one `Choice` per session, fanned out into one request | Gemini JSON prompt |
| `ai/grounding/semanticLeak.ts` (via `validator.ts`) | `Noul` + `Score` | lexical roster/shape checks alone |
| `ai/detection/successClaim.ts` | two `Noul` per session | `detectHallucinatedSuccess` regex |
| `ai/detection/stuckness.ts` (nudge gate) | `Score` | send the nudge, as before |
| `ai/grounding/injectionScreen.ts` | `Noul` per term | pass terms through unscreened |
| `ai/detection/recoveryQuality.ts` (Workflow DNA) | one `Score` per failure episode, fanned out | heuristic `recovery_speed` |

Conventions:

- **Fail open, never silently closed.** An unavailable guard must leave behaviour exactly as strong as before, never weaker and never disabled.
- **Code answers facts, the model answers language.** `hallucinatedSuccessWorkflow.ts` is the reference: code decides from the event log whether a verification tool ran, and only the "does this text claim success" half goes to the model.
- **Decompose broad judgments.** Prefer several atomic questions combined in code over one question that weighs multiple factors. Adding questions to a request barely changes latency, since all questions are evaluated in parallel against one shared `state`.
- **Confidence is a second axis.** `CONFIDENCE.floor` (0.5) is the "model is genuinely unsure" line; gate riskier actions higher. `Noul` answers carry no confidence field, so gate on distance from 0.5 via `noulDecisiveness`.
- **Privacy gate.** Anything sending ingested developer content to TypeSafe runs only on content already allowed to leave the box. `assertScreenable` is the tripwire; private-mode sessions never persist `content_text` upstream.

**Workflow DNA is self-only.** `recovery_quality` and the `by_intent` slices are model judgments about one developer's behaviour. They are acceptable only because `/api/workflow-profiles/me` returns them to that developer alone, against anonymous team averages. Never expose them per developer to anyone else, and never feed them into reports, insights or rankings. Per-intent team averages are withheld below `TEAM_INTENT_MIN_DEVELOPERS` (3) so a small team's average cannot be solved back to a colleague's numbers.

Verify against the live API with `bun run scripts/typesafe-smoke.ts`.

## Semantic retrieval

Every prompt and response is embedded so similar past work can be found by meaning, not keywords.

- **Turns** (`prompt_turns`, migration 045) are derived from events: one `prompt.submit` plus the last `response.complete` before the next prompt, with the tool activity in between as the outcome (`tool_calls`, `tool_failures`, `tools_used`, `duration_ms`). A turn is built only once settled (a later prompt, session end, or 10 minutes after its last response), cascades away when retention purges its prompt event, and is purged if its session later switches to private. Per-turn tokens are deliberately absent (see Token accounting).
- **Embeddings** (`turn_embeddings`, `session_embeddings`) come from a local model on the homelab's Ollama (`ai/embeddings.ts`, default `qwen3-embedding:0.6b`, 1024-dim). Nothing leaves the box. A session vector is the mean of its prompt vectors. `model` is part of the key, so switching models re-embeds alongside rather than mixing incomparable vectors; changing `EMBEDDING_DIM` needs a migration.
- **Indexing** runs in `jobs/semanticIndexing.ts` every 60 s off the hook path; `scripts/semantic-backfill.ts --write` runs the same idempotent pass in a loop for history. Both take one Postgres advisory lock, so they never index concurrently. A text the embedder rejects on its own is recorded in `turn_embedding_failures` and skipped. The embed client never throws: when Ollama is down the job retries next tick and the API answers 503.
- **Env:** `EMBEDDING_URL` (unset disables the feature), `EMBEDDING_MODEL`, `DISABLE_SEMANTIC_INDEXING=1`.
- **Postgres image:** pgvector needs `docker/postgres.Dockerfile` (`postgres:17.9-alpine` + pgvector), published as `ghcr.io/dowlucas/devscope-postgres` by `.github/workflows/postgres-image.yml`. It must stay on Alpine: the prod data directory has `en_US.utf8` collation under musl, and a Debian/glibc image (e.g. `pgvector/pgvector`) sorts text differently and silently invalidates existing text indexes. Migration 045 is a guarded no-op when pgvector is missing, so an out-of-order deploy boots fine but the feature stays off; roll out the database image first, then set `EMBEDDING_URL`.
- **Error recall** (`error_embeddings`, migration 047): every non-private `tool.fail` with an `errorMessage` of 20+ chars is embedded by the same job, after turns. `prepareErrorText` masks directories (keeps the file name), hex ids and long numbers so the same failure in another file or run lands close by. Rejected messages go to `error_embedding_failures`.
- **Skill chains:** `getSkillChains` learns "after skill A the user next runs B" from the order of `Skill` tool calls per session (count ≥ 3, share ≥ 0.25, top 2 per skill). Computed on request; no table.
- **Session search** (`/api/similar/search`, `db/sessionSearchQueries.ts`): migration 053 adds a generated `search_tsv` (`'simple'` config, prompt weighted A, response B; 054 is its GIN index). Each lexeme of 3+ characters becomes a prefix match, so half-typed identifiers hit. Semantic hits are cut at similarity 0.6 and 0.12 below the best hit (`SEARCH` in `routes/similar.ts`): KNN always returns neighbours, and nonsense queries score 0.55-0.64 with `qwen3-embedding:0.6b`. Results deep-link to `/dashboard/sessions/:id?turn=<prompt event id>`.
- **Pairing caveat:** turns are paired by order within a session, not by `promptId` (only newer plugin versions send it). `response.complete` is main-thread only, so this is reliable.

## Token accounting

Session tokens and cost (migration 055, `db/tokenUsageQueries.ts`). Costs are **API-equivalent list prices**, not what a subscription plan pays; a heavy Max user runs thousands of dollars a month on this measure.

- **Exact path (plugin 0.23.0+):** `scripts/token_usage.py` in the plugin sums every API call in the transcript and its subagent transcripts, per model, splitting 5-minute and 1-hour cache writes. The totals ride on `response.complete` / `session.end` as `usageSnapshot` and land in `session_token_usage` per (session, transcript, model). A DevScope session spans several Claude Code transcripts across `/clear`, resume and compact, hence the transcript key. Values are cumulative, so each field only moves up (`GREATEST`).
- **Legacy path (older plugins):** `tokenUsage` is the usage of the transcript's **last API call only**, not a running total. `updateSessionTokens` kept its per-segment peak, which stored roughly one call per session, ~40x below the real figure (measured 2026-10-06). It still runs for old plugins, marks the session `token_source = 'legacy'` and never touches exact or estimated sessions.
- **Estimates:** `estimateUsage` rebuilds a legacy session from the per-turn `tokenUsage` (context size at the end of each turn) and tool counts per turn. Calibrated against 24 transcripts: total within 2%, single sessions 0.4x-2.2x, main thread only. `jobs/tokenEstimation.ts` estimates legacy sessions that ended in the last 2 days (`DISABLE_TOKEN_ESTIMATION=1` turns it off); `scripts/token-backfill.ts` (dry run by default, `--write`) does history. Exact data always replaces an estimate.
- **`sessions.token_source`:** `exact` | `estimated` | `legacy` | NULL (no usage). `sessions.total_*` / `estimated_cost_usd` are the roll-up every query reads; `total_cache_creation_tokens` is 5m + 1h writes.
- **Backfill from disk:** `/devscope:backfill-usage` uploads exact totals for transcripts still on the developer's machine. Claude Code deletes transcripts after `cleanupPeriodDays` (30 by default), so older sessions keep the estimate.
- **Pricing:** `token_cost_usd()` and the rows in 055; runbook in `packages/backend/docs/token-pricing.md`. Sessions with no `model` (pre-037) are priced at the `*` fallback (Sonnet-4 rates), which understates Opus-era usage.

## Command timing

How long the Bash commands Claude runs take, per project and over time (`command_runs`, migration 058,
`db/commandQueries.ts`, `routes/commands.ts`, dashboard `components/commands/`).

- **Rows** come from Bash `tool.complete` / `tool.fail` at ingestion (`recordCommandRun`, in
  `runPostInsertHandlers`, so it never blocks or fails ingestion). Key: Claude Code's `tool_use_id` (plugin
  0.38.0+), else `event:<event id>` with `legacy_timing` set. `wait_ms` is the event's `duration` (Claude
  Code's `duration_ms` since plugin 0.38.0; before that the plugin's own timer, which mixed up parallel
  calls); the start is the event timestamp minus it.
- **Signature, never the command.** The plugin sends `commandSignature` (`_ds_command_signature`: quotes and
  heredocs removed; program + up to two plain words only for programs that take subcommands, the third only
  after a group word like `run`/`compose`/`pr`; any other program alone; private mode the program only).
  `cleanSignature` re-checks the shape and the same subcommand list (`MULTI`, keep in sync with the
  plugin's `multi`) and falls back to the program, and private sessions store the program whatever was sent. Older plugins only have `toolSubcommand` (the first word).
- **Background commands.** PostToolUse fires when a command is backgrounded (`run_in_background` →
  `background`; a timeout or the user → `moved`), so the row starts as `running` with `duration_ms` NULL. The
  plugin finds the settling in the transcript (`queue-operation` enqueue of a `<task-notification>`) at Stop
  and SessionEnd and sends `command.background_complete`; `settleBackgroundCommands` updates only the
  sender's own running rows, by `tool_use_id` (not session).
- **Privacy.** No developer or project column: both come from `sessions` at read time, so retention
  anonymization applies, and the row cascades away with its event. Reads aggregate by command and project
  only; a signature or project is named only for sessions the viewer may see (`visibleSessionSql`), the rest
  count under their program, and a `project` filter matches only visible sessions. `scope=me` is the
  caller's own ids in the org (no `developerId` parameter).
- **Backfill:** `scripts/command-runs-backfill.ts` (dry run by default, `--write`) runs stored Bash events
  through `recordCommandRun`; idempotent.

## Bot API keys

Keys for automated Claude Code sessions (agents, CI, scheduled `claude -p` runs), so automation never counts as
the human who owns the key (migration 059, `services/botKeys.ts`, `routes/botKeys.ts`, dashboard `/dashboard/bots`).

- **Bot-ness comes from the key, never the plugin.** `POST /api/bot-keys` mints a better-auth key and records its id
  in `bot_api_keys` (a side table, not `apikey.metadata`, which the owner could rewrite through better-auth).
  `requireApiKeyOrSession` looks the key up and sets `apiKeyBot`; the bot's org is the org the key was made in, and
  the key stops working (401) if its owner leaves that org.
- **Identity:** events from a bot key land on `bot:<orgId>:<slug>` (`developers.kind = 'bot'`, empty email), linked
  through `organization_developer` and never through `user_developer_link`. A new key with the same bot name in the
  same org continues the same bot (rotation); a name belongs to the member who created it first (409 for others).
- **Self vs viewer ids** (`services/visibility.ts`): `getSelfDevIds` is who the caller is (a person's linked ids, or
  the bot alone for a bot key) and scopes "my" views, hook endpoints and personal settings. `getViewerDevIds` adds
  the bots a person owns, for visibility only, so an owner reads their bots' sessions in full.
- **Metrics exclude bots by default.** `orgScopeMiddleware` puts people only in `orgDeveloperIds` unless the route is
  mounted with `{ bots: "include" }` (sessions, developers, events/recent, topology, bots), the request sends
  `include_bots=1` (the dashboard's "People only / Including bots" toggle on Metrics, Projects, Incidents and
  Commands), or it is made with a bot key. `orgAllDeveloperIds` keeps everyone for single-session lookups. Jobs that
  build team artifacts (AI insights, digests, coaching, workflow profiles, tooling health, pattern mining) use
  `getOrgHumanDeveloperIds`; retention, session titles and tool topology include bots. There are no seats or billing;
  `USER_LIMIT` counts `auth_user` rows, which bots never create.
- **Plugin:** nothing to change. `DEVSCOPE_API_KEY` in the environment overrides the config file, so
  `DEVSCOPE_API_KEY=<bot key> claude -p "..."` is enough.

## Server voice

The plugin's voice announcer speaks through `/api/ai/voice-audio`, so users get a natural voice without installing a model. Both voice endpoints live in `routes/voice.ts` (mounted under `/api/ai`; the Gemini guard and rate limiter are shared with `routes/ai.ts` via `routes/aiGuards.ts`).

- **Services:** the voice is **Chatterbox Turbo** (350M) on the homelab's Intel Arc B580, a small server in the deployment stack (`/opt/stacks/devscope/chatterbox`, built locally, Intel PyTorch XPU) that speaks the same OpenAI-compatible `/v1/audio/speech` and does speed with ffmpeg atempo and volume as a gain. **Kokoro** (Kokoro-FastAPI CPU image) stays as the fallback. Both run on the internal network only, never exposed. `ai/tts.ts` never throws and returns null when neither answers.
- **Env:** `TTS_SERVICES` (named services in order, `chatterbox=http://chatterbox:8880,kokoro=http://kokoro:8880`: the first is the default voice, the rest fallbacks; a request's `model` names the one to try first, which is how `/devscope:voice model kokoro` works), or the older unnamed `TTS_URL` + `TTS_FALLBACK_URL` (neither set disables the feature), `TTS_PRIMARY_TIMEOUT_MS` (how long every service but the last gets, default 10000), `TTS_VOICE` (Kokoro voice, default `am_michael`; Chatterbox ignores it), `TTS_SPEED` (default `1.2`; the plugin sends its own, also 1.2 by default), `TTS_VOLUME` (default `2`: Kokoro's `volume_multiplier`, and Chatterbox's baseline gain), `TTS_MODEL` (default `kokoro`).
- **Why a fallback:** the B580 is shared with Ollama. While Ollama's 9B model runs, Chatterbox slows about 8x (a 15 s summary took about 40 s); its server answers 503 at once when busy, and the backend gives it `TTS_PRIMARY_TIMEOUT_MS`, so Kokoro speaks instead. The voice then differs for that sentence, which is the trade for not waiting.
- **Pronunciation:** `services/speakable.ts` rewrites every voiced text (and every voice summary) before Kokoro reads it: word-like acronyms (JSON as jay-son, README, YAML), file extensions (`voice dot jay-son`), version numbers, units after numbers (`5s`, `150ms`, `1.2x`, `30m`), `e.g.`/`vs`, and camel/snake/PascalCase identifiers. All-caps acronyms (API, CLI, PR) and vowel-less short words (npm, jq) are left alone: Kokoro already spells them, and spacing letters out reads "A" as the article. Check a spelling against Kokoro's phonemizer: `POST http://kokoro:8880/dev/phonemize {"text", "language": "a"}`.
- **Privacy:** what is voiced is either the text the backend itself wrote, or a spoken explanation Claude wrote for `/devscope:explain` (sent in pieces of at most 440 characters, the next one fetched while the current one plays). The plugin never sends `private` sessions here; they use a local voice. Nothing is stored.

## Ethics & Design Principles

DevScope exists to improve **team workflow and tooling** — not to monitor, rank, or compare individual developers.

**Core principles:**
- **No individual surveillance**: Never build features that track, rank, or compare individual developer activity, productivity, or output. Activity data is for understanding team-wide patterns and tooling health.
- **No developer comparisons**: Dashboards and reports must present aggregate team metrics only. Leaderboards, individual heatmaps and per-developer workload charts are not acceptable. A teammate's individual sessions may show as active or ended (the `activity` view below), but never roll that up into per-person presence, uptime or availability tracking.
- **Tooling focus, not people focus**: When surfacing problems (e.g., high failure rates), attribute them to sessions, tools, or projects — never to individuals.
- **AI guardrails**: LLM prompts must explicitly instruct against including individual developer names, rankings, or performance comparisons in generated insights and reports.
- **Consent-first**: Developers opt in via plugin installation. Privacy mode (`DEVSCOPE_PRIVACY=standard`) is the default. Data collection should be minimal and transparent.

**Team visibility (`developers.share_details`):** what a viewer sees of a session is decided in one place, `services/visibility.ts` (`resolveVisibility`, `redactSessionRow`, `redactEvent`):

- `self` — the viewer owns the session: everything.
- `shared` — the owner turned on "Share my sessions with my team" and the session is not plugin-`private`: everything the owner sees (projects, titles, prompts, tool inputs/results, responses, AI debriefs, tokens/cost), minus the local `transcriptPath`.
- `activity` — anything else (the default): name, status, event count and timing only. Session rows go through an allowlist, event payloads are emptied, project/title are null.

It is evaluated at read time with the owner's current setting, so turning sharing off hides history immediately. Every route or broadcast that returns data about another developer's session must go through these helpers:

- **Live updates** about a session (`event.new`, `session.title.update`, `alert.triggered`, `friction.alert`, session `ai.report.completed`) go through `broadcastSessionUpdate`: the owner's own WebSocket connections get the full message, teammates the redacted one or nothing.
- **Aggregates** that name projects pool sessions the viewer may not see under a `NULL` project ("Private projects") via `visibleSessionSql` / `visibleSessionPredicate` (`db/utils.ts`). Org-wide artifacts (digests, tooling-health snapshots and alerts, team AI reports/insights) use an empty viewer list, i.e. only shared sessions are named.
- **Content** (file paths, commands, error text) in AI chat tools, team reports/insights and failure clusters comes only from the viewer's own and opted-in developers (`getSearchableDevIds` / `getSharingDeveloperIds`). AI chat per-developer breakdowns are self-only, like `gateSelfDeveloperId`.
- CLAUDE.md snapshots and friction alerts are filtered by their session's visibility.

`orgDeveloperIds` of `[]` means an org with no developers and matches nothing; only `undefined` (internal jobs) is unscoped. Tokens and cost may show on a shared session's own page but never in lists, leaderboards or rankings.

**Semantic retrieval:** `/api/similar/prompts`, `/api/similar/search`, `/api/similar/sessions/:id` and `/api/live/next-prompts` search the caller's own sessions plus those of teammates who opted in (`getSearchableDevIds`). Results carry session, project and outcome only, never developer identity. `private` sessions are never indexed.

When in doubt, ask: "Does this feature help the team improve their tools and workflow, or does it enable monitoring individuals?" Only build the former.

## Docker & Deployment

### Docker Commands

```bash
# Production (Caddy with auto-TLS on :80/:443)
docker compose -f docker-compose.yml up --build

# Development (Vite HMR on :5173, backend on :6767, override auto-merges)
docker compose up --build
```

### Files

`docker/backend.Dockerfile`, `docker/caddy.Dockerfile`, `docker/Caddyfile`, `docker/dashboard.Dockerfile` (dev only), `docker/nginx/nginx.conf` (legacy/dev), `docker-compose.yml`, `docker-compose.override.yml`.

### Dockerfile Structure

Both `backend.Dockerfile` and `dashboard.Dockerfile` follow the same multi-stage pattern:

1. **Base stage**: `FROM oven/bun:1` with `WORKDIR /app`
2. **Install stage**: Copy root `package.json`, `bun.lock`, `tsconfig.base.json`, then each workspace `packages/*/package.json` (shared, backend, dashboard). Run `bun install --frozen-lockfile`. Bun validates the full workspace graph — missing any `package.json` fails the install.
3. **Build stage**: Copy all source, run `bun run build`
4. **Production stage**: Copy build output, expose port, set healthcheck

Key patterns:
```dockerfile
COPY package.json bun.lock tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/backend/package.json packages/backend/
COPY packages/dashboard/package.json packages/dashboard/
```

### Healthcheck

Backend Dockerfile uses: `HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD curl -f http://localhost:6767/api/health || exit 1`

### Environment

- `DATABASE_URL` — PostgreSQL connection string (set automatically by compose)
- `POSTGRES_PASSWORD` — defaults to `devscope`
- `DOMAIN` — for Caddy auto-TLS, defaults to `localhost`
- `GC_CORS_ORIGIN` — allowed CORS origins
- `VITE_PROXY_TARGET` — proxy target for Vite dev server, defaults to `localhost:6767`

### Production Deployment

Production runs on a self-hosted Docker host, exposed via Cloudflare Tunnel (no inbound ports).

**Deploy pipeline:**
1. Push to `main` → `.github/workflows/ci.yml` runs tests/lint/typecheck, then builds `docker/production.Dockerfile` and pushes `ghcr.io/dowlucas/devscope-backend:latest` + `:<sha>` to GHCR.
2. Watchtower polls GHCR every 5 minutes on the production host and restarts the `devscope-backend` container in-place when a new `:latest` digest appears. The container is labeled `com.centurylinklabs.watchtower.enable=true` to opt in.
3. Postgres runs alongside the backend in the same compose stack; it is **not** managed by Watchtower and is upgraded manually.

**Rolling back:** pin the compose `image:` to a specific `:<sha>` tag (all images are immutable by SHA on GHCR) and `docker compose up -d backend`. Watchtower will leave the pinned tag alone.

Operational specifics (host address, SSH, file paths, secrets) live in `DEPLOY.local.md` (gitignored).
