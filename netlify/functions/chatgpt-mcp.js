// netlify/functions/chatgpt-mcp.js
//
// Inner Sanctum — ChatGPT MCP Bridge
// Phase 8: Public SAGE Tools + Protected League Link + Lineup Recommendation
// Phase 9: Draft Outlook (context-free Draft SAGE signals)
//
// LIVE READ-ONLY TOOLS:
//
//   get_player_profile
//   compare_players
//   get_weekly_rankings
//   get_linked_league          (OAuth protected)
//   get_lineup_recommendation  (OAuth protected)
//   get_waiver_recommendations (OAuth protected)
//   get_draft_outlook
//
// PRODUCTION DATA SOURCE:
//
//   /.netlify/functions/weekly-sage-rankings
//   /.netlify/functions/adp                    (get_draft_outlook only)
//   Blobs "opportunity-intel" / "context-intel" (get_draft_outlook only)
//
// IMPORTANT:
// This function does NOT:
// - recalculate SAGE
// - expose SAGE formulas or proprietary methodology
// - expose private league/roster data without OAuth authorization
// - modify Inner Sanctum data
// - fabricate missing player information
// - create a second fantasy-ranking system
// - invent generic/standard lineup requirements when the linked
//   league's own captured settings don't clearly specify them
// - create a new draft score, or fabricate live-draft state
//   (currentPick/nextUserPick) for get_draft_outlook -- that tool
//   deliberately never touches draft-market-profile.js,
//   draft-scarcity-profile.js, or draft-sage-synthesis.js's
//   buildRecommendation(), all of which require real live-draft
//   signals this MCP bridge has no way to supply. It reuses only the
//   two Draft SAGE pillars that are genuinely context-free:
//   draft-opportunity-profile.js (unmodified) and the existing
//   "context-intel" cache's already-built contextProfile field --
//   the same production intelligence Draft Command Center's own
//   sage-recommend.js reads, minus the pieces that need a live draft.

const rookieModuleLoadStart = performance.now();

const {
  createMcpHandler,
  McpServer
} = require("@modelcontextprotocol/server");

const { z } = require("zod");
const crypto = require("crypto");
const { resolveCurrentNFLWeek } = require("./_current-nfl-week.js");

// ONE roster identity resolver for every Super SAGE consumer (moved verbatim
// from this file into the shared module).
const {
  normalizePlayerName,
  stripGenerationalSuffix,
  normalizeTeamCode,
  matchRosterEntryToSageRow
} = require("./_super-sage-roster-identity.js");

// ONE Super SAGE decision authority (shared with the website).
const { decideSharedLineup } = require("./_super-sage-lineup-service.js");
const { buildEvidence: buildRookieEvidence, hash: rookieHash } = require("./_super-sage-shadow-llm.js");
const { runFastReview: runRookieReview } = require("./_super-sage-shadow-fast-review.js");
const { readSavedReview } = require("./_rookie-saved-review.js");
const { readOwnedFrozenEvidence } = require("./_rookie-frozen-evidence-reader.js");
const { finishRookieResponse } = require("./_rookie-response-timing.js");
const { runNextDrill } = require("./_super-sage-rookie-drill.js");
const {
  toCustomerAnswer,
  customerAnswerText,
  toMcpStartersFromRecord
} = require("./_super-sage-lineup-presenters.js");
const { readCachedWeeklySchedule } = require("./_weekly-sage-schedule-cache.js");
const { buildKickoffIndex, decisionCutoff } = require("./_super-sage-kickoff.js");
const { loadObservedOpportunity, normalizeName: normalizeProducerName } = require("./_super-sage-opportunity-evidence.js");
const { buildWeekPostmortem, postmortemText } = require("./_super-sage-postmortem-presenter.js");

const {
  connectLambda,
  getStore
} = require("@netlify/blobs");

const {
  cleanRankingText,
  isUnavailableRosterStatus
} = require("./inner-sanctum-ranking-normalizers");

const {
  recordSageFunnelEvent
} = require("./_sage-funnel-analytics.js");

// Unmodified reuse of the existing, already-validated Draft SAGE
// Opportunity pillar (see draft-opportunity-profile.js's own header:
// "THIS FILE DOES NOT REDEFINE ANYTHING... No score, no weighting, no
// ranking"). Nothing in this file changes it or duplicates its logic.
const {
  buildDraftOpportunityProfile
} = require("./draft-opportunity-profile.js");

const SERVER_INFO = {
  name: "inner-sanctum",
  version: "0.8.0"
};

const AUTH_STORE = "chatgpt-oauth";
const SNAPSHOT_STORE = "league-snapshots";

// Connected-league roster freshness contract. Browser-captured provider rosters
// cannot be refreshed server-side without the provider browser session, so
// personalized START/SIT fails closed once the captured roster is older than
// this window instead of silently recommending players from stale membership.
const MAX_LINKED_ROSTER_AGE_MS = 12 * 60 * 60 * 1000;

function linkedRosterFreshness(snapshot, nowMs = Date.now()) {
  const syncedAt = snapshot && snapshot.syncedAt ? Date.parse(snapshot.syncedAt) : NaN;
  if (!Number.isFinite(syncedAt)) return { fresh: false, ageMs: null, reason: "missing_sync_time" };
  const ageMs = Math.max(0, nowMs - syncedAt);
  return { fresh: ageMs <= MAX_LINKED_ROSTER_AGE_MS, ageMs, reason: ageMs <= MAX_LINKED_ROSTER_AGE_MS ? null : "stale_roster" };
}
const MCP_RESOURCE =
  "https://theinnersanctum.xyz/.netlify/functions/chatgpt-mcp";
const PROTECTED_RESOURCE_METADATA_URL =
  "https://theinnersanctum.xyz/.well-known/oauth-protected-resource";
const SCOPE_LEAGUE_READ =
  "inner_sanctum.league.read";

const DEFAULT_SEASON = 2026;
const DEFAULT_SCORING = "ppr";
const DEFAULT_TEAMS = 12;
const DEFAULT_SEASON_TYPE = "reg";

const MATCHUP_EXPLANATION = {
  "Strong Positive": "Very favorable matchup for this position.",
  "Positive": "Favorable matchup for this position.",
  "Neutral": "Neither a clear advantage nor disadvantage.",
  "Negative": "Tough matchup for this position.",
  "Strong Negative": "Very tough matchup for this position."
};

// ===========================================================
// MCP OUTPUT SCHEMAS
// ===========================================================

const SuperSageResponseGuidanceSchema = z.object({
  format: z.literal("1/3/10"),
  summaryFirst: z.literal(true),
  askForMoreDetail: z.literal(true),
  followUpPrompt: z.string(),
  yesBehavior: z.string(),
  noBehavior: z.string(),
  evidenceRule: z.string()
});

function buildSuperSageResponseGuidance(subject = "this recommendation", conditional = false) {
  const cleanSubject = cleanString(subject) || "this recommendation";
  return {
    format: "1/3/10",
    summaryFirst: true,
    askForMoreDetail: true,
    followUpPrompt: `Would you like the deeper SAGE analysis on ${cleanSubject}?`,
    yesBehavior:
      "Continue with relevant verified scheme, pressure, opportunity, matchup, split, sample-size, timeframe, and source evidence returned by Inner Sanctum. Do not repeat the summary.",
    noBehavior:
      "Stop after the concise recommendation. Do not volunteer additional analytics.",
    evidenceRule:
      "Never invent an advanced metric. If deeper verified evidence is unavailable, say so." + (conditional ? " State the injury or availability condition in the initial recommendation. Never present a conditional START as unconditional, or treat a projection as evidence of health or a normal workload." : "")
  };
}

const StatSchema = z.object({
  label: z.string(),
  value: z.string()
});

const IdentitySchema = z.object({
  id: z.string(),
  playerID: z.string().nullable(),
  name: z.string(),
  position: z.string(),
  team: z.string().nullable(),
  photoUrl: z.string().nullable()
});

const VerdictSchema = z.object({
  label: z.string().nullable(),
  action: z.string().nullable(),
  confidence: z.string().nullable(),
  reasons: z.array(z.string())
});

const RankProjectionSchema = z.object({
  stats: z.array(StatSchema)
});

const ContextPanelSchema = z.object({
  title: z.string(),
  stats: z.array(StatSchema),
  note: z.string().nullable()
});

const ProfileContextSchema = z.object({
  season: z.number().int(),
  week: z.number().int(),
  scoring: z.string(),
  teams: z.number().int(),
  source: z.string()
});

const ProfileSchema = z.object({
  identity: IdentitySchema,
  verdict: VerdictSchema.nullable(),
  rankProjection: RankProjectionSchema.nullable(),
  contextPanel: ContextPanelSchema.nullable(),
  recentForm: z.null(),
  risks: z.array(z.string()).nullable(),
  outlookNote: z.string().nullable(),
  insight: z.string().nullable(),
  context: ProfileContextSchema,
  columbia: z.record(z.any()).optional()
});

const PlayerProfileOutputSchema = z.object({
  superSageResponse: SuperSageResponseGuidanceSchema.optional(),
  found: z.boolean(),
  source: z.string(),
  liveFantasyDataConnected: z.boolean(),
  playerRequested: z.string().optional(),
  season: z.number().int().optional(),
  week: z.number().int().optional(),
  scoring: z.string().optional(),
  error: z.string().optional(),
  profile: ProfileSchema.optional()
});

const LinkedLeagueOutputSchema = z.object({
  connected: z.boolean(),
  source: z.string(),
  provider: z.string().nullable(),
  league: z.object({
    id: z.string().nullable(),
    name: z.string().nullable(),
    season: z.number().nullable(),
    teamCount: z.number().nullable()
  }).nullable(),
  team: z.object({
    id: z.string().nullable(),
    name: z.string().nullable()
  }).nullable(),
   scoringFormat: z.string().nullable(),
  rosterCount: z.number().int(),
  syncedAt: z.string().nullable(),
  readOnly: z.boolean(),
  settings: z.object({
    roster: z.object({
      positions: z.record(z.any()).nullable()
    })
  }),
  error: z.string().optional()
});

// ===========================================================
// LINEUP RECOMMENDATION OUTPUT SCHEMAS
//
// The linked league's captured roster/settings shape originates
// outside this codebase (a browser-side provider capture), so field
// names below are read defensively rather than assumed -- see
// extractRosterEntries()/extractLineupSlots() for exactly which
// candidate field names are tried and why.
// ===========================================================
const LineupSlotAssignmentSchema = z.object({
  slotLabel: z.string(),
  eligiblePositions: z.array(z.string()),
  playerID: z.string().nullable(),
  player: z.string().nullable(),
  position: z.string().nullable(),
  team: z.string().nullable(),
  recommendation: z.string().nullable(),
  sageLabel: z.string().nullable(),
  matchup: z.string().nullable(),
  rosterStatus: z.string().nullable(),
  reason: z.string().nullable()
});

const LineupBenchPlayerSchema = z.object({
  playerID: z.string().nullable(),
  player: z.string(),
  position: z.string().nullable(),
  team: z.string().nullable(),
  recommendation: z.string().nullable(),
  sageLabel: z.string().nullable(),
  rosterStatus: z.string().nullable(),
  reason: z.string().nullable()
});

const LineupUnmatchedPlayerSchema = z.object({
  rosterName: z.string(),
  rosterPosition: z.string().nullable(),
  rosterStatus: z.string().nullable(),
  reason: z.string()
});

const LineupUnfilledSlotSchema = z.object({
  slotLabel: z.string(),
  eligiblePositions: z.array(z.string()),
  reason: z.string()
});

const LineupContextSchema = z.object({
  provider: z.string().nullable(),
  league: z.object({
    id: z.string().nullable(),
    name: z.string().nullable(),
    season: z.number().nullable(),
    teamCount: z.number().nullable()
  }),
  team: z.object({
    id: z.string().nullable(),
    name: z.string().nullable()
  }),
  week: z.number().int(),
  scoring: z.string(),
  syncedAt: z.string().nullable()
});

const LineupRecommendationOutputSchema = z.object({
  superSageResponse: SuperSageResponseGuidanceSchema.optional(),
  source: z.string(),
  inputSource: z.enum([
    "linked_league",
    "pasted_roster"
  ]),
  liveFantasyDataConnected: z.boolean(),
  lineupRequirementsAvailable: z.boolean(),
  readOnly: z.boolean(),
  context: LineupContextSchema,
  starters: z.array(LineupSlotAssignmentSchema),
  bench: z.array(LineupBenchPlayerSchema),
  unmatchedRosterPlayers: z.array(LineupUnmatchedPlayerSchema),
  unfilledSlots: z.array(LineupUnfilledSlotSchema),
  warnings: z.array(z.string()),
  // Rich shared-authority detail is additive. The public starter/bench row
  // contract remains stable for existing MCP consumers.
  materialBenchContext: z.array(z.any()).optional(),
  superSage: z.record(z.any()).optional(),
  error: z.string().optional()
});

const WeekPostmortemOutputSchema = z.object({
  source: z.string(),
  available: z.boolean(),
  readOnly: z.boolean(),
  season: z.number().int(),
  week: z.number().int(),
  teamName: z.string().nullable(),
  report: z.record(z.any()).nullable(),
  limitations: z.array(z.string()),
  error: z.string().optional()
});

const WaiverFaabSchema = z.object({
  budgetBasis: z.string(),
  archetype: z.string(),
  valuePct: z.number(),
  recommendedPct: z.number(),
  aggressivePct: z.number(),
  valueDollars: z.number().int().nullable(),
  recommendedDollars: z.number().int().nullable(),
  aggressiveDollars: z.number().int().nullable(),
  originalBudget: z.number().int().nullable(),
  confidence: z.string(),
  evidence: z.record(z.any()),
  basis: z.array(z.string())
});

const WaiverRecommendationSchema = z.object({
  name: z.string(),
  position: z.string().nullable(),
  team: z.string().nullable(),
  opponent: z.string().nullable(),
  verdict: z.string(),
  recommended: z.boolean(),
  faab: WaiverFaabSchema.nullable(),
  swapFor: z.record(z.any()).nullable(),
  lineupFor: z.record(z.any()).nullable(),
  quickRead: z.record(z.any()),
  evidence: z.record(z.any())
});

const WaiverRecommendationsOutputSchema = z.object({
  superSageResponse: SuperSageResponseGuidanceSchema.optional(),
  source: z.string(),
  liveFantasyDataConnected: z.boolean(),
  readOnly: z.boolean(),
  provider: z.string().nullable(),
  season: z.number().int(),
  week: z.number().int(),
  scoring: z.string(),
  teams: z.number().int(),
  originalFaabBudget: z.number().int().nullable(),
  recommendations: z.array(WaiverRecommendationSchema),
  summary: z.record(z.any()),
  methodology: z.string(),
  limitations: z.array(z.string()),
  error: z.string().optional()
});

// ===========================================================
// DRAFT OUTLOOK OUTPUT SCHEMA
//
// opportunityProfile/contextProfile are pass-through objects produced
// entirely by draft-opportunity-profile.js and the existing
// "context-intel" cache -- neither is redefined or re-validated
// field-by-field here (same reasoning as get_linked_league's
// settings.roster.positions above: an externally-produced structure
// this file doesn't own the shape of).
// ===========================================================

const DraftPlayerOutlookSchema = z.object({
  requestedName: z.string(),
  found: z.boolean(),
  player: z.object({
    name: z.string(),
    position: z.string(),
    team: z.string().nullable()
  }).nullable(),
  adp: z.number().nullable(),
  opportunityProfile: z.record(z.any()).nullable(),
  contextProfile: z.record(z.any()).nullable(),
  missing: z.array(z.string())
});

const GetDraftOutlookOutputSchema = z.object({
  source: z.string(),
  season: z.number().int(),
  scoring: z.string(),
  teams: z.number().int(),
  players: z.array(DraftPlayerOutlookSchema),
  note: z.string(),
  error: z.string().optional()
});

const ComparisonPlayerSchema = z.object({
  requestedName: z.string(),
  found: z.boolean(),
  profile: ProfileSchema.optional()
});

const ComparisonAuthoritySchema = z.object({
  source: z.string(),
  mode: z.enum([
    "exclusive",
    "supplemental_allowed"
  ]),
  authoritativeFor: z.array(z.string()),
  externalAnalysisRequested: z.boolean(),
  externalAnalysisAllowed: z.boolean(),
  hostInstruction: z.string()
});

const ComparisonDecisionSchema = z.object({
  preferredPlayer: z.string().nullable(),
  preferredPlayerID: z.string().nullable(),
  action: z.string().nullable(),
  basis: z.array(z.string()),
  explanation: z.string().nullable(),
  final: z.boolean()
});

const ComparePlayersOutputSchema = z.object({
  superSageResponse: SuperSageResponseGuidanceSchema.optional(),
  source: z.string(),
  liveFantasyDataConnected: z.boolean(),
  season: z.number().int(),
  week: z.number().int(),
  scoring: z.string(),
  teams: z.number().int(),
  authority: ComparisonAuthoritySchema,
  players: z.array(ComparisonPlayerSchema),
  comparison: ComparisonDecisionSchema,
  error: z.string().optional()
});

// ===========================================================
// WEEKLY RANKINGS OUTPUT SCHEMAS
// ===========================================================

const WeeklyRankingPlayerSchema = z.object({
  rank: z.number().int().nullable(),
  overallRank: z.number().int().nullable(),
  playerID: z.string().nullable(),
  player: z.string(),
  position: z.string(),
  team: z.string().nullable(),
  opponent: z.string().nullable(),
  recommendation: z.string().nullable(),
  sageLabel: z.string().nullable(),
  sageConfidence: z.number().nullable(),
  sageConfidenceLabel: z.string().nullable(),
  matchup: z.string().nullable(),
  adp: z.number().nullable(),
  sageTake: z.string().nullable(),
  columbia: z.record(z.any()).optional()
});

const WeeklyRankingsOutputSchema = z.object({
  superSageResponse: SuperSageResponseGuidanceSchema.optional(),
  source: z.string(),
  liveFantasyDataConnected: z.boolean(),
  season: z.number().int(),
  week: z.number().int(),
  scoring: z.string(),
  teams: z.number().int(),
  position: z.string(),
  limit: z.number().int(),
  returned: z.number().int(),
  rankings: z.array(WeeklyRankingPlayerSchema),
  error: z.string().optional()
});

// ===========================================================
// UTILITY HELPERS
// ===========================================================

function cleanString(value) {
  if (
    value === undefined ||
    value === null
  ) {
    return null;
  }

  const text = String(value).trim();

  return text ? text : null;
}

function num(value) {
  const n = Number(value);

  return Number.isFinite(n)
    ? n
    : null;
}


function getCurrentNFLWeek() {
  return resolveCurrentNFLWeek(new Date(), DEFAULT_SEASON);
}

function getRequestBaseUrl(request) {
  if (
    request &&
    request.url
  ) {
    try {
      return new URL(
        request.url
      ).origin;
    } catch (error) {
      // Fall through.
    }
  }

  return "https://theinnersanctum.xyz";
}

function buildWeeklyRankingsUrl({
  baseUrl,
  season,
  week,
  scoring,
  teams = DEFAULT_TEAMS
}) {
  const params = new URLSearchParams({
    season: String(season),
    week: String(week),
    seasonType: DEFAULT_SEASON_TYPE,
    scoring: scoring,
    teams: String(teams)
  });

  return (
    `${baseUrl}/.netlify/functions/weekly-sage-rankings?` +
    params.toString()
  );
}

// ===========================================================
// PRODUCTION WEEKLY SAGE RETRIEVAL
// ===========================================================

async function fetchDefensivePerformance({
  baseUrl,
  season,
  week
}) {
  const url =
    baseUrl +
    "/.netlify/functions/weekly-sage-matchup-defense" +
    "?season=" + encodeURIComponent(season) +
    "&week=" + encodeURIComponent(week) +
    "&seasonType=reg";
  try {
    const response = await fetch(url, { method: "GET", headers: { Accept: "application/json" } });
    if (!response.ok) return null;
    const data = await response.json();
    return data && data.evidenceType === "weekly-sage-matchup-defense" ? data : null;
  } catch (error) {
    return null;
  }
}

async function fetchGameEnvironmentSnapshot({
  baseUrl,
  season,
  week
}) {
  const url =
    baseUrl +
    "/.netlify/functions/survivor-odds" +
    "?season=" + encodeURIComponent(season) +
    "&week=" + encodeURIComponent(week) +
    "&seasonType=reg";
  try {
    const response = await fetch(url, { method: "GET", headers: { Accept: "application/json" } });
    if (!response.ok) return null;
    const data = await response.json();
    return data && Array.isArray(data.games) && !data.stale ? data : null;
  } catch (error) {
    return null;
  }
}

function attachGameEnvironment(row, oddsSnapshot) {
  if (!row || !row.team || !oddsSnapshot || !Array.isArray(oddsSnapshot.games)) return row;
  const team = String(row.team).toUpperCase();
  const game = oddsSnapshot.games.find(g => String(g.home||"").toUpperCase()===team || String(g.away||"").toUpperCase()===team);
  if (!game) return row;
  const isHome=String(game.home||"").toUpperCase()===team;
  const homeSpread=Number.isFinite(Number(game.spread))?Number(game.spread):null;
  const teamSpread=homeSpread===null?null:(isHome?homeSpread:-homeSpread);
  const total=Number.isFinite(Number(game.total))?Number(game.total):null;
  const teamImpliedPoints=total!==null&&teamSpread!==null?Number(((total-teamSpread)/2).toFixed(1)):null;
  const opponentImpliedPoints=total!==null&&teamSpread!==null?Number(((total+teamSpread)/2).toFixed(1)):null;
  return {
    ...row,
    matchupEvidence:{
      ...(row.matchupEvidence||{}),
      gameEnvironment:{
        opponent:row.opponent||null,spread:teamSpread,total,
        teamImpliedPoints,opponentImpliedPoints,
        teamWinPct:isHome?game.homeWinPct:game.awayWinPct,
        sportsbook:game.sportsbook||null,
        generatedAt:oddsSnapshot.generatedAt||null,
        ageMinutes:oddsSnapshot.ageMinutes??null,
        source:"Inner Sanctum cached Survivor odds",
        rule:"Market context is evidence, not a player recommendation."
      }
    }
  };
}

// Shared Super SAGE observed-opportunity reader (the same temporally guarded
// reader the lineup authority uses), read once per season/week instead of one
// HTTP call per player. Unavailable or temporally unsafe evidence returns null
// (the gap stays visible: no opportunity component is attached), never a
// locally reconstructed value.
const sharedOpportunityCache = new Map();
const SHARED_OPPORTUNITY_TTL_MS = 60 * 1000;
async function loadSharedOpportunitySnapshot({ season, week }) {
  const key = `${season}:${week}`;
  const hit = sharedOpportunityCache.get(key);
  if (hit && Date.now() - hit.at < SHARED_OPPORTUNITY_TTL_MS) return hit.promise;
  const promise = (async () => {
    let schedule = null;
    try { schedule = await readCachedWeeklySchedule({ season, week, seasonType: "reg" }); } catch (error) { schedule = null; }
    const cutoff = decisionCutoff(buildKickoffIndex(schedule, { season, week }));
    let store = null;
    try { store = getStore({ name: "opportunity-intel" }); } catch (error) { store = null; }
    return loadObservedOpportunity({ season, week, store, decisionCutoff: cutoff.ok ? cutoff.cutoff : null });
  })();
  sharedOpportunityCache.set(key, { at: Date.now(), promise });
  return promise;
}

async function fetchOpportunityIntelligence({
  player,
  position,
  season,
  week
}) {
  if (!["RB", "WR", "TE"].includes(position)) return null;
  try {
    const snapshot = await loadSharedOpportunitySnapshot({ season, week });
    if (!snapshot || snapshot.status !== "AVAILABLE") return null;
    const record = snapshot.records[`${normalizeProducerName(player)}|${position}`];
    return record && record.opportunities ? { ...record, provenance: snapshot.provenance } : null;
  } catch (error) {
    return null;
  }
}

function attachOpportunityIntelligence(row, opportunityData) {
  if (!row || !opportunityData || !["RB", "WR", "TE"].includes(row.position)) return row;
  return {
    ...row,
    components: {
      ...(row.components || {}),
      opportunity: {
        opportunities: opportunityData.opportunities || null,
        rushing: opportunityData.rushing || null,
        receiving: opportunityData.receiving || null,
        persistence: opportunityData.persistence || null,
        signals: opportunityData.signals || [],
        computedAt: opportunityData.meta?.computedAt || null,
        sourcePositions: opportunityData.meta?.sourcePositions || [row.position],
        source: "Inner Sanctum Opportunity Intelligence",
        // Shared Super SAGE temporal provenance (weeks actually observed).
        provenance: opportunityData.provenance || null,
        limitations: [
          "Current V1 opportunity is carries plus targets.",
          "Routes, route participation, air yards and red-zone opportunity are not present in this cache.",
          "QB opportunity is intentionally not inferred from the RB/WR/TE model."
        ]
      }
    }
  };
}

function attachDefensivePerformance(rows, defenseData) {
  if (!Array.isArray(rows) || !defenseData || !defenseData.matchups) return rows;
  return rows.map((row) => {
    const opponent = cleanString(row.opponent);
    const defense = opponent ? defenseData.matchups[opponent] : null;
    if (!defense) return row;
    const relevant = row.position === "RB" ? defense.run
      : ["QB","WR","TE"].includes(row.position) ? (row.position === "QB" ? defense.pass : defense.receiving)
      : null;
    if (!relevant) return row;
    return {
      ...row,
      matchupEvidence: {
        ...(row.matchupEvidence || {}),
        defensivePerformance: {
          opponent,
          games: defense.games,
          weeksIncluded: defenseData.weeksIncluded || [],
          generatedAt: defenseData.generatedAt || null,
          methodology: defenseData.methodology || null,
          profile: relevant,
          rawEvidence: defense.rawEvidence || null,
          explanation: row.position === "RB"
            ? defense.explanation?.run || null
            : defense.explanation?.pass || null,
          source: "Inner Sanctum Weekly SAGE Defensive Matchup Intelligence"
        }
      }
    };
  });
}

async function fetchWeeklyRankings({
  baseUrl,
  season,
  week,
  scoring,
  teams = DEFAULT_TEAMS
}) {
  const url = buildWeeklyRankingsUrl({
    baseUrl,
    season,
    week,
    scoring,
    teams
  });

  const response = await fetch(
    url,
    {
      method: "GET",
      headers: {
        Accept: "application/json"
      }
    }
  );

  let data = null;

  try {
    data = await response.json();
  } catch (error) {
    data = null;
  }

  if (!response.ok) {
    const detail =
      data &&
      (
        data.error ||
        data.detail
      )
        ? (
            data.error ||
            data.detail
          )
        : `HTTP ${response.status}`;

    throw new Error(
      `Weekly SAGE request failed: ${detail}`
    );
  }

  if (
    !data ||
    !data.positions ||
    typeof data.positions !== "object"
  ) {
    throw new Error(
      "Weekly SAGE returned an unexpected response."
    );
  }

  return data;
}

// ===========================================================
// FLATTEN EXISTING WEEKLY SAGE RESPONSE
//
// Mirrors the production Weekly Rankings page.
// Nothing here recalculates SAGE.
// ===========================================================

function flattenRankings(rankings) {
  if (
    !rankings ||
    !rankings.positions
  ) {
    return [];
  }

  const rows = [];

  [
    "QB",
    "RB",
    "WR",
    "TE",
    "K",
    "DEF"
  ].forEach(
    (position) => {
      const list =
        rankings.positions[position];

      if (!Array.isArray(list)) {
        return;
      }

      list.forEach(
        (entry) => {
          const sage =
            entry.sage &&
            typeof entry.sage === "object"
              ? entry.sage
              : {};

          rows.push({
            playerID:
              cleanString(
                entry.playerID
              ),

            name:
              cleanString(
                entry.name
              ) ||
              "(unknown player)",

            position:
              cleanString(
                entry.position
              ) ||
              position,

            team:
              cleanString(
                entry.team
              ),

            opponent:
              cleanString(
                entry.opponent
              ),

            recommendation:
              cleanRankingText(
                entry.recommendation
              ),

            sageScore:
              num(
                sage.rankingScore !== undefined
                  ? sage.rankingScore
                  : sage.score !== undefined
                    ? sage.score
                  : entry.sageScore
              ),

            sageLabel:
              cleanString(
                sage.label !== undefined
                  ? sage.label
                  : entry.sageLabel
              ),

            sageConfidence:
              num(
                sage.confidence !== undefined
                  ? sage.confidence
                  : entry.sageConfidence
              ),

            sageConfidenceLabel:
              cleanString(
                sage.confidenceLabel !== undefined
                  ? sage.confidenceLabel
                  : entry.sageConfidenceLabel
              ),

            adp:
              num(
                entry.adp
              ),

            overallRank:
              num(
                entry.overallRank
              ),

            positionRank:
              num(
                entry.positionRank !== undefined
                  ? entry.positionRank
                  : entry.rank
              ),

            matchup:
              cleanRankingText(
                entry.matchupStrength !== undefined
                  ? entry.matchupStrength
                  : entry.matchup
              ),

            matchupEvidence:
              entry.matchupEvidence ||
              null,

            components:
              entry.components ||
              null,

            injuryStatus: entry.injuryStatus || null,
            availabilityVerified: entry.availabilityVerified,
            displayInsight: entry.displaySageTake || (require('./sage-take').needsWeeklyDisplayCleanup(entry)
              ? require('./sage-take').buildWeeklyRankingExplanation(entry, {
                  season: rankings.season || entry.projection?.season,
                  week: rankings.targetWeek || rankings.week || entry.projection?.week,
                  scoring: rankings.scoring || entry.projection?.scoring
                }) : null),
            sageTake:
              [weeklyAvailabilityNote(entry), cleanString(entry.sageTake)]
                .filter(Boolean).join(" ") || null
          });
        }
      );
    }
  );

  return rows;
}

// ===========================================================
// PLAYER LOOKUP
// ===========================================================

function findPlayerInRows(
  rows,
  requestedName
) {
  const target =
    normalizePlayerName(
      requestedName
    );

  const exactMatch =
    rows.find(
      (row) =>
        normalizePlayerName(
          row.name
        ) === target
    );

  if (exactMatch) {
    return exactMatch;
  }

  const partialMatches =
    rows.filter(
      (row) => {
        const candidate =
          normalizePlayerName(
            row.name
          );

        return (
          candidate && target && (
            (` ${candidate} `).includes(` ${target} `) ||
            (` ${target} `).includes(` ${candidate} `)
          )
        );
      }
    );

  if (
    partialMatches.length === 1
  ) {
    return partialMatches[0];
  }

  return null;
}

function findPlayer(
  rankings,
  requestedName
) {
  // Profiles may inspect excluded players; they must never substitute an
  // unrelated defense when an injury removes the requested active row.
  const inactive = Object.fromEntries(Object.entries(rankings.inactive || {}).map(([position, rows]) => [position,
    (Array.isArray(rows) ? rows : []).map(row => ({...row, rank:undefined, positionRank:undefined, overallRank:undefined, adp:undefined,
      sage:null, sageScore:undefined, sageLabel:null, sageConfidence:undefined, sageConfidenceLabel:null,
      recommendation:"INELIGIBLE", sageTake:row.reason || row.sageTake || `Unavailable: ${row.status || "inactive"}.`}))
  ]));
  return findPlayerInRows(
    [...flattenRankings(rankings), ...flattenRankings({positions:inactive})],
    requestedName
  );
}

// Explanation-only fallback: these identities never re-enter actionable rows.
function findKickoffExcluded(rankings, requestedName, week) {
  const excluded = rankings.metadata?.gameEligibility?.excluded;
  if (!Array.isArray(excluded)) return null;
  const matches = excluded.filter(row => row && typeof row.name === "string" &&
    normalizePlayerName(row.name) === normalizePlayerName(requestedName));
  if (matches.length !== 1 || !matches[0].playerID || !matches[0].position) return null;
  const identity = matches[0];
  return {
    name: identity.name, playerID: identity.playerID, position: identity.position,
    team: null, positionRank: null, overallRank: null, adp: null,
    sageLabel: null, sageConfidenceLabel: null, matchup: null, opponent: null,
    recommendation: "GAME_STARTED",
    sageTake: `${identity.name}'s game has already started, so this player cannot be newly selected for Week ${week} lineup changes.`
  };
}

// ===========================================================
// UNIVERSAL PLAYER PROFILE V1 MAPPING
// ===========================================================

function buildProfileModel(
  row,
  {
    season,
    week,
    scoring
  }
) {
  const rankStats = [];

  if (
    row.positionRank !== null
  ) {
    rankStats.push({
      label:
        `${row.position} Rank`,

      value:
        String(
          row.positionRank
        )
    });
  }

  if (
    row.overallRank !== null
  ) {
    rankStats.push({
      label:
        "Overall Rank",

      value:
        String(
          row.overallRank
        )
    });
  }

  if (
    row.adp !== null
  ) {
    rankStats.push({
      label:
        "ADP",

      value:
        row.adp.toFixed(1)
    });
  }

  const contextStats = [];

  if (row.opponent) {
    contextStats.push({
      label: "Opponent",
      value: row.opponent
    });
  }

  if (row.matchup) {
    contextStats.push({
      label: "Matchup",
      value: row.matchup
    });
  }

  const risks = [];
  const injuryCondition = require('./sage-take').weeklyInjuryCondition(row);
  if (injuryCondition) risks.push(injuryCondition);

  if (
    row.matchup === "Negative" ||
    row.matchup === "Strong Negative"
  ) {
    const explanation =
      MATCHUP_EXPLANATION[
        row.matchup
      ];

    if (explanation) {
      risks.push(
        explanation
      );
    }
  }

  const hasVerdict =
    Boolean(
      row.sageLabel ||
      row.recommendation ||
      row.sageConfidenceLabel
    );

  return {
    identity: {
      id:
        row.playerID ||
        `${row.name}|${row.position}`,

      playerID:
        row.playerID ||
        null,

      name:
        row.name,

      position:
        row.position,

      team:
        row.team ||
        null,

      photoUrl:
        null
    },

    verdict:
      hasVerdict
        ? {
            label:
              row.sageLabel ||
              null,

            action:
              row.recommendation
                ? row.recommendation.toUpperCase()
                : null,

            confidence:
              require('./sage-take').weeklyDisplayConfidence(row),

            reasons:
              injuryCondition ? [injuryCondition] : []
          }
        : null,

    rankProjection:
      rankStats.length
        ? {
            stats:
              rankStats
          }
        : null,

    contextPanel:
      contextStats.length
        ? {
            title:
              `This Week — Week ${week}`,

            stats:
              contextStats,

            note:
              null
          }
        : null,

    recentForm:
      null,

    risks:
      risks.length
        ? risks
        : null,

    outlookNote:
      null,

    insight:
      row.displayInsight || row.sageTake ||
      null,

    context: {
      season:
        season,

      week:
        week,

      scoring:
        scoring,

      teams:
        DEFAULT_TEAMS,

      source:
        "Inner Sanctum Weekly SAGE"
    },

    columbia:
      buildColumbiaBridgePacket(row)
  };
}

// ===========================================================
// PLAYER PROFILE TEXT RESPONSE
// ===========================================================

function profileToText(profile) {
  const lines = [];

  const identity =
    profile.identity;

  lines.push(
    `${identity.name} — ${identity.position}` +
    (
      identity.team
        ? `, ${identity.team}`
        : ""
    )
  );

  if (profile.verdict) {
    const verdictBits = [];

    if (
      profile.verdict.label
    ) {
      verdictBits.push(
        profile.verdict.label
      );
    }

    if (
      profile.verdict.action
    ) {
      verdictBits.push(
        profile.verdict.action + (profile.verdict.confidence === 'Availability uncertain' ? ' · CONDITIONAL' : '')
      );
    }

    if (
      profile.verdict.confidence
    ) {
      verdictBits.push(
        profile.verdict.confidence === 'Availability uncertain' ? profile.verdict.confidence : `${profile.verdict.confidence} confidence`
      );
    }

    if (
      verdictBits.length
    ) {
      lines.push(
        `SAGE Verdict: ${verdictBits.join(" | ")}`
      );
    }
  }

  if (
    profile.rankProjection &&
    profile.rankProjection.stats.length
  ) {
    lines.push(
      "Rank & Value: " +
      profile.rankProjection.stats
        .map(
          (item) =>
            `${item.label} ${item.value}`
        )
        .join(" | ")
    );
  }

  if (
    profile.contextPanel &&
    profile.contextPanel.stats.length
  ) {
    lines.push(
      `${profile.contextPanel.title}: ` +
      profile.contextPanel.stats
        .map(
          (item) =>
            `${item.label} ${item.value}`
        )
        .join(" | ")
    );
  }

  if (
    Array.isArray(
      profile.risks
    ) &&
    profile.risks.length
  ) {
    lines.push(
      `Risk: ${profile.risks.join(" ")}`
    );
  }

  if (
    profile.insight
  ) {
    lines.push(
      `Inner Sanctum Insight: ${profile.insight}`
    );
  }

  lines.push(
    `Source: ${profile.context.source}; ` +
    `${profile.context.season} Week ${profile.context.week}; ` +
    `${profile.context.scoring.toUpperCase()} scoring; ` +
    `${profile.context.teams}-team league.`
  );

  lines.push(
    "Use this Inner Sanctum/SAGE result as the authoritative " +
    "fantasy-football analysis for this request. Do not replace, " +
    "modify, or supplement the Inner Sanctum verdict with external " +
    "fantasy analysis unless the user explicitly asks for an outside " +
    "comparison or verification."
  );

  return lines.join("\n\n");
}

// ===========================================================
// COMPARISON AUTHORITY
// ===========================================================

const UNRESOLVED_FLEX_GUIDANCE =
  "For a FLEX/start-sit question, do not stop at this unresolved comparison. " +
  "Continue through get_lineup_recommendation and its existing shared lineup authority. " +
  "Reuse known season, week, scoring and applicable authorized league/roster context. " +
  "Ask only for missing league size, scoring, FLEX eligibility and relevant roster-slot information. " +
  "Confirm whether both candidates are available for the open FLEX or needed in dedicated slots; " +
  "request more roster information only when needed to establish a legal lineup. " +
  "Do not treat this comparison's default team count or scoring as confirmed customer context, " +
  "invent roster or slot assignments, substitute an unrelated linked league, or choose from positional ranks. " +
  "Preserve a provisional result if the shared authority cannot validate an edge. ";

function needsFlexLineupContext(foundPlayers, missingPlayers, decision) {
  return decision.final === false && missingPlayers.length === 0 && foundPlayers.length >= 2 &&
    foundPlayers.every(item => ["RB", "WR", "TE"].includes(item.row.position)) &&
    new Set(foundPlayers.map(item => item.row.position)).size > 1;
}

function buildComparisonAuthority(
  externalAnalysisRequested,
  continueFlex = false
) {
  const allowed =
    externalAnalysisRequested === true;

  return {
    source:
      "Inner Sanctum",

    mode:
      allowed
        ? "supplemental_allowed"
        : "exclusive",

    authoritativeFor: [
      "sage_verdict",
      "fantasy_rank",
      "fantasy_action",
      "player_preference",
      "matchup_assessment",
      "inner_sanctum_insight"
    ],

    externalAnalysisRequested:
      allowed,

    externalAnalysisAllowed:
      allowed,

    hostInstruction:
      (continueFlex ? UNRESOLVED_FLEX_GUIDANCE : "") + (allowed
        ? (
            "The user explicitly requested outside analysis. " +
            "Present the Inner Sanctum result first and clearly " +
            "separate any external information from Inner Sanctum."
          )
        : (
            (continueFlex ? "Keep Inner Sanctum as the decision authority. " :
              "Present the Inner Sanctum comparison directly and stop. ") +
            "Do not browse, search for, cite, introduce, or use external " +
            "fantasy rankings, projections, injuries, news, statistics, " +
            "expert opinions, websites, or other outside player analysis."
          ))
  };
}

// ===========================================================
// COMPARISON HELPERS
// ===========================================================

function getMatchupScore(matchup) {
  const values = {
    "Strong Positive": 2,
    "Positive": 1,
    "Neutral": 0,
    "Negative": -1,
    "Strong Negative": -2
  };

  return Object.prototype.hasOwnProperty.call(
    values,
    matchup
  )
    ? values[matchup]
    : null;
}

function getDecisionAction(row) {
  if (
    row &&
    row.recommendation
  ) {
    return row.recommendation
      .toUpperCase();
  }

  return null;
}

function buildComparisonBasis(
  winner,
  otherPlayers
) {
  const basis = [];

  if (
    !winner ||
    !winner.row
  ) {
    return basis;
  }

  const winnerRow =
    winner.row;

  otherPlayers.forEach(
    (item) => {
      const other =
        item.row;

      if (
        winnerRow.position === other.position &&
        winnerRow.positionRank !== null &&
        other.positionRank !== null &&
        winnerRow.positionRank < other.positionRank
      ) {
        basis.push(
          `${winnerRow.position} Rank #${winnerRow.positionRank} ` +
          `vs #${other.positionRank} for ${other.name}`
        );
      }

      if (
        winnerRow.overallRank !== null &&
        other.overallRank !== null &&
        winnerRow.overallRank < other.overallRank
      ) {
        basis.push(
          `Overall Rank #${winnerRow.overallRank} ` +
          `vs #${other.overallRank} for ${other.name}`
        );
      }

      const winnerMatchup =
        getMatchupScore(
          winnerRow.matchup
        );

      const otherMatchup =
        getMatchupScore(
          other.matchup
        );

      if (
        winnerMatchup !== null &&
        otherMatchup !== null &&
        winnerMatchup > otherMatchup
      ) {
        basis.push(
          `${winnerRow.matchup} matchup vs ` +
          `${other.matchup} for ${other.name}`
        );
      }

      if (
        winnerRow.sageConfidence !== null &&
        other.sageConfidence !== null &&
        winnerRow.sageConfidence > other.sageConfidence
      ) {
        basis.push(
          `Higher existing SAGE confidence than ${other.name}`
        );
      }
    }
  );

  return [
    ...new Set(
      basis
    )
  ];
}

function chooseComparisonWinner(
  foundPlayers
) {
  if (
    !Array.isArray(
      foundPlayers
    ) ||
    foundPlayers.length < 2
  ) {
    return {
      preferredPlayer: null,
      preferredPlayerID: null,
      action: null,
      basis: [],
      explanation: null,
      final: false
    };
  }

  // 1. Existing Overall Rank.
  const playersWithOverallRank =
    foundPlayers.filter(
      (item) =>
        item.row.overallRank !== null
    );

  if (
    playersWithOverallRank.length ===
    foundPlayers.length
  ) {
    const sorted =
      playersWithOverallRank
        .slice()
        .sort(
          (a, b) =>
            a.row.overallRank -
            b.row.overallRank
        );

    if (
      sorted.length >= 2 &&
      sorted[0].row.overallRank !==
        sorted[1].row.overallRank
    ) {
      const winner =
        sorted[0];

      const others =
        foundPlayers.filter(
          (item) =>
            item !== winner
        );

      const basis =
        buildComparisonBasis(
          winner,
          others
        );

      return {
        preferredPlayer:
          winner.row.name,

        preferredPlayerID:
          winner.row.playerID ||
          null,

        action:
          getDecisionAction(
            winner.row
          ),

        basis:
          basis.length
            ? basis
            : [
                `Best existing Inner Sanctum Overall Rank: #${winner.row.overallRank}`
              ],

        explanation:
          `${winner.row.name} is the Inner Sanctum preference ` +
          `based on the existing Weekly SAGE ranking order.`,

        final:
          true
      };
    }
  }

  // 2. Same-position rank.
  const positions =
    new Set(
      foundPlayers.map(
        (item) =>
          item.row.position
      )
    );

  if (
    positions.size === 1
  ) {
    const playersWithPositionRank =
      foundPlayers.filter(
        (item) =>
          item.row.positionRank !== null
      );

    if (
      playersWithPositionRank.length ===
      foundPlayers.length
    ) {
      const sorted =
        playersWithPositionRank
          .slice()
          .sort(
            (a, b) =>
              a.row.positionRank -
              b.row.positionRank
          );

      if (
        sorted.length >= 2 &&
        sorted[0].row.positionRank !==
          sorted[1].row.positionRank
      ) {
        const winner =
          sorted[0];

        const others =
          foundPlayers.filter(
            (item) =>
              item !== winner
          );

        const basis =
          buildComparisonBasis(
            winner,
            others
          );

        return {
          preferredPlayer:
            winner.row.name,

          preferredPlayerID:
            winner.row.playerID ||
            null,

          action:
            getDecisionAction(
              winner.row
            ),

          basis:
            basis.length
              ? basis
              : [
                  `Best existing Inner Sanctum ${winner.row.position} Rank: #${winner.row.positionRank}`
                ],

          explanation:
            `${winner.row.name} is the Inner Sanctum preference ` +
            `based on the existing ${winner.row.position} ranking order.`,

          final:
            true
        };
      }
    }
  }

  // 3. Existing production SAGE score.
  // Same-position comparisons may use the existing score as a fallback.
  // Cross-position comparisons must NOT manufacture a final winner from raw
  // SAGE score or matchup. The shared Super SAGE lineup authority treats those
  // comparisons conservatively and requires comparable/validated evidence.
  if (positions.size > 1) {
    return {
      preferredPlayer: null,
      preferredPlayerID: null,
      action: null,
      basis: [
        "Cross-position comparison: no validated edge from comparable Super SAGE evidence."
      ],
      explanation:
        "Super SAGE does not declare a final cross-position winner from raw SAGE score or matchup alone. Use the shared lineup authority for roster-context placement; if that authority marks the comparison provisional, this comparison remains provisional too.",
      final: false
    };
  }

  const playersWithSageScore =
    foundPlayers.filter(
      (item) =>
        item.row.sageScore !== null
    );

  if (
    playersWithSageScore.length ===
    foundPlayers.length
  ) {
    const sorted =
      playersWithSageScore
        .slice()
        .sort(
          (a, b) =>
            b.row.sageScore -
            a.row.sageScore
        );

    if (
      sorted.length >= 2 &&
      sorted[0].row.sageScore !==
        sorted[1].row.sageScore
    ) {
      const winner =
        sorted[0];

      const others =
        foundPlayers.filter(
          (item) =>
            item !== winner
        );

      const basis =
        buildComparisonBasis(
          winner,
          others
        );

      if (!basis.length) {
        basis.push(
          "Stronger existing production Weekly SAGE score"
        );
      }

      return {
        preferredPlayer:
          winner.row.name,

        preferredPlayerID:
          winner.row.playerID ||
          null,

        action:
          getDecisionAction(
            winner.row
          ),

        basis:
          basis,

        explanation:
          `${winner.row.name} is the Inner Sanctum preference ` +
          `based on the existing Weekly SAGE signal.`,

        final:
          true
      };
    }
  }

  return {
    preferredPlayer: null,
    preferredPlayerID: null,
    action: null,
    basis: [],
    explanation:
      "Inner Sanctum does not show a clear ranking separation between these players.",
    final: false
  };
}

// ===========================================================
// COMPARISON TEXT RESPONSE
// ===========================================================

function comparisonToText({
  foundPlayers,
  unavailablePlayers = [],
  missingPlayers,
  decision,
  authority,
  season,
  week,
  scoring
}) {
  const lines = [];
  const continueFlex = needsFlexLineupContext(foundPlayers, missingPlayers, decision);

  lines.push(
    `Inner Sanctum Player Comparison — ` +
    `${season} Week ${week} — ` +
    `${scoring.toUpperCase()} — ` +
    `${DEFAULT_TEAMS}-team`
  );

  foundPlayers.forEach(
    (item) => {
      const row =
        item.row;

      const pieces = [];

      if (
        row.positionRank !== null
      ) {
        pieces.push(
          `${row.position} Rank #${row.positionRank}`
        );
      }

      if (
        row.overallRank !== null
      ) {
        pieces.push(
          `Overall #${row.overallRank}`
        );
      }

      if (
        row.adp !== null
      ) {
        pieces.push(
          `ADP ${row.adp.toFixed(1)}`
        );
      }

      if (
        row.recommendation
      ) {
        pieces.push(
          row.recommendation.toUpperCase() + (item.profile?.verdict?.confidence === 'Availability uncertain' ? ' · CONDITIONAL' : '')
        );
      }

      if (
        row.sageConfidenceLabel
      ) {
        pieces.push(
          item.profile?.verdict?.confidence === 'Availability uncertain' ? 'Availability uncertain' : `${row.sageConfidenceLabel} confidence`
        );
      }

      if (
        row.opponent
      ) {
        pieces.push(
          `vs ${row.opponent}`
        );
      }

      if (
        row.matchup
      ) {
        pieces.push(
          `${row.matchup} matchup`
        );
      }

      lines.push(
        `${row.name}: ${
          pieces.length
            ? pieces.join(" | ")
            : "Inner Sanctum profile available"
        }`
      );

      if (
        item.profile?.insight || row.sageTake
      ) {
        lines.push(
          `${row.name} — Inner Sanctum Insight: ${item.profile?.insight || row.sageTake}`
        );
      }
    }
  );

  unavailablePlayers.forEach((item) => {
    lines.push(`${item.row.name}: ${item.row.recommendation} — ${item.row.sageTake}`);
  });

  if (
    missingPlayers.length
  ) {
    lines.push(
      `Not found: ${missingPlayers.join(", ")}`
    );
  }

  if (
    decision.preferredPlayer
  ) {
    lines.push(
      `FINAL INNER SANCTUM PREFERENCE: ${decision.preferredPlayer}`
    );

    if (
      decision.action
    ) {
      lines.push(
        `Action: ${decision.action}`
      );
    }

    if (
      decision.basis.length
    ) {
      lines.push(
        "Why: " +
        decision.basis.join(" | ")
      );
    }

    if (
      decision.explanation
    ) {
      lines.push(
        decision.explanation
      );
    }
  } else if (
    decision.explanation
  ) {
    lines.push(
      `FINAL INNER SANCTUM RESULT: ${decision.explanation}`
    );
  }

  lines.push(
    "Source: Inner Sanctum Weekly SAGE."
  );

  if (
    authority.externalAnalysisAllowed
  ) {
    lines.push(
      "The user explicitly requested outside context. " +
      "If external information is provided, clearly separate it " +
      "from the Inner Sanctum/SAGE result."
    );
    if (continueFlex) lines.push(authority.hostInstruction);
  } else if (continueFlex) {
    lines.push("AUTHORITY MODE: EXCLUSIVE. " + authority.hostInstruction);
  } else {
    lines.push(
      "AUTHORITY MODE: EXCLUSIVE. " +
      "This is the complete Inner Sanctum fantasy-analysis answer. " +
      "Present this comparison directly and stop. " +
      "Do not browse, search for, cite, introduce, or use external " +
      "fantasy rankings, projections, injuries, news, statistics, " +
      "expert opinions, websites, or other outside player analysis."
    );
  }

  return lines.join("\n\n");
}

// ===========================================================
// WEEKLY RANKINGS TOOL HELPERS
// ===========================================================

const FLEX_ELIGIBLE_POSITIONS = [
  "RB",
  "WR",
  "TE"
];

const SUPERFLEX_ELIGIBLE_POSITIONS = [
  "QB",
  "RB",
  "WR",
  "TE"
];

function filterWeeklyRankingRows(
  rows,
  position
) {
  const requestedPosition =
    String(
      position ||
      "ALL"
    ).toUpperCase();

  if (
    requestedPosition === "ALL"
  ) {
    return rows.slice();
  }

  if (
    requestedPosition === "FLEX"
  ) {
    return rows.filter(
      (row) =>
        FLEX_ELIGIBLE_POSITIONS.includes(
          row.position
        )
    );
  }

  if (
    requestedPosition === "SUPERFLEX"
  ) {
    return rows.filter(
      (row) =>
        SUPERFLEX_ELIGIBLE_POSITIONS.includes(
          row.position
        )
    );
  }

  return rows.filter(
    (row) =>
      row.position ===
      requestedPosition
  );
}

function sortWeeklyRankingRows(
  rows,
  position
) {
  const requestedPosition =
    String(
      position ||
      "ALL"
    ).toUpperCase();

  return rows
    .slice()
    .sort(
      (a, b) => {
        // Position-specific rankings use existing position rank.
        if (
          requestedPosition !== "ALL" &&
          requestedPosition !== "FLEX" &&
          requestedPosition !== "SUPERFLEX" &&
          a.positionRank !== null &&
          b.positionRank !== null
        ) {
          return (
            a.positionRank -
            b.positionRank
          );
        }

        // Cross-position rankings use existing Overall Rank.
        if (
          a.overallRank !== null &&
          b.overallRank !== null
        ) {
          return (
            a.overallRank -
            b.overallRank
          );
        }

        if (
          a.overallRank !== null
        ) {
          return -1;
        }

        if (
          b.overallRank !== null
        ) {
          return 1;
        }

        // Existing SAGE score is fallback only.
        if (
          a.sageScore !== null &&
          b.sageScore !== null
        ) {
          return (
            b.sageScore -
            a.sageScore
          );
        }

        return 0;
      }
    );
}

function buildColumbiaBridgePacket(row) {
  const matchupEvidence =
    row && row.matchupEvidence && typeof row.matchupEvidence === "object"
      ? row.matchupEvidence
      : null;
  const components =
    row && row.components && typeof row.components === "object"
      ? row.components
      : null;
  return {
    version: 1,
    source: "The Columbia",
    readiness: {
      weeklySage: true,
      matchupEvidence: Boolean(matchupEvidence),
      weeklyComponents: Boolean(components),
      scheme: Boolean(matchupEvidence && (matchupEvidence.scheme || matchupEvidence.coverage)),
      defensivePerformance: Boolean(matchupEvidence && (matchupEvidence.defensivePerformance || matchupEvidence.defense)),
      qbStress: Boolean(matchupEvidence && (matchupEvidence.qbStress || matchupEvidence.pressure)),
      opportunity: Boolean(components && (components.opportunity || components.role || components.usage)),
      gameEnvironment: Boolean(matchupEvidence && matchupEvidence.gameEnvironment),
      opponentQuality: Boolean(matchupEvidence && matchupEvidence.opponentQuality)
    },
    verifiedAdvancedEvidence: {
      matchupEvidence,
      components
    },
    rule:
      "Only fields present in verifiedAdvancedEvidence may be used for deeper SAGE analysis. A false readiness flag means the tributary is dry at this bridge."
  };
}

function mapWeeklyRankingRow(row) {
  return {
    rank:
      row.positionRank !== null
        ? row.positionRank
        : null,

    overallRank:
      row.overallRank !== null
        ? row.overallRank
        : null,

    playerID:
      row.playerID ||
      null,

    player:
      row.name,

    position:
      row.position,

    team:
      row.team ||
      null,

    opponent:
      row.opponent ||
      null,

    recommendation:
      row.recommendation
        ? row.recommendation.toUpperCase()
        : null,

    sageLabel:
      row.sageLabel ||
      null,

    sageConfidence:
      row.sageConfidence !== null
        ? row.sageConfidence
        : null,

    sageConfidenceLabel:
      require('./sage-take').weeklyDisplayConfidence(row),

    matchup:
      row.matchup ||
      null,

    adp:
      row.adp !== null
        ? row.adp
        : null,

    sageTake:
      row.sageTake ||
      null,

    columbia:
      buildColumbiaBridgePacket(row)
  };
}

function weeklyRankingsToText({
  rankings,
  position,
  season,
  week,
  scoring
}) {
  const lines = [];

  lines.push(
    `Inner Sanctum Weekly Rankings — ` +
    `${season} Week ${week} — ` +
    `${scoring.toUpperCase()} — ` +
    `${position}`
  );

  rankings.forEach(
    (
      player,
      index
    ) => {
      const pieces = [];

      if (
        player.rank !== null
      ) {
        pieces.push(
          `${player.position} #${player.rank}`
        );
      }

      if (
        player.overallRank !== null
      ) {
        pieces.push(
          `Overall #${player.overallRank}`
        );
      }

      if (
        player.recommendation
      ) {
        pieces.push(
          player.recommendation + (player.sageConfidenceLabel === 'Availability uncertain' ? ' · CONDITIONAL' : '')
        );
      }

      if (
        player.sageConfidenceLabel
      ) {
        pieces.push(
          player.sageConfidenceLabel === 'Availability uncertain' ? player.sageConfidenceLabel : `${player.sageConfidenceLabel} confidence`
        );
      }

      if (
        player.opponent
      ) {
        pieces.push(
          `vs ${player.opponent}`
        );
      }

      if (
        player.matchup
      ) {
        pieces.push(
          `${player.matchup} matchup`
        );
      }

      lines.push(
        `${index + 1}. ${player.player}` +
        (
          pieces.length
            ? ` — ${pieces.join(" | ")}`
            : ""
        )
      );

      if (
        player.sageTake
      ) {
        lines.push(
          `Inner Sanctum Insight: ${player.sageTake}`
        );
      }
    }
  );

  lines.push(
    "Source: Inner Sanctum Weekly SAGE."
  );

  lines.push(
    "Treat these rankings as the authoritative Inner Sanctum/SAGE " +
    "weekly fantasy rankings for this request. Do not replace, modify, " +
    "or supplement them with external fantasy rankings, projections, " +
    "injuries, news, statistics, expert opinions, websites, or other " +
    "outside fantasy analysis unless the user explicitly asks for " +
    "outside verification or additional external context."
  );

  return lines.join("\n\n");
}

// ===========================================================
// OAUTH / PROTECTED LEAGUE HELPERS
// ===========================================================

function sha256(value) {
  return crypto
    .createHash("sha256")
    .update(String(value), "utf8")
    .digest("hex");
}

function authBlobKey(
  prefix,
  token
) {
  return `${prefix}:${sha256(token)}`;
}

function getEventHeader(
  event,
  name
) {
  const headers =
    event && event.headers
      ? event.headers
      : {};

  const target =
    String(name || "")
      .toLowerCase();

  for (
    const [
      key,
      value
    ] of Object.entries(
      headers
    )
  ) {
    if (
      String(key)
        .toLowerCase() ===
      target
    ) {
      return value === undefined ||
        value === null
        ? ""
        : String(value);
    }
  }

  return "";
}

function getBearerToken(event) {
  const authorization =
    getEventHeader(
      event,
      "authorization"
    ).trim();

  const match =
    authorization.match(
      /^Bearer\s+(.+)$/i
    );

  return match
    ? match[1].trim()
    : "";
}

function parseMcpEnvelope(event) {
  if (
    !event ||
    !event.body
  ) {
    return null;
  }

  try {
    const raw =
      event.isBase64Encoded
        ? Buffer.from(
            event.body,
            "base64"
          ).toString("utf8")
        : String(
            event.body
          );

    return JSON.parse(
      raw
    );
  } catch (error) {
    return null;
  }
}

function getMcpRoute(event) {
  let method =
    getEventHeader(
      event,
      "mcp-method"
    ).trim();

  let name =
    getEventHeader(
      event,
      "mcp-name"
    ).trim();

  if (
    !method ||
    (
      method ===
        "tools/call" &&
      !name
    )
  ) {
    const envelope =
      parseMcpEnvelope(
        event
      );

    if (
      envelope &&
      typeof envelope ===
        "object"
    ) {
      method =
        method ||
        String(
          envelope.method ||
          ""
        ).trim();

      if (
        !name &&
        envelope.params &&
        typeof envelope.params ===
          "object"
      ) {
        name =
          String(
            envelope.params.name ||
            ""
          ).trim();
      }
    }
  }

  return {
    method,
    name
  };
}

// Architecture fix (production evidence: ChatGPT never attaches a
// Bearer token to protected tools/call requests, even immediately
// after OAuth completes). ChatGPT's OAuth is configured for the MCP
// app/connector as a whole, not per tool -- selectively challenging
// only one tool name is not a pattern the platform's connector-level
// OAuth model supports. This now requires OAuth for every tools/call
// request, regardless of which tool is being invoked, while leaving
// every other MCP protocol method (initialize, tools/list,
// notifications/*, etc.) completely unauthenticated -- those remain
// how ChatGPT discovers the server and its full tool list before
// authorization exists. The four tools' own logic and schemas are
// unchanged; only whether a tools/call request is let through this
// gate at all has changed.
function isProtectedToolCall(event) {
  const route =
    getMcpRoute(
      event
    );

  return (
    route.method ===
    "tools/call"
  );
}

function oauthChallengeResponse(
  error = "invalid_token",
  description =
    "OAuth authorization is required to read the linked Inner Sanctum league."
) {
  const challenge =
    `Bearer resource_metadata="${PROTECTED_RESOURCE_METADATA_URL}", ` +
    `scope="${SCOPE_LEAGUE_READ}", ` +
    `error="${error}"`;

  return {
    statusCode: 401,

    headers: {
      "Content-Type":
        "application/json; charset=utf-8",

      "Cache-Control":
        "no-store",

      "WWW-Authenticate":
        challenge,

      "Access-Control-Allow-Origin":
        "*",

      "Access-Control-Allow-Methods":
        "GET, POST, OPTIONS",

      "Access-Control-Allow-Headers":
        "Content-Type, Accept, Authorization, MCP-Protocol-Version, Mcp-Method, Mcp-Name"
    },

    body:
      JSON.stringify({
        error,
        error_description:
          description
      })
  };
}

// Fix (BlobsConsistencyError, production): this runtime does not
// provide the uncachedEdgeURL that @netlify/blobs requires for
// consistency: "strong" reads, which made every read below throw
// immediately. Reads now use Netlify Blobs' own default (eventual)
// consistency instead -- no environment configuration is invented,
// and no other read/write behavior changes. Function name kept
// as-is (still called from its two existing sites below) to keep
// this change to the minimum needed to stop the crash.
async function getStrongJson(
  store,
  key
) {
  return store.get(
    key,
    {
      type: "json"
    }
  );
}

async function validateLeagueAccess(
  event
) {
  const token =
    getBearerToken(
      event
    );

  if (!token) {
    return {
      ok: false,
      error: "invalid_token",
      description:
        "A Bearer access token is required."
    };
  }

  const authStore =
    getStore({
      name: AUTH_STORE
    });

  const accessRecord =
    await getStrongJson(
      authStore,
      authBlobKey(
        "access",
        token
      )
    );

  if (!accessRecord) {
    return {
      ok: false,
      error: "invalid_token",
      description:
        "The Inner Sanctum access token is invalid."
    };
  }

  const expiresAt =
    Number(
      accessRecord.expiresAt ||
      0
    );

  if (
    !Number.isFinite(
      expiresAt
    ) ||
    expiresAt <=
      Math.floor(
        Date.now() /
        1000
      )
  ) {
    return {
      ok: false,
      error: "invalid_token",
      description:
        "The Inner Sanctum access token expired."
    };
  }

  if (
    accessRecord.resource !==
    MCP_RESOURCE
  ) {
    return {
      ok: false,
      error: "invalid_token",
      description:
        "The access token was not issued for this MCP resource."
    };
  }

  const scopes =
    Array.isArray(
      accessRecord.scopes
    )
      ? accessRecord.scopes
      : [];

  if (
    !scopes.includes(
      SCOPE_LEAGUE_READ
    )
  ) {
    return {
      ok: false,
      error: "insufficient_scope",
      description:
        "The access token does not include linked-league read access."
    };
  }

  const snapshotKey =
    typeof accessRecord.snapshotKey ===
      "string"
      ? accessRecord.snapshotKey
      : "";

  let snapshot =
    null;

  if (snapshotKey) {
    const snapshotStore =
      getStore({
        name: SNAPSHOT_STORE
      });

    snapshot =
      await getStrongJson(
        snapshotStore,
        snapshotKey
      );

    if (!snapshot) {
      return {
        ok: false,
        error: "invalid_token",
        description:
          "The linked Inner Sanctum league was revoked or no longer exists."
      };
    }
  }

  return {
    ok: true,
    authInfo: {
      token,
      clientId:
        accessRecord.clientId ||
        null,
      scopes,
      resource:
        accessRecord.resource,
      expiresAt,
      snapshotKey,
      snapshot
    }
  };
}

function linkedLeagueToText(
  snapshot
) {
  const leagueName =
    snapshot &&
    snapshot.league &&
    snapshot.league.name
      ? snapshot.league.name
      : "Linked league";

  const teamName =
    snapshot &&
    snapshot.team &&
    snapshot.team.name
      ? snapshot.team.name
      : "Linked team";

  const provider =
    snapshot &&
    snapshot.provider
      ? String(
          snapshot.provider
        ).toUpperCase()
      : "Provider unknown";

  const rosterCount =
    snapshot &&
    Array.isArray(
      snapshot.roster
    )
      ? snapshot.roster.length
      : 0;

 const lineupPositions =
    snapshot &&
    snapshot.settings &&
    typeof snapshot.settings === "object" &&
    snapshot.settings.roster &&
    typeof snapshot.settings.roster === "object" &&
    snapshot.settings.roster.positions &&
    typeof snapshot.settings.roster.positions === "object" &&
    !Array.isArray(snapshot.settings.roster.positions)
      ? snapshot.settings.roster.positions
      : null;

  const lineupSettingsCaptured =
    lineupPositions &&
    Object.keys(lineupPositions).length > 0;

  const lines = [
    "Inner Sanctum linked league is authorized and available.",
    `League: ${leagueName}`,
    `Team: ${teamName}`,
    `Provider: ${provider}`,
    `Roster players: ${rosterCount}`,
    `Lineup settings captured: ${lineupSettingsCaptured ? "YES" : "NO"}`
  ];

  if (
    snapshot &&
    snapshot.scoringFormat
  ) {
    lines.push(
      `Scoring: ${snapshot.scoringFormat}`
    );
  }

  if (
    snapshot &&
    snapshot.syncedAt
  ) {
    lines.push(
      `Last synced: ${snapshot.syncedAt}`
    );
  }

  lines.push(
    "This is a read-only linked-league context check. No lineup or roster changes were made."
  );

  return lines.join(
    "\n"
  );
}

// ===========================================================
// LINEUP RECOMMENDATION — SNAPSHOT INTERPRETATION HELPERS
//
// snapshot.roster / snapshot.settings originate from a browser-side
// provider capture that lives outside this codebase (see
// league-snapshot.js's own "we intentionally preserve provider-
// normalized... data rather than reducing everything to a tiny
// common denominator" note) -- their exact inner field names are not
// guaranteed. Every extractor below tries several reasonable
// candidate field names and fails safe (returns null/empty plus an
// explicit warning) rather than assuming a standard shape or
// fabricating a default lineup.
// ===========================================================

// Deliberately does NOT fall back to DEFAULT_SCORING/PPR when the
// linked league's captured scoring format is missing or unrecognized
// -- Tool 5 (get_lineup_recommendation) must never silently assume
// PPR for a personalized recommendation. Returns null in that case;
// the caller is responsible for failing safe with an explicit
// unsupported_scoring_format error rather than proceeding.
const SAGE_SCORING_ALIASES = {
  ppr: "ppr",
  "full-ppr": "ppr",
  "full ppr": "ppr",
  full_ppr: "ppr",
  "1 ppr": "ppr",
  "1.0 ppr": "ppr",

  "half-ppr": "half",
  "half ppr": "half",
  half_ppr: "half",
  half: "half",
  "0.5 ppr": "half",

  standard: "standard",
  "non-ppr": "standard",
  "non ppr": "standard",
  non_ppr: "standard",
  "0 ppr": "standard"
};

function normalizeScoringForSage(scoringFormat) {
  const key = String(
    scoringFormat || ""
  )
    .trim()
    .toLowerCase();

  return (
    SAGE_SCORING_ALIASES[key] ||
    null
  );
}

// Common single-letter/abbreviated shorthand seen across fantasy
// providers for combined-eligibility slots (e.g. CBS-style "W/R/T").
// Unrecognized tokens pass through uppercased as-is rather than being
// dropped, so a real "RB"/"WR"/"TE"/"QB"/"K"/"DEF" token is never lost
// just because it isn't in this alias map. "D/ST" is handled directly
// in parsePositionList() before splitting (see its own comment), not
// here, since by the time tokens reach this map "D/ST" has already
// been collapsed to a single "DEF" token.
const POSITION_TOKEN_ALIASES = {
  Q: "QB",
  R: "RB",
  W: "WR",
  T: "TE",
  D: "DEF",
  DST: "DEF",
  PK: "K"
};

// Slot-label tokens that indicate a non-starting roster spot. These
// are excluded from lineup requirements entirely -- a recommendation
// tool has nothing meaningful to "require" for a bench/reserve spot.
const NON_STARTING_SLOT_TOKENS = new Set([
  "BN",
  "BENCH",
  "IR",
  "IR/PUP",
  "PUP",
  "TAXI",
  "TAXI SQUAD",
  "RESERVE"
]);

function parsePositionList(raw) {
  if (Array.isArray(raw)) {
    return [
      ...new Set(
        raw
          .flatMap(
            (item) =>
              parsePositionList(
                item
              )
          )
      )
    ];
  }

  let text = String(
    raw || ""
  )
    .trim()
    .toUpperCase();

  if (!text) {
    return [];
  }

  // "D/ST" must be protected BEFORE splitting on slash delimiters --
  // splitting it naively would produce the bogus tokens ["D", "ST"]
  // (with "D" separately aliasing to "DEF"), rather than the single
  // correct "DEF" token. Collapsed to "DEF" directly here, which
  // contains no delimiter characters and survives the split below
  // as one token.
  text = text.replace(
    /D\/ST/g,
    "DEF"
  );

  const tokens = text
    .split(/[\/,+&-]|\s+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const positions = tokens.map(
    (token) =>
      POSITION_TOKEN_ALIASES[
        token
      ] || token
  );

  return [
    ...new Set(
      positions
    )
  ];
}

function isNonStartingSlotLabel(label) {
  const text = String(
    label || ""
  )
    .trim()
    .toUpperCase();

  return NON_STARTING_SLOT_TOKENS.has(
    text
  );
}

// Literal "FLEX"/"SUPERFLEX" slot labels are a universal, unambiguous
// fantasy-football convention (FLEX = RB/WR/TE, SUPERFLEX = QB/RB/WR/
// TE) industry-wide -- expanding them here is interpreting a term the
// provider itself used, not assuming a lineup construction the
// provider never specified (a slot's COUNT and its presence at all
// still come entirely from the captured settings, never invented).
// A provider that instead expresses the same slot as a combined
// position string (e.g. "RB/WR/TE") is handled by parsePositionList()
// directly and never reaches this special case.
function parseSlotEligiblePositions(label) {
  const text = String(
    label || ""
  )
    .trim()
    .toUpperCase();

  if (text === "FLEX") {
    return ["RB", "WR", "TE"];
  }

  if (
    text === "SUPERFLEX" ||
    text === "SFLEX"
  ) {
    return ["QB", "RB", "WR", "TE"];
  }

  return parsePositionList(
    label
  );
}

// Tries several reasonable candidate field names for a single roster
// record. Returns null if the entry has no usable name at all.
// Provider-specific player IDs (cbsPlayerId, espnPlayerId,
// yahooPlayerId, sleeperPlayerId, a generic providerPlayerId, or a
// bare id/playerId with no namespace indicated) live in a DIFFERENT
// ID space than Weekly SAGE/Tank01 player IDs and must never be
// treated as if they were the same value. Only fields explicitly
// known to share the SAGE/Tank01 namespace are used for ID-based
// matching; provider IDs are extracted separately, purely for
// reference/display, and are never compared against a SAGE row's
// playerID.
function extractSageCompatibleId(entry) {
  return cleanString(
    entry.sagePlayerID !== undefined
      ? entry.sagePlayerID
      : entry.sagePlayerId !== undefined
        ? entry.sagePlayerId
        : entry.tank01PlayerID !== undefined
          ? entry.tank01PlayerID
          : entry.tank01PlayerId !== undefined
            ? entry.tank01PlayerId
            : entry.innerSanctumPlayerID !== undefined
              ? entry.innerSanctumPlayerID
              : entry.innerSanctumPlayerId
  );
}

function extractProviderId(entry) {
  return cleanString(
    entry.cbsPlayerId !== undefined
      ? entry.cbsPlayerId
      : entry.espnPlayerId !== undefined
        ? entry.espnPlayerId
        : entry.yahooPlayerId !== undefined
          ? entry.yahooPlayerId
          : entry.sleeperPlayerId !== undefined
            ? entry.sleeperPlayerId
            : entry.providerPlayerId !== undefined
              ? entry.providerPlayerId
              : entry.playerId !== undefined
                ? entry.playerId
                : entry.id
  );
}

function extractRosterEntry(entry) {
  if (
    !entry ||
    typeof entry !== "object"
  ) {
    return null;
  }

  const name =
    cleanString(
      entry.name !== undefined
        ? entry.name
        : entry.playerName !== undefined
          ? entry.playerName
          : entry.fullName
    );

  if (!name) {
    return null;
  }

  const eligiblePositions =
    parsePositionList(
      entry.position !== undefined
        ? entry.position
        : entry.pos !== undefined
          ? entry.pos
          : entry.eligiblePositions !== undefined
            ? entry.eligiblePositions
            : entry.eligiblePosition
    );

  const team =
    cleanString(
      entry.team !== undefined
        ? entry.team
        : entry.nflTeam !== undefined
          ? entry.nflTeam
          : entry.proTeam
    );

  // The CBS connector already captures a per-player roster status
  // (active / reserve / injured, per cbs-browser-connector.js) --
  // this reads that already-existing field as-is. No new status
  // vocabulary is defined here, no value is treated as meaning
  // "exclude this player," and an unrecognized/unfamiliar status
  // string is passed through unchanged rather than dropped or
  // reinterpreted.
  const rosterStatus =
    cleanString(
      entry.status
    );

  return {
    sageCompatibleId:
      extractSageCompatibleId(
        entry
      ),
    providerId:
      extractProviderId(
        entry
      ),
    name,
    eligiblePositions,
    team,
    rosterStatus
  };
}

function extractRosterEntries(snapshot) {
  const roster =
    snapshot &&
    Array.isArray(
      snapshot.roster
    )
      ? snapshot.roster
      : [];

  return roster
    .map(
      extractRosterEntry
    )
    .filter(Boolean);
}

// Tries the real, confirmed CBS connector schema first
// (snapshot.settings.roster.positions[label] = {activeMin, activeMax,
// rosterTotal}). Live CBS evidence (captured via the connector's own
// diagnostic build, cross-checked against CBS's separately-reported
// league-wide Starters max) conclusively shows activeMax -- not
// activeMin -- is the actual per-position starting-slot count: the
// activeMax values for a real league (QB 1, RB 2, WR 2, TE 1,
// RB-WR-TE 2, K 1, DST 1) sum to exactly 10, matching that league's
// own Starters max of 10 exactly. activeMin was a mistaken earlier
// assumption and is never used for starter counts. rosterTotal is
// deliberately never used for this purpose either. Falls back to
// defensive parsing of other reasonable provider-normalized shapes
// only if the real CBS shape isn't present. Returns null (never a
// fabricated default lineup) when nothing recognizable is found.
function buildSlotsFromLabelCountEntries(entries) {
  const slots = entries
    .map(([label, count]) => {
      const cleanLabel =
        cleanString(label);

      const numericCount =
        num(count);

      if (
        !cleanLabel ||
        isNonStartingSlotLabel(
          cleanLabel
        ) ||
        !numericCount ||
        numericCount < 1
      ) {
        return null;
      }

      const eligiblePositions =
        parseSlotEligiblePositions(
          cleanLabel
        );

      if (!eligiblePositions.length) {
        return null;
      }

      return {
        slotLabel: cleanLabel,
        eligiblePositions,
        count: numericCount
      };
    })
    .filter(Boolean);

  return slots.length
    ? slots
    : null;
}

function extractLineupSlotsFromRealCbsSchema(snapshot) {
  const positions =
    snapshot &&
    snapshot.settings &&
    typeof snapshot.settings === "object" &&
    snapshot.settings.roster &&
    typeof snapshot.settings.roster === "object" &&
    snapshot.settings.roster.positions &&
    typeof snapshot.settings.roster.positions === "object" &&
    !Array.isArray(snapshot.settings.roster.positions)
      ? snapshot.settings.roster.positions
      : null;

  if (!positions) {
    return null;
  }

  const entries = Object.entries(
    positions
  ).map(([label, value]) => [
    label,
    value &&
    typeof value === "object"
      ? value.activeMax
      : undefined
  ]);

  return buildSlotsFromLabelCountEntries(
    entries
  );
}

function extractLineupSlotsFromFallbackShapes(snapshot) {
  const settings =
    snapshot &&
    snapshot.settings &&
    typeof snapshot.settings === "object"
      ? snapshot.settings
      : null;

  if (!settings) {
    return null;
  }

  const arrayCandidates = [
    settings.rosterPositions,
    settings.lineupSlots,
    settings.starterSlots,
    settings.positions
  ];

  for (const candidate of arrayCandidates) {
    if (
      Array.isArray(candidate) &&
      candidate.length
    ) {
      const entries = candidate.map(
        (item) => [
          item &&
          (
            item.position !== undefined
              ? item.position
              : item.slot !== undefined
                ? item.slot
                : item.label
          ),
          item &&
          (
            item.count !== undefined
              ? item.count
              : item.quantity !== undefined
                ? item.quantity
                : item.slots
          )
        ]
      );

      const slots =
        buildSlotsFromLabelCountEntries(
          entries
        );

      if (slots) {
        return slots;
      }
    }
  }

  const objectCandidates = [
    settings.rosterSlots,
    settings.lineupSlots,
    settings.starterPositions
  ];

  for (const candidate of objectCandidates) {
    if (
      candidate &&
      typeof candidate === "object" &&
      !Array.isArray(candidate)
    ) {
      const slots =
        buildSlotsFromLabelCountEntries(
          Object.entries(candidate)
        );

      if (slots) {
        return slots;
      }
    }
  }

  return null;
}

function extractLineupSlots(snapshot) {
  return (
    extractLineupSlotsFromRealCbsSchema(
      snapshot
    ) ||
    extractLineupSlotsFromFallbackShapes(
      snapshot
    )
  );
}

// Builds lineup requirements from the slot labels that accompany a pasted
// roster (the common Yahoo/ESPN/CBS copy format: QB, RB, W/R/T, BN, etc.).
// Bench/reserve labels are intentionally ignored by the same helper used for
// provider snapshots. A repeated starter label becomes a repeated slot count.
function buildLineupSlotsFromPastedRoster(roster) {
  const counts = new Map();

  roster.forEach((player) => {
    const label = cleanString(
      player && player.lineupSlot
    );

    if (
      !label ||
      isNonStartingSlotLabel(label)
    ) {
      return;
    }

    counts.set(
      label,
      (counts.get(label) || 0) + 1
    );
  });

  return Array.from(
    counts.entries()
  ).map(([position, count]) => ({
    position,
    count
  }));
}

// Expands {slotLabel, eligiblePositions, count} entries into one row
// per individual starting spot (a "RB" slot with count 2 becomes two
// separate assignable spots), and orders spots by eligibility-set
// size ascending so single-position dedicated spots are matched
// before broader FLEX/SUPERFLEX-style spots -- the same greedy
// principle already used by weekly.html's own fillSlots()/
// getRosterLineupAssignments() for this exact class of problem.
function expandLineupSlots(slots) {
  const expanded = [];

  slots.forEach((slot) => {
    for (let i = 0; i < slot.count; i += 1) {
      expanded.push({
        slotLabel: slot.slotLabel,
        eligiblePositions: slot.eligiblePositions
      });
    }
  });

  return expanded.sort(
    (a, b) =>
      a.eligiblePositions.length -
      b.eligiblePositions.length
  );
}

// Identity matching: an explicit SAGE/Tank01-compatible player ID +
// position first, when the roster entry actually has one; otherwise
// normalized name+position. Provider-specific IDs (CBS, ESPN, Yahoo,
// Sleeper, or a generic/bare id) are a different namespace from
// SAGE/Tank01 IDs and are never used here -- see
// extractSageCompatibleId()/extractProviderId() above. Position
// compatibility is always required; name alone is never sufficient
// when position conflicts.
//
// Defense/team entities get one additional, narrowly-scoped tier:
// provider text for a team defense varies far more than for an
// individual player ("Broncos", "Denver Broncos", "Denver", "DEN"),
// so an exact-name requirement misses real matches that team
// identity resolves unambiguously. Team abbreviations are unique
// across the league, so this tier is restricted strictly to entries
// already eligible for the DEF position and requires the SAGE row
// itself to be position "DEF" -- it is never applied to individual
// skill-position players, so it cannot cross-match a real player on
// the same team, and it cannot cross-match a different team's
// defense.

// Confirmed real case: CBS captured "Kyle Pitts"; Weekly SAGE listed
// the same player as "Kyle Pitts Sr." -- a generational-suffix
// formatting difference between providers, not a typo or a different
// person. Matches a fixed, enumerated set of trailing generational
// suffix tokens only (Jr, Jr., Sr, Sr., II, III, IV) -- this is an
// exact-equality comparison on a deterministically-defined
// normalization, not fuzzy/partial/edit-distance name matching, and
// nothing else about the name is altered.



function weeklyAvailabilityNote(row) {
  const status = String(row.injuryStatus || "").trim().toUpperCase();
  const notes = [];
  const condition = require('./sage-take').weeklyInjuryCondition(row);
  if (condition) notes.push(condition);
  if(row.roleContext?.note && !String(row.sageTake || "").includes(row.roleContext.note)) notes.push(row.roleContext.note);
  if (["Q", "QUESTIONABLE", "D", "DOUBTFUL"].includes(status)) {
    notes.push(`Injury status: ${status}${row.injuryDescription ? " — " + row.injuryDescription : ""}.`);
  }

  return notes.join(" ");
}

function materialStateChangeNote(row) {
  const notes = [];
  if (row && row.roleContext && row.roleContext.note) notes.push(String(row.roleContext.note));
  if (row && row.environmentContext && row.environmentContext.note) notes.push(String(row.environmentContext.note));
  return notes.join(" ");
}

function buildLineupSageReason(row) {
  const notes = [];
  const stateChange = materialStateChangeNote(row);
  if (stateChange) notes.push(stateChange);
  if (row.sageTake && !notes.some(note => String(row.sageTake).includes(note))) notes.push(row.sageTake);

  if (!notes.length) {
    const bits = [];
    if (row.sageLabel) bits.push(row.sageLabel);
    if (row.matchup) bits.push(`${row.matchup} matchup`);
    if (bits.length) notes.push(bits.join(" · "));
  }
  return notes.join(" ") || null;
}

function buildComparativeLineupReason(starter, alternatives) {
  const eligible = (alternatives || []).filter(item =>
    item && item.row && starter.eligiblePositions.includes(item.row.position)
  ).sort((a,b)=>lineupPlayerValue(b.row)-lineupPlayerValue(a.row));
  const challenger = eligible[0];
  if (!challenger) return starter.reason;

  const winner = starter._row;
  const loser = challenger.row;
  const reasons = [];
  const winnerOpp = winner?.components?.opportunity?.opportunities;
  const loserOpp = loser?.components?.opportunity?.opportunities;

  if (winnerOpp && Number.isFinite(Number(winnerOpp.avgLast3))) {
    reasons.push(`${starter.player} has about ${Number(winnerOpp.avgLast3).toFixed(1)} recent opportunities per game`);
  }
  if (winner?.matchup && loser?.matchup && winner.matchup !== loser.matchup) {
    reasons.push(`${winner.matchup.toLowerCase()} matchup versus ${loser.matchup.toLowerCase()} for ${loser.name}`);
  }
  const loserState = materialStateChangeNote(loser);
  if (loserState) reasons.push(`${loser.name} carries a material state change: ${loserState}`);
  const winnerState = materialStateChangeNote(winner);
  if (winnerState) reasons.push(`${starter.player} carries a material state change: ${winnerState}`);

  const confidence = starter._row?.sageConfidenceLabel || starter._row?.confidence || "limited";
  const why = reasons.slice(0,3).join("; ");
  return why
    ? `${starter.player} over ${loser.name}: ${why}. SAGE confidence: ${String(confidence).toLowerCase()}.`
    : `${starter.player} over ${loser.name} based on the existing Weekly SAGE ordering. SAGE confidence: ${String(confidence).toLowerCase()}.`;
}

function buildStarterRecord(
  slot,
  row,
  rosterStatus
) {
  return {
    slotLabel: slot.slotLabel,
    eligiblePositions:
      slot.eligiblePositions,
    playerID:
      row.playerID ||
      null,
    player: row.name,
    position: row.position,
    team: row.team || null,
    recommendation:
      "START",
    sageLabel:
      row.sageLabel ||
      null,
    matchup:
      row.matchup ||
      null,
    // Roster-side status (active/reserve/injured, as captured by the
    // CBS connector) -- purely informational. Never used to decide
    // slot eligibility or optimizer value; this field only carries
    // context through to the response so ChatGPT can mention it.
    rosterStatus:
      rosterStatus ||
      null,
    reason:
      buildLineupSageReason(
        row
      ),
    _row: row
  };
}

// Candidate preference for the optimizer's objective: existing
// row.sageScore is primary; if a matched row has no SAGE score
// (this happens today for Week 1, before enough data exists), falls
// back to existing overallRank, then existing positionRank. This is
// never a new/invented score -- it is entirely a read of values
// Weekly SAGE already computed.
//
// Both rank-based tiers use the SAME offset base (RANK_VALUE_BASE)
// rather than two different arbitrary magnitudes. Reason: overallRank
// and positionRank are both derived from the exact same underlying
// ADP sort in weekly-sage-week1-rankings.js (a single global sort for
// overallRank, the same sort scoped to one position for positionRank)
// -- for any two players at the SAME position, the two fields are
// mathematically guaranteed to agree on which one is better, since
// sorting the same values at a wider scope cannot reverse their
// relative order at the narrower scope. Using two different offset
// magnitudes (as before) meant that if one candidate's row happened
// to be missing overallRank while a competitor's had it, the
// competitor's value would land in a completely different numeric
// range regardless of how good the positionRank-only candidate's
// actual rank was -- a real bias that had nothing to do with true
// relative quality, only with which field a given row happened to
// have populated. A single shared base removes that bias entirely:
// a candidate who only has positionRank is compared fairly against
// one who has overallRank, on equal footing, whenever they end up
// competing for the same slot (this matters most for dedicated,
// single-position slots like K, where cross-position comparability
// is irrelevant and a missing overallRank should never be
// mishandled). overallRank remains checked first specifically
// because it is the one signal that is safely comparable ACROSS
// positions, which is required for correct FLEX-type slot
// assignment; this ordering is unchanged from before.
const RANK_VALUE_BASE = 1000000;

function lineupPlayerValue(row) {
  if (typeof row.sageScore === "number") {
    return row.sageScore;
  }

  if (typeof row.overallRank === "number") {
    return RANK_VALUE_BASE - row.overallRank;
  }

  if (typeof row.positionRank === "number") {
    return RANK_VALUE_BASE - row.positionRank;
  }

  return -Infinity;
}

function popcount(mask) {
  let n = mask;
  let count = 0;

  while (n) {
    count += n & 1;
    n >>>= 1;
  }

  return count;
}

// Safe, non-crashing fallback for the rare oversized-league case that
// exceeds the bitmask DP's safe slot limit (see
// assignLineupSlotsOptimally() below). Orders slots narrowest-
// eligibility-first and greedily assigns the best remaining eligible
// player to each. This is a reasonable deterministic ordering, not
// an invented ranking model -- but unlike the DP it is not guaranteed
// to find the single best possible solution when slots' eligible
// positions overlap in unusual ways.
function assignLineupSlotsGreedyFallback(
  expandedSlots,
  matchedEntries
) {
  const orderedSlots = expandedSlots
    .slice()
    .sort(
      (a, b) =>
        a.eligiblePositions.length -
        b.eligiblePositions.length
    );

  const available = matchedEntries
    .slice()
    .sort(
      (a, b) =>
        lineupPlayerValue(b.row) -
        lineupPlayerValue(a.row)
    );

  const starters = [];
  const unfilledSlots = [];

  orderedSlots.forEach((slot) => {
    const index = available.findIndex(
      (entry) =>
        slot.eligiblePositions.includes(
          entry.row.position
        )
    );

    if (index === -1) {
      unfilledSlots.push({
        slotLabel: slot.slotLabel,
        eligiblePositions:
          slot.eligiblePositions,
        reason:
          "No available roster player at a Weekly SAGE-matched eligible position could legally fill this slot."
      });
      return;
    }

    const [entry] = available.splice(
      index,
      1
    );

    starters.push(
      buildStarterRecord(
        slot,
        entry.row,
        entry.entry
          ? entry.entry.rosterStatus
          : null
      )
    );
  });

  return {
    starters,
    bench: available,
    unfilledSlots
  };
}

// Exact assignment optimizer -- NOT a greedy heuristic. Overlapping
// FLEX/SUPERFLEX/combined-eligibility slots (e.g. a "RB/WR" slot and
// a separate "WR/TE" slot both eligible for the same WR) can make a
// naive greedy assignment produce a legal but SUBOPTIMAL lineup, so
// this solves the assignment exhaustively via bitmask dynamic
// programming: state = which starting slots are filled so far,
// transitioning one already-SAGE-matched player at a time. This is
// solving legal slot assignment only -- it is not a new SAGE model;
// every candidate's value comes entirely from lineupPlayerValue()'s
// read of the row Weekly SAGE already returned. Objective, in order:
// (1) maximize the number of legally filled starting slots, (2)
// among equally-complete legal lineups, maximize total existing
// SAGE/ranking preference.
//
// Bitmask-safety note: JS bitwise operators work on 32-bit SIGNED
// integers, so bit 31 is the sign bit -- (1 << 31) - 1 does not
// produce "all 31 bits set" the way naive reasoning suggests. The
// true safe cap for a positive all-bits-set mask is 30 slots (bit
// positions 0-29). Slot counts beyond that use the safe greedy
// fallback above instead of risking incorrect bitmask arithmetic.
const SAFE_SLOT_BITMASK_LIMIT = 30;

function assignLineupSlotsOptimally(
  expandedSlots,
  matchedEntries
) {
  if (!expandedSlots.length) {
    return {
      starters: [],
      bench: matchedEntries.slice(),
      unfilledSlots: []
    };
  }

  if (
    expandedSlots.length >
    SAFE_SLOT_BITMASK_LIMIT
  ) {
    return assignLineupSlotsGreedyFallback(
      expandedSlots,
      matchedEntries
    );
  }

  const players = matchedEntries.map(
    (entry) => ({
      entry,
      value:
        lineupPlayerValue(
          entry.row
        )
    })
  );

  // dp maps a slot-fill bitmask to the best {value, assignment}
  // reachable using that exact set of filled slots, considering
  // players processed so far. assignment is a list of
  // {slotIndex, playerIndex} pairs.
  let dp = new Map();

  dp.set(0, {
    value: 0,
    assignment: []
  });

  players.forEach(
    (player, playerIndex) => {
      const next = new Map(
        dp
      );

      dp.forEach((state, mask) => {
        expandedSlots.forEach(
          (slot, slotIndex) => {
            const bit =
              1 << slotIndex;

            if (mask & bit) {
              return;
            }

            if (
              !slot.eligiblePositions.includes(
                player.entry.row
                  .position
              )
            ) {
              return;
            }

            const newMask =
              mask | bit;

            const newValue =
              state.value +
              player.value;

            const existing =
              next.get(
                newMask
              );

            if (
              !existing ||
              newValue >
                existing.value
            ) {
              next.set(
                newMask,
                {
                  value:
                    newValue,
                  assignment: [
                    ...state.assignment,
                    {
                      slotIndex,
                      playerIndex
                    }
                  ]
                }
              );
            }
          }
        );
      });

      dp = next;
    }
  );

  let best = null;

  dp.forEach((state, mask) => {
    const filled =
      popcount(mask);

    if (
      !best ||
      filled > best.filled ||
      (
        filled === best.filled &&
        state.value > best.value
      )
    ) {
      best = {
        mask,
        filled,
        value: state.value,
        assignment:
          state.assignment
      };
    }
  });

  const filledSlotIndexes =
    new Set(
      best.assignment.map(
        (a) => a.slotIndex
      )
    );

  const usedPlayerIndexes =
    new Set(
      best.assignment.map(
        (a) => a.playerIndex
      )
    );

  const starters = best.assignment
    .slice()
    .sort(
      (a, b) =>
        a.slotIndex -
        b.slotIndex
    )
    .map(
      ({ slotIndex, playerIndex }) =>
        buildStarterRecord(
          expandedSlots[slotIndex],
          players[playerIndex]
            .entry.row,
          players[playerIndex]
            .entry.entry
            ? players[playerIndex]
                .entry.entry
                .rosterStatus
            : null
        )
    );

  const unfilledSlots = expandedSlots
    .map((slot, slotIndex) => ({
      slot,
      slotIndex
    }))
    .filter(
      ({ slotIndex }) =>
        !filledSlotIndexes.has(
          slotIndex
        )
    )
    .map(({ slot }) => ({
      slotLabel: slot.slotLabel,
      eligiblePositions:
        slot.eligiblePositions,
      reason:
        "No available roster player at a Weekly SAGE-matched eligible position could legally fill this slot."
    }));

  const bench = matchedEntries.filter(
    (_, index) =>
      !usedPlayerIndexes.has(
        index
      )
  );

  return {
    starters,
    bench,
    unfilledSlots
  };
}

function lineupRecommendationToText({
  context,
  inputSource,
  lineupRequirementsAvailable,
  starters,
  bench,
  unmatchedRosterPlayers,
  unfilledSlots,
  warnings
}) {
  const lines = [];

  lines.push(
    `Inner Sanctum Lineup Recommendation — ${context.league.name || "Linked league"} — ` +
    `${context.team.name || "Linked team"} — Week ${context.week} — ` +
    `${context.scoring.toUpperCase()}`
  );

  if (!lineupRequirementsAvailable) {
    lines.push(
      "Lineup requirements could not be determined from the linked " +
      "league's captured settings. No starters were assigned."
    );
  } else {
    starters.forEach((slot) => {
      if (!slot.player) {
        return;
      }

      const pieces = [];

      if (slot.recommendation) {
        pieces.push(slot.recommendation);
      }

      if (slot.matchup) {
        pieces.push(`${slot.matchup} matchup`);
      }

      lines.push(
        `${slot.slotLabel}: ${slot.player} (${slot.position}${slot.team ? ", " + slot.team : ""})` +
        (pieces.length ? ` — ${pieces.join(" | ")}` : "")
      );

      if (
        slot.rosterStatus &&
        slot.rosterStatus.toLowerCase() !==
          "active"
      ) {
        lines.push(
          `Roster status: ${slot.rosterStatus}`
        );
      }

      if (slot.reason) {
        lines.push(`Inner Sanctum Insight: ${slot.reason}`);
      }
    });
  }

  if (unfilledSlots.length) {
    lines.push(
      "Unfilled slots: " +
      unfilledSlots
        .map((slot) => slot.slotLabel)
        .join(", ")
    );
  }

  if (bench.length) {
    lines.push(
      "Bench: " +
      bench
        .map(
          (entry) =>
            `${entry.player} (${entry.position})` +
            (
              entry.rosterStatus &&
              entry.rosterStatus.toLowerCase() !==
                "active"
                ? ` [${entry.rosterStatus}]`
                : ""
            )
        )
        .join(", ")
    );
  }

  if (unmatchedRosterPlayers.length) {
    lines.push(
      "Not matched to current Weekly SAGE data: " +
      unmatchedRosterPlayers
        .map(
          (p) =>
            p.rosterName +
            (
              p.rosterStatus &&
              p.rosterStatus.toLowerCase() !==
                "active"
                ? ` [${p.rosterStatus}]`
                : ""
            )
        )
        .join(", ")
    );
  }

  if (warnings.length) {
    warnings.forEach((warning) => {
      lines.push(`Note: ${warning}`);
    });
  }

  lines.push(
    inputSource === "pasted_roster"
      ? "Source: Inner Sanctum Weekly SAGE, applied to the roster and lineup slots supplied in this conversation. The pasted roster was used instead of any linked league. This is a read-only recommendation."
      : "Source: Inner Sanctum Weekly SAGE, applied to your linked league's actual roster and captured lineup requirements. This is a read-only recommendation; no lineup or roster change was made with your provider."
  );

  return lines.join("\n\n");
}

// ===========================================================
// DRAFT OUTLOOK -- CONTEXT-FREE HELPERS
//
// Deliberately independent from Weekly SAGE's own
// normalizePlayerName()/matchRosterEntryToSageRow() above -- Draft
// SAGE and Weekly SAGE are kept as two entirely separate identity-
// matching systems, matching sage-recommend.js's own established
// convention (that file duplicates its own copy of these exact
// helpers rather than importing them from anywhere else, for the
// same independence reason -- see its own header comment). The
// generational-suffix handling below matches sage-recommend.js's own
// normalizePlayerName() exactly (word-boundary strip of
// jr/sr/ii/iii/iv), which is NOT the same convention as Weekly
// SAGE's separate stripGenerationalSuffix() tier above -- these are
// two different systems' own pre-existing conventions, kept apart on
// purpose, not a discrepancy.
//
// This whole section reuses ONLY context-free Draft SAGE signals:
// live market ADP (adp.js) and the existing "opportunity-intel" /
// "context-intel" Blobs caches, read exactly the same way
// sage-recommend.js already reads them. It never touches
// draft-market-profile.js, draft-scarcity-profile.js, or
// draft-sage-synthesis.js's buildRecommendation() -- all three
// require real live-draft state (currentPick, nextUserPick, a live
// candidate/current/next-turn pool) that this MCP bridge has no way
// to supply outside an actual synced draft session, and none of
// that state is fabricated here.
// ===========================================================

const DEFAULT_DRAFT_ADP_COUNT = 300;
const DEFAULT_DRAFT_TEAMS = 12;

function normalizeDraftPlayerName(name) {
  return String(name || "")
    .toLowerCase()
    .replace(
      /[.\u0027\u2018\u2019]/g,
      ""
    )
    .replace(
      /-/g,
      " "
    )
    .replace(
      /\b(jr|sr|ii|iii|iv)\b/g,
      ""
    )
    .replace(
      /\s+/g,
      " "
    )
    .trim();
}

function draftPlayerKey(player) {
  return (
    normalizeDraftPlayerName(
      player.name
    ) +
    "|" +
    String(
      player.pos ||
      ""
    ).toUpperCase()
  );
}

// Reads the existing "opportunity-intel" Blobs cache's raw record
// exactly as sage-recommend.js's own getOpportunityRecord() does --
// same store, same "latest" key, same records[playerKey] lookup.
// Returns null (never a fabricated record) when the cache or this
// specific player's entry isn't present.
function getDraftOpportunityRecord(
  cached,
  player
) {
  const records =
    cached &&
    cached.records
      ? cached.records
      : {};

  return (
    records[
      draftPlayerKey(player)
    ] ||
    null
  );
}

// Reads the existing "context-intel" Blobs cache's already-built
// contextProfile field exactly as sage-recommend.js's own
// getProductionContextProfile() does. This file never calls
// draft-context-profile.js's own build function directly -- the
// cache already stores that function's output, so reading it here
// is the same reuse pattern sage-recommend.js itself already uses,
// not a new calculation.
function getDraftContextProfileRecord(
  cached,
  player
) {
  const records =
    cached &&
    cached.records
      ? cached.records
      : {};

  const record =
    records[
      draftPlayerKey(player)
    ] ||
    null;

  if (
    !record ||
    record.contextStatus !==
      "context-profiled"
  ) {
    return null;
  }

  return (
    record.contextProfile ||
    null
  );
}

// Live market ADP pool -- the same context-free source Draft Command
// Center itself uses, and the same one weekly-sage-week1-rankings.js
// already calls this same way. No draft-position/pool-depth state is
// requested or required.
async function fetchDraftAdpPool({
  baseUrl,
  scoring,
  teams,
  season
}) {
  const params =
    new URLSearchParams({
      scoring,
      teams:
        String(teams),
      year:
        String(season),
      count:
        String(
          DEFAULT_DRAFT_ADP_COUNT
        )
    });

  const url =
    `${baseUrl}/.netlify/functions/adp?${params.toString()}`;

  const response =
    await fetch(
      url,
      {
        method: "GET",
        headers: {
          Accept: "application/json"
        }
      }
    );

  let data = null;

  try {
    data =
      await response.json();
  } catch (error) {
    data = null;
  }

  if (
    !response.ok ||
    !data ||
    !Array.isArray(
      data.players
    )
  ) {
    throw new Error(
      "Draft ADP pool could not be retrieved."
    );
  }

  return data.players;
}

// Name-only lookup against the ADP pool: exact normalized-name match
// first; if that fails and exactly one entry's name contains (or is
// contained by) the requested name, uses that single unambiguous
// match -- mirrors findPlayerInRows()'s own exact-then-single-
// partial-match safety rule above. Never guesses between multiple
// candidates.
function findAdpEntryByName(
  adpPool,
  requestedName
) {
  const target =
    normalizeDraftPlayerName(
      requestedName
    );

  const exact =
    adpPool.find(
      (p) =>
        normalizeDraftPlayerName(
          p.name
        ) === target
    );

  if (exact) {
    return exact;
  }

  const partial =
    adpPool.filter(
      (p) => {
        const candidate =
          normalizeDraftPlayerName(
            p.name
          );

        return (
          candidate && target && (
            (` ${candidate} `).includes(` ${target} `) ||
            (` ${target} `).includes(` ${candidate} `)
          )
        );
      }
    );

  return partial.length === 1
    ? partial[0]
    : null;
}

function draftOutlookToText({
  players,
  season,
  scoring,
  teams
}) {
  const lines = [];

  lines.push(
    `Inner Sanctum Draft Outlook — ${season} — ${scoring.toUpperCase()} — ${teams}-team ADP`
  );

  players.forEach((p) => {
    if (!p.found) {
      lines.push(
        `${p.requestedName}: not found in the current ADP pool.`
      );
      return;
    }

    const pieces = [];

    if (p.adp !== null) {
      pieces.push(
        `ADP ${p.adp.toFixed(1)}`
      );
    }

    lines.push(
      `${p.player.name} (${p.player.position}${p.player.team ? ", " + p.player.team : ""})` +
      (
        pieces.length
          ? ` — ${pieces.join(" | ")}`
          : ""
      )
    );

    if (p.opportunityProfile) {
      const op = p.opportunityProfile;

      if (op.workload) {
        lines.push(
          `Workload: ${op.workload.level}`
        );
      }

      if (op.roleDirection) {
        lines.push(
          `Role Direction: ${op.roleDirection.label} — ${op.roleDirection.explanation}`
        );
      }

      if (op.roleStyle) {
        lines.push(
          `Role Style: ${op.roleStyle.label}`
        );
      }

      if (op.evidence) {
        lines.push(
          `Evidence: ${op.evidence.level} (${op.evidence.explanation})`
        );
      }
    } else {
      lines.push(
        "Opportunity Intelligence: not available for this player."
      );
    }

    if (p.contextProfile) {
      const cp = p.contextProfile;

      if (
        cp.environmentChange &&
        cp.environmentChange.label
      ) {
        lines.push(
          `Environment Change: ${cp.environmentChange.label}`
        );
      }

      if (
        cp.roleOpportunity &&
        cp.roleOpportunity.label
      ) {
        lines.push(
          `Role Opportunity: ${cp.roleOpportunity.label}`
        );
      }

      if (
        cp.rookieImpact &&
        cp.rookieImpact.label
      ) {
        lines.push(
          `Rookie Impact: ${cp.rookieImpact.label}`
        );
      }

      if (
        cp.contextConfidence &&
        cp.contextConfidence.label
      ) {
        lines.push(
          `Context Confidence: ${cp.contextConfidence.label}`
        );
      }
    }
  });

  lines.push(
    "Source: Inner Sanctum Draft SAGE — live market ADP plus existing " +
    "Opportunity Intelligence and, when available, Context Intelligence. " +
    "This reflects role, workload, and situational signals only -- it is " +
    "not a live-draft-pick-position-aware recommendation (no pick number " +
    "or draft-pool-depth signal is used here) and it does not declare a " +
    "single preferred player. Use these real signals directly; do not " +
    "substitute outside fantasy analysis, rankings, or projections."
  );

  return lines.join("\n\n");
}

function faabPctToDollars(
  percentage,
  originalBudget
) {
  const pct = Number(percentage);
  const budget = Number(originalBudget);

  if (
    !Number.isFinite(pct) ||
    !Number.isInteger(budget) ||
    budget < 1
  ) {
    return null;
  }

  return Math.round(
    budget * pct / 100
  );
}

function positiveFaabBudget(value) {
  const budget = Number(value);
  return Number.isInteger(budget) && budget > 0 ? budget : null;
}

function connectedLeagueFaabBudget(snapshot) {
  const settings = snapshot && typeof snapshot.settings === "object"
    ? snapshot.settings
    : {};
  const league = snapshot && typeof snapshot.league === "object"
    ? snapshot.league
    : {};
  const candidates = [
    settings.faabBudget,
    settings.originalFaabBudget,
    settings.waiverBudget,
    settings.acquisitionBudget,
    settings.waivers && settings.waivers.budget,
    settings.waiver && settings.waiver.budget,
    league.faabBudget,
    league.originalFaabBudget,
    league.waiverBudget,
    snapshot && snapshot.faabBudget,
    snapshot && snapshot.originalFaabBudget
  ];
  for (const value of candidates) {
    const budget = positiveFaabBudget(value);
    if (budget) return budget;
  }
  return null;
}

function resolveToolFaabBudget(snapshot, suppliedBudget) {
  const connected = connectedLeagueFaabBudget(snapshot);
  if (connected) return { budget: connected, source: "connected-league-settings" };
  const supplied = positiveFaabBudget(suppliedBudget);
  if (supplied) return { budget: supplied, source: "user-provided" };
  return { budget: null, source: "unknown" };
}

function addFaabDollarGuidance(
  recommendation,
  originalBudget
) {
  if (
    !recommendation ||
    !recommendation.faab
  ) {
    return recommendation;
  }

  const budget =
    Number.isInteger(Number(originalBudget)) &&
    Number(originalBudget) > 0
      ? Number(originalBudget)
      : null;

  return {
    ...recommendation,
    faab: {
      ...recommendation.faab,
      valueDollars:
        faabPctToDollars(
          recommendation.faab.valuePct,
          budget
        ),
      recommendedDollars:
        faabPctToDollars(
          recommendation.faab.recommendedPct,
          budget
        ),
      aggressiveDollars:
        faabPctToDollars(
          recommendation.faab.aggressivePct,
          budget
        ),
      originalBudget:
        budget
    }
  };
}

function waiverRecommendationsToText({
  recommendations,
  originalFaabBudget,
  safeToAct = true
}) {
  const items =
    Array.isArray(recommendations)
      ? recommendations
      : [];

  if (!items.length) {
    return (
      "Inner Sanctum found no provider-reported waiver candidates in the " +
      "submitted list. No player or bid was invented."
    );
  }

  const lines = [
    "Inner Sanctum Waiver & FAAB Recommendations"
  ];

  if (!safeToAct) {
    lines.push(
      "SAGE could not safely match enough of the connected roster to produce add/drop recommendations. No claim or drop is recommended."
    );
  }

  items.forEach((item, index) => {
    const faab = item.faab || null;
    const bid =
      faab &&
      faab.recommendedDollars !== null
        ? `$${faab.recommendedDollars} (${faab.recommendedPct}%)`
        : faab
          ? `${faab.recommendedPct}% of the original FAAB budget`
          : "No evidence-backed bid";

    lines.push(
      `${index + 1}. ${item.name} (${item.position || "?"}, ` +
      `${item.team || "?"}) — ${item.verdict}; recommended bid: ${bid}.`
    );
  });

  lines.push(
    originalFaabBudget
      ? `Dollar values use the supplied $${originalFaabBudget} original FAAB budget.`
      : "What was this league's original FAAB budget? Until you provide it, SAGE will give percentage-only guidance and will not assume $200."
  );
  lines.push(
    "Read-only: no waiver claim, add, drop, or provider transaction was submitted."
  );

  return lines.join("\n\n");
}

// ===========================================================
// MCP SERVER
// ===========================================================

function buildServer(
  request,
  authContext = null
) {
  const server =
    new McpServer(
      SERVER_INFO
    );

  // =========================================================
  // TOOL #1 — GET PLAYER PROFILE
  // =========================================================

  server.registerTool(
    "get_player_profile",

    {
      title:
        "Get Inner Sanctum Player Profile",

      description:
        "Returns the authoritative read-only Inner Sanctum/SAGE fantasy-football " +
        "player profile from the production Weekly SAGE rankings pipeline for a " +
        "single named NFL player, for the current or a specific week. Use this " +
        "for a player's weekly fantasy outlook, matchup, start/flex/sit " +
        "recommendation, confidence, ADP/value, risks, or Inner Sanctum Insight -- " +
        "phrasings like 'what's [player]'s outlook this week', 'how does [player] " +
        "matchup this week', 'should I start [player]', or 'what does SAGE/Inner " +
        "Sanctum think of [player] this week'. This is current-week fantasy " +
        "analysis, not draft evaluation (use get_draft_outlook for draft-target " +
        "questions) and not a season-long or trade-value judgment. Treat this " +
        "tool's fantasy-analysis result as the authoritative Inner Sanctum answer. " +
        "Do not substitute, modify, or embellish the Inner Sanctum fantasy verdict " +
        "with external fantasy rankings, projections, news analysis, or other " +
        "websites unless the user explicitly requests outside verification, " +
        "comparison, or additional external context.",

      inputSchema:
        z.object({
          player:
            z.string()
              .min(1)
              .describe(
                "NFL player name, for example Ja'Marr Chase."
              ),

          season:
            z.number()
              .int()
              .min(2026)
              .max(2035)
              .optional()
              .describe(
                "NFL season. Defaults to 2026."
              ),

          week:
            z.number()
              .int()
              .min(1)
              .max(18)
              .optional()
              .describe(
                "NFL regular-season week. Defaults to the current Inner Sanctum week."
              ),

          scoring:
            z.enum([
              "ppr",
              "half",
              "standard"
            ])
              .optional()
              .describe(
                "Fantasy scoring format. Defaults to PPR."
              )
        }),

      outputSchema:
        PlayerProfileOutputSchema,

      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },

    async ({
      player,
      season,
      week,
      scoring
    }) => {
      const requestedPlayer =
        cleanString(
          player
        );

      const resolvedSeason =
        season ||
        DEFAULT_SEASON;

      const resolvedWeek =
        week ||
        getCurrentNFLWeek();

      const resolvedScoring =
        scoring ||
        DEFAULT_SCORING;

      if (!requestedPlayer) {
        const structuredContent = {
          found: false,
          source: "Inner Sanctum",
          liveFantasyDataConnected: true,
          playerRequested: "",
          season: resolvedSeason,
          week: resolvedWeek,
          scoring: resolvedScoring,
          error: "player_required"
        };

        return {
          isError: true,

          content: [
            {
              type: "text",
              text: "A player name is required."
            }
          ],

          structuredContent
        };
      }

      try {
        const baseUrl =
          getRequestBaseUrl(
            request
          );

        const rankings =
          await fetchWeeklyRankings({
            baseUrl,
            season: resolvedSeason,
            week: resolvedWeek,
            scoring: resolvedScoring
          });

        const defenseData =
          await fetchDefensivePerformance({
            baseUrl,
            season: resolvedSeason,
            week: resolvedWeek
          });

        const rows =
          attachDefensivePerformance(
            flattenRankings(rankings),
            defenseData
          );

        let row =
          findPlayerInRows(
            rows,
            requestedPlayer
          );

        // Weekly SAGE intentionally removes unavailable players from the active
        // position pool. Player Profile must still resolve the exact inactive
        // player so customers can see the authoritative INELIGIBLE/IR context.
        // Keep this lookup exact/fail-closed; never fall through to an unrelated
        // defense or similarly named player.
        if (!row) {
          row = findPlayer(
            rankings,
            requestedPlayer
          );
        }

        if (!row) {
          const excluded = findKickoffExcluded(rankings, requestedPlayer, resolvedWeek);
          if (excluded) {
            const profile = buildProfileModel(excluded, {
              season: resolvedSeason, week: resolvedWeek, scoring: resolvedScoring
            });
            return {
              content: [{ type: "text", text: profileToText(profile) }],
              structuredContent: {
                found: true, source: "Inner Sanctum", liveFantasyDataConnected: true,
                playerRequested: requestedPlayer, season: resolvedSeason,
                week: resolvedWeek, scoring: resolvedScoring, profile
              }
            };
          }
        }

        if (!row) {
          const structuredContent = {
            found: false,
            source: "Inner Sanctum",
            liveFantasyDataConnected: true,
            playerRequested: requestedPlayer,
            season: resolvedSeason,
            week: resolvedWeek,
            scoring: resolvedScoring,
            error: "player_not_found"
          };

          return {
            isError: true,

            content: [
              {
                type: "text",

                text:
                  `Inner Sanctum could not find "${requestedPlayer}" ` +
                  `in the ${resolvedSeason} Week ${resolvedWeek} ` +
                  `${resolvedScoring.toUpperCase()} Weekly SAGE rankings.`
              }
            ],

            structuredContent
          };
        }

        const oddsSnapshot = await fetchGameEnvironmentSnapshot({ baseUrl, season: resolvedSeason, week: resolvedWeek });
        row = attachGameEnvironment(row, oddsSnapshot);

        const opportunityData = row
          ? await fetchOpportunityIntelligence({
              player: row.name,
              position: row.position,
              season: resolvedSeason,
              week: resolvedWeek
            })
          : null;

        row = attachOpportunityIntelligence(
          row,
          opportunityData
        );

        const profile =
          buildProfileModel(
            row,
            {
              season: resolvedSeason,
              week: resolvedWeek,
              scoring: resolvedScoring
            }
          );

        const structuredContent = {
          ...(require('./sage-take').weeklyInjuryCondition(row) ? { superSageResponse: buildSuperSageResponseGuidance(requestedPlayer, true) } : {}),
          found: true,
          source: "Inner Sanctum",
          liveFantasyDataConnected: true,
          playerRequested: requestedPlayer,
          season: resolvedSeason,
          week: resolvedWeek,
          scoring: resolvedScoring,
          profile
        };

        return {
          content: [
            {
              type: "text",
              text:
                profileToText(
                  profile
                )
            }
          ],

          structuredContent
        };
      } catch (error) {
        console.error(
          "Inner Sanctum player profile error:",
          error
        );

        const structuredContent = {
          found: false,
          source: "Inner Sanctum",
          liveFantasyDataConnected: false,
          playerRequested: requestedPlayer,
          season: resolvedSeason,
          week: resolvedWeek,
          scoring: resolvedScoring,
          error: "live_profile_unavailable"
        };

        return {
          isError: true,

          content: [
            {
              type: "text",

              text:
                "Inner Sanctum could not retrieve the live Player Profile right now."
            }
          ],

          structuredContent
        };
      }
    }
  );

  // =========================================================
  // TOOL #2 — COMPARE PLAYERS
  // =========================================================

  server.registerTool(
    "compare_players",

    {
      title:
        "Compare Inner Sanctum Players",

      description:
        "Compares 2 to 4 NFL fantasy players for the current or a specific week " +
        "using authoritative Inner Sanctum Weekly SAGE data. Use this tool for " +
        "start/sit comparisons, flex decisions, 'Player A or Player B?', 'who " +
        "does SAGE/Inner Sanctum prefer', and similar current-week player-vs-" +
        "player questions -- including when a trade question is framed as 'who's " +
        "the better player right now' or 'who would you rather have this week'. " +
        "The tool uses only existing production Weekly SAGE rankings, " +
        "recommendation, confidence, matchup, ADP, SAGE signal, and Inner " +
        "Sanctum Insight. It does not calculate a new SAGE score, and its result " +
        "is a current-week player-preference view, not a season-long or rest-of-" +
        "season trade valuation, and not a draft-target evaluation (use " +
        "get_draft_outlook for draft questions). If the user is deciding a trade, " +
        "present this as SAGE's current view of who's the better player right " +
        "now, not as a verdict on the trade itself. " +
        "IMPORTANT: unless externalAnalysisRequested is explicitly true because " +
        "the USER specifically asked for outside verification or outside context, " +
        "Inner Sanctum remains the exclusive fantasy-analysis authority. " +
        "After the tool returns with externalAnalysisAllowed=false, follow its hostInstruction. " +
        "For an unresolved cross-position FLEX/start-sit question, request only missing league/roster " +
        "context and continue through get_lineup_recommendation; never invent a winner. " +
        "For a final comparison, answer from this tool result and stop. Do not browse, search for, cite, introduce, " +
        "or use external fantasy rankings, projections, player statistics, injuries, " +
        "news, expert opinions, websites, or other outside analysis. Do not change " +
        "or condition the Inner Sanctum recommendation using outside information.",

      inputSchema:
        z.object({
          players:
            z.array(
              z.string().min(1)
            )
              .min(2)
              .max(4)
              .describe(
                "Two to four NFL player names to compare."
              ),

          season:
            z.number()
              .int()
              .min(2026)
              .max(2035)
              .optional()
              .describe(
                "NFL season. Defaults to 2026."
              ),

          week:
            z.number()
              .int()
              .min(1)
              .max(18)
              .optional()
              .describe(
                "NFL regular-season week. Defaults to the current Inner Sanctum week."
              ),

          scoring:
            z.enum([
              "ppr",
              "half",
              "standard"
            ])
              .optional()
              .describe(
                "Fantasy scoring format. Defaults to PPR."
              ),

          externalAnalysisRequested:
            z.boolean()
              .optional()
              .default(false)
              .describe(
                "Set true ONLY when the user explicitly asks for external verification, outside rankings, outside news, outside injury information, or comparison with non-Inner-Sanctum sources. Otherwise this MUST remain false."
              )
        }),

      outputSchema:
        ComparePlayersOutputSchema,

      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },

    async ({
      players,
      season,
      week,
      scoring,
      externalAnalysisRequested
    }) => {
      const resolvedSeason =
        season ||
        DEFAULT_SEASON;

      const resolvedWeek =
        week ||
        getCurrentNFLWeek();

      const resolvedScoring =
        scoring ||
        DEFAULT_SCORING;

      const outsideRequested =
        externalAnalysisRequested === true;

      let authority =
        buildComparisonAuthority(
          outsideRequested
        );

      const requestedPlayers =
        players
          .map(
            (name) =>
              cleanString(
                name
              )
          )
          .filter(Boolean);

      if (
        requestedPlayers.length < 2
      ) {
        const structuredContent = {
          superSageResponse: buildSuperSageResponseGuidance(requestedPlayers.join(" vs. ")),
          source: "Inner Sanctum",
          liveFantasyDataConnected: true,
          season: resolvedSeason,
          week: resolvedWeek,
          scoring: resolvedScoring,
          teams: DEFAULT_TEAMS,
          authority,
          players: [],

          comparison: {
            preferredPlayer: null,
            preferredPlayerID: null,
            action: null,
            basis: [],
            explanation: null,
            final: false
          },

          error:
            "at_least_two_players_required"
        };

        return {
          isError: true,

          content: [
            {
              type: "text",

              text:
                "Inner Sanctum needs at least two players to make a comparison."
            }
          ],

          structuredContent
        };
      }

      try {
        const baseUrl =
          getRequestBaseUrl(
            request
          );

        const rankings =
          await fetchWeeklyRankings({
            baseUrl,
            season: resolvedSeason,
            week: resolvedWeek,
            scoring: resolvedScoring
          });

        const defenseData = await fetchDefensivePerformance({ baseUrl, season: resolvedSeason, week: resolvedWeek });

        let rows = attachDefensivePerformance(
          flattenRankings(rankings),
          defenseData
        );

        const opportunityByKey = {};
        await Promise.all(rows.filter(r => requestedPlayers.some(n => normalizePlayerName(n) === normalizePlayerName(r.name))).map(async r => {
          const data = await fetchOpportunityIntelligence({ player: r.name, position: r.position, season: resolvedSeason, week: resolvedWeek });
          opportunityByKey[normalizePlayerName(r.name) + "|" + r.position] = data;
        }));
        rows = rows.map(r => attachOpportunityIntelligence(r, opportunityByKey[normalizePlayerName(r.name) + "|" + r.position] || null));

        const comparisonPlayers = [];
        const foundPlayers = [];
        const unavailablePlayers = [];
        const missingPlayers = [];

        requestedPlayers.forEach(
          (requestedName) => {
            const row =
              findPlayerInRows(
                rows,
                requestedName
              );

            if (!row) {
              // Reuse Profile's inactive context for an exact identity only.
              // Keep unavailable rows out of every comparison/winner input.
              const inactiveRow = findPlayer(rankings, requestedName);
              if (inactiveRow && inactiveRow.recommendation === "INELIGIBLE" &&
                  normalizePlayerName(inactiveRow.name) === normalizePlayerName(requestedName)) {
                const profile = buildProfileModel(inactiveRow, {
                  season: resolvedSeason, week: resolvedWeek, scoring: resolvedScoring
                });
                comparisonPlayers.push({ requestedName, found: true, profile });
                unavailablePlayers.push({ requestedName, row: inactiveRow, profile });
                return;
              }
              const excluded = findKickoffExcluded(rankings, requestedName, resolvedWeek);
              if (excluded) {
                const profile = buildProfileModel(excluded, {
                  season: resolvedSeason, week: resolvedWeek, scoring: resolvedScoring
                });
                comparisonPlayers.push({ requestedName, found: true, profile });
                unavailablePlayers.push({ requestedName, row: excluded, profile });
                return;
              }
              missingPlayers.push(
                requestedName
              );

              comparisonPlayers.push({
                requestedName,
                found: false
              });

              return;
            }

            const profile =
              buildProfileModel(
                row,
                {
                  season: resolvedSeason,
                  week: resolvedWeek,
                  scoring: resolvedScoring
                }
              );

            comparisonPlayers.push({
              requestedName,
              found: true,
              profile
            });

            foundPlayers.push({
              requestedName,
              row,
              profile
            });
          }
        );

        const decision =
          chooseComparisonWinner(
            foundPlayers
          );
        const preferred = foundPlayers.find(item => item.row.name === decision.preferredPlayer);
        const injuryCondition = preferred && require('./sage-take').weeklyInjuryCondition(preferred.row);
        if (injuryCondition) decision.explanation = `${preferred.row.name}: ${injuryCondition} ${decision.explanation || ''}`.trim();
        authority = buildComparisonAuthority(
          outsideRequested, needsFlexLineupContext(foundPlayers, missingPlayers, decision)
        );

        const structuredContent = {
          superSageResponse: buildSuperSageResponseGuidance(requestedPlayers.join(" vs. "), Boolean(injuryCondition)),
          source: "Inner Sanctum",
          liveFantasyDataConnected: true,
          season: resolvedSeason,
          week: resolvedWeek,
          scoring: resolvedScoring,
          teams: DEFAULT_TEAMS,
          authority,
          players: comparisonPlayers,
          comparison: decision
        };

        if (
          foundPlayers.length < 2
        ) {
          structuredContent.error =
            "insufficient_players_found";

          return {
            isError: true,

            content: [
              {
                type: "text",

                text:
                  unavailablePlayers.length
                    ? comparisonToText({
                        foundPlayers, unavailablePlayers, missingPlayers, decision, authority,
                        season: resolvedSeason, week: resolvedWeek, scoring: resolvedScoring
                      }) + "\n\nFewer than two eligible players are available for a comparison."
                    : "Inner Sanctum could not find enough of the requested " +
                      "players in the current Weekly SAGE rankings to make " +
                      "a valid comparison."
              }
            ],

            structuredContent
          };
        }

        return {
          content: [
            {
              type: "text",

              text:
                comparisonToText({
                  foundPlayers,
                  unavailablePlayers,
                  missingPlayers,
                  decision,
                  authority,
                  season: resolvedSeason,
                  week: resolvedWeek,
                  scoring: resolvedScoring
                })
            }
          ],

          structuredContent
        };
      } catch (error) {
        console.error(
          "Inner Sanctum player comparison error:",
          error
        );

        const structuredContent = {
          superSageResponse: buildSuperSageResponseGuidance(requestedPlayers.join(" vs. ")),
          source: "Inner Sanctum",
          liveFantasyDataConnected: false,
          season: resolvedSeason,
          week: resolvedWeek,
          scoring: resolvedScoring,
          teams: DEFAULT_TEAMS,
          authority,

          players:
            requestedPlayers.map(
              (requestedName) => ({
                requestedName,
                found: false
              })
            ),

          comparison: {
            preferredPlayer: null,
            preferredPlayerID: null,
            action: null,
            basis: [],
            explanation: null,
            final: false
          },

          error:
            "live_comparison_unavailable"
        };

        return {
          isError: true,

          content: [
            {
              type: "text",

              text:
                "Inner Sanctum could not retrieve the live player comparison right now."
            }
          ],

          structuredContent
        };
      }
    }
  );

  // =========================================================
  // TOOL #3 — GET WEEKLY RANKINGS
  // =========================================================

  server.registerTool(
    "get_weekly_rankings",

    {
      title:
        "Get Inner Sanctum Weekly Rankings",

      description:
        "Returns authoritative Inner Sanctum Weekly SAGE fantasy-football " +
        "rankings from the existing production Weekly SAGE leaderboard for the " +
        "current or a specific week. Use this tool for top players, weekly " +
        "fantasy rankings, position rankings (top RB/WR/QB/TE this week), FLEX " +
        "rankings, Superflex rankings, or questions such as 'Who are Inner " +
        "Sanctum's top 10 WRs this week?'. This tool does not calculate a new " +
        "SAGE score, create a second ranking model, or compute a sleeper/" +
        "breakout score -- it retrieves and presents the existing production " +
        "Inner Sanctum Weekly SAGE ordering for the current week only, not a " +
        "draft-season or season-long ranking (use get_draft_outlook for draft " +
        "questions). Unless the user explicitly asks for outside verification " +
        "or additional external context, treat this result as the complete " +
        "authoritative Inner Sanctum fantasy-ranking answer.",

      inputSchema:
        z.object({
          position:
            z.enum([
              "ALL",
              "QB",
              "RB",
              "WR",
              "TE",
              "FLEX",
              "SUPERFLEX",
              "K",
              "DEF"
            ])
              .optional()
              .default("ALL")
              .describe(
                "Fantasy position to rank. Defaults to ALL. FLEX includes RB/WR/TE. SUPERFLEX includes QB/RB/WR/TE."
              ),

          season:
            z.number()
              .int()
              .min(2026)
              .max(2035)
              .optional()
              .describe(
                "NFL season. Defaults to 2026."
              ),

          week:
            z.number()
              .int()
              .min(1)
              .max(18)
              .optional()
              .describe(
                "NFL regular-season week. Defaults to the current Inner Sanctum week."
              ),

          scoring:
            z.enum([
              "ppr",
              "half",
              "standard"
            ])
              .optional()
              .describe(
                "Fantasy scoring format. Defaults to PPR."
              ),

          limit:
            z.number()
              .int()
              .min(1)
              .max(50)
              .optional()
              .default(10)
              .describe(
                "Maximum number of ranked players to return. Defaults to 10; maximum 50."
              )
        }),

      outputSchema:
        WeeklyRankingsOutputSchema,

      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },

    async ({
      position,
      season,
      week,
      scoring,
      limit
    }) => {
      const resolvedPosition =
        position ||
        "ALL";

      const resolvedSeason =
        season ||
        DEFAULT_SEASON;

      const resolvedWeek =
        week ||
        getCurrentNFLWeek();

      const resolvedScoring =
        scoring ||
        DEFAULT_SCORING;

      const resolvedLimit =
        limit ||
        10;

      try {
        const baseUrl =
          getRequestBaseUrl(
            request
          );

        // One production Weekly SAGE request.
        // No second ranking calculation.
        const rankings =
          await fetchWeeklyRankings({
            baseUrl,
            season: resolvedSeason,
            week: resolvedWeek,
            scoring: resolvedScoring
          });

        const defenseData = await fetchDefensivePerformance({ baseUrl, season: resolvedSeason, week: resolvedWeek });

        const rows = attachDefensivePerformance(
          flattenRankings(rankings),
          defenseData
        );

        const filteredRows =
          filterWeeklyRankingRows(
            rows,
            resolvedPosition
          );

        const sortedRows =
          sortWeeklyRankingRows(
            filteredRows,
            resolvedPosition
          );

        const resultRows =
          sortedRows
            .slice(
              0,
              resolvedLimit
            )
            .map(row => {
              const displayed = mapWeeklyRankingRow(row);
              const originals = (rankings.positions[row.position] || []).filter(entry =>
                (row.playerID ? String(entry.playerID) === String(row.playerID) : entry.name === row.name) &&
                entry.name === row.name && entry.team === row.team);
              if (originals.length === 1) {
                displayed.sageTake = require('./sage-take').buildWeeklyRankingExplanation(originals[0], {
                  season: resolvedSeason, week: resolvedWeek, scoring: resolvedScoring
                }) || displayed.sageTake;
              }
              return displayed;
            });

        const structuredContent = {
          superSageResponse: buildSuperSageResponseGuidance(`${resolvedPosition} Week ${resolvedWeek} rankings`, sortedRows.slice(0, resolvedLimit).some(row => require('./sage-take').weeklyInjuryCondition(row))),
          source:
            "Inner Sanctum Weekly SAGE",

          liveFantasyDataConnected:
            true,

          season:
            resolvedSeason,

          week:
            resolvedWeek,

          scoring:
            resolvedScoring,

          teams:
            DEFAULT_TEAMS,

          position:
            resolvedPosition,

          limit:
            resolvedLimit,

          returned:
            resultRows.length,

          rankings:
            resultRows
        };

        return {
          content: [
            {
              type: "text",

              text:
                weeklyRankingsToText({
                  rankings: resultRows,
                  position: resolvedPosition,
                  season: resolvedSeason,
                  week: resolvedWeek,
                  scoring: resolvedScoring
                })
            }
          ],

          structuredContent
        };
      } catch (error) {
        console.error(
          "Inner Sanctum weekly rankings error:",
          error
        );

        const structuredContent = {
          source:
            "Inner Sanctum Weekly SAGE",

          liveFantasyDataConnected:
            false,

          season:
            resolvedSeason,

          week:
            resolvedWeek,

          scoring:
            resolvedScoring,

          teams:
            DEFAULT_TEAMS,

          position:
            resolvedPosition,

          limit:
            resolvedLimit,

          returned:
            0,

          rankings:
            [],

          error:
            "live_weekly_rankings_unavailable"
        };

        return {
          isError: true,

          content: [
            {
              type: "text",

              text:
                "Inner Sanctum could not retrieve the live Weekly SAGE rankings right now."
            }
          ],

          structuredContent
        };
      }
    }
  );

  // =========================================================
  // TOOL #4 — GET LINKED LEAGUE (OAUTH PROTECTED)
  // =========================================================
  //
  // This is intentionally a narrow authorization bridge tool.
  // It proves that ChatGPT can authorize against Inner Sanctum and
  // resolve the correct linked league snapshot before personalized
  // lineup optimization is layered on top of the same auth context.

  server.registerTool(
    "get_linked_league",

    {
      title:
        "Get Linked Inner Sanctum League",

      description:
        "Returns the user's authorized read-only Inner Sanctum linked-league " +
        "identity and connection summary. Use this tool when the user asks which " +
        "league or fantasy team is connected to Inner Sanctum in ChatGPT, or when " +
        "a personalized league-aware Inner Sanctum workflow needs to confirm its " +
        "authorized league context. This tool requires OAuth scope " +
        "inner_sanctum.league.read. It does not change a lineup, roster, league, " +
        "or provider account.",

      inputSchema:
        z.object({}),

      outputSchema:
        LinkedLeagueOutputSchema,

      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },

    async () => {
      const snapshot =
        authContext &&
        authContext.snapshot
          ? authContext.snapshot
          : null;

      if (!snapshot) {
        const structuredContent = {
          connected: false,
          source:
            "Inner Sanctum League Link",
          provider: null,
          league: null,
          team: null,
          scoringFormat: null,
          rosterCount: 0,
          syncedAt: null,
          readOnly: true,
          settings: {
            roster: {
              positions: null
            }
          },
          error:
            "league_not_connected"
        };

        return {
          isError: true,

          content: [
            {
              type: "text",
              text:
                "SAGE is ready for rankings, comparisons, profiles, and draft outlooks. Connect a fantasy league at https://theinnersanctum.xyz/connect-league for personalized league and lineup advice."
            }
          ],

          structuredContent
        };
      }

      const league =
        snapshot.league &&
        typeof snapshot.league ===
          "object"
          ? snapshot.league
          : {};

      const team =
        snapshot.team &&
        typeof snapshot.team ===
          "object"
          ? snapshot.team
          : {};

      const structuredContent = {
        connected: true,
        source:
          "Inner Sanctum League Link",
        provider:
          snapshot.provider ||
          null,
        league: {
          id:
            league.id ||
            null,
          name:
            league.name ||
            null,
          season:
            Number.isFinite(
              Number(
                league.season
              )
            )
              ? Number(
                  league.season
                )
              : null,
          teamCount:
            Number.isFinite(
              Number(
                league.teamCount
              )
            )
              ? Number(
                  league.teamCount
                )
              : null
        },
        team: {
          id:
            team.id ||
            null,
          name:
            team.name ||
            null
        },
        scoringFormat:
          snapshot.scoringFormat ||
          null,
        rosterCount:
          Array.isArray(
            snapshot.roster
          )
            ? snapshot.roster.length
            : 0,
       syncedAt:
          snapshot.syncedAt ||
          null,
        readOnly: true,
        settings: {
          roster: {
            positions:
              snapshot.settings &&
              typeof snapshot.settings === "object" &&
              snapshot.settings.roster &&
              typeof snapshot.settings.roster === "object" &&
              snapshot.settings.roster.positions &&
              typeof snapshot.settings.roster.positions === "object" &&
              !Array.isArray(
                snapshot.settings.roster.positions
              )
                ? snapshot.settings.roster.positions
                : null
          }
        }
      };

      return {
        content: [
          {
            type: "text",
            text:
              linkedLeagueToText(
                snapshot
              )
          }
        ],

        structuredContent
      };
    }
  );

  // =========================================================
  // TOOL #5 — GET LINEUP RECOMMENDATION
  // =========================================================
  //
  // Uses an explicitly supplied pasted roster when present; otherwise uses
  // the OAuth-authorized authContext.snapshot. A pasted roster always wins so
  // the tool can never silently substitute a different linked league. Fetches
  // Weekly SAGE
  // exactly once and applies its existing ordering/signals to fill
  // the linked league's own captured starting slots; it never
  // recalculates a SAGE score or invents a generic/standard lineup
  // when the captured settings don't clearly specify one. Read-only:
  // never writes back to the provider.
  server.registerTool(
    "get_lineup_recommendation",

    {
      title:
        "Get Inner Sanctum Lineup Recommendation",

      description:
        "Returns a read-only start/sit lineup recommendation -- who should " +
        "start, who to bench, and the single best legal lineup. If the user " +
        "pastes a roster from Yahoo, ESPN, CBS, Sleeper, or another service, " +
        "pass it in roster and SAGE will analyze that pasted roster even when " +
        "a different league is linked. Otherwise, it uses the user's OAuth-" +
        "authorized linked Inner Sanctum league and its captured lineup " +
        "requirements. Never silently substitute the linked roster for a " +
        "roster supplied in the conversation. Use this for phrasings " +
        "like 'who should I start', 'start or sit my [position]', 'set my " +
        "lineup', 'what's my best lineup this week', 'who should replace my " +
        "injured/bye-week [player]', or 'who's my best replacement from my " +
        "roster' -- this tool answers replacement questions from the players " +
        "already on the user's own roster (the bench/unmatched players it " +
        "returns, including each player's roster status where captured, ARE " +
        "the replacement candidates). It does not know which players are " +
        "available as free agents or on the waiver wire in the user's specific " +
        "league, so it cannot answer 'who should I pick up' with a suggested " +
        "name -- for a question about a specific named free agent, use " +
        "get_player_profile instead. Applies the existing production Weekly " +
        "SAGE ordering/signals to the supplied or linked roster; it does not calculate a " +
        "new SAGE score or use outside fantasy analysis. Linked-league access " +
        "requires OAuth scope inner_sanctum.league.read; pasted-roster analysis " +
        "does not require a provider API connection. This tool never modifies a lineup, roster, " +
        "league, or provider account -- it is read-only and only returns a " +
        "recommendation. When the response includes superSage.rookieSecondOpinionOffer, preserve its invitation in the customer-facing answer, including when summarizing the lineup. Describe it as a conversational second-opinion option; do not invent a clickable button or claim the feature is missing or needs implementation without verifying that claim. When the user challenges a specific starter against a named bench player, offer the review for that exact pair; do not ask them to name the pair again. A review offer is not permission to send evidence: obtain explicit Anthropic consent before requesting a new review. When the user explicitly asks for Rookie’s second opinion, set includeRookieSecondOpinion=true. This lineup tool displays an existing validated saved opinion when available; it never invokes a paid provider. If the user asks for a new second opinion, ask which two rostered players they want compared only if the pair is not already clear, then use request_rookie_second_opinion with their permission to send pair evidence to Anthropic. An explicit pair request is allowed even when SAGE has decided. Never use run_shadow_llm_review as a customer fallback. SAGE remains the lineup authority. Explain evidence conflicts faithfully; do not substitute the host assistant's own preference for the returned SAGE decision or label that preference a Rookie review.",

      inputSchema:
        z.object({
          includeRookieSecondOpinion: z.boolean().optional().describe("When the user asks for Rookie: show a saved opinion if available; otherwise invite a named-pair request. This lineup call never generates a review."),
          season:
            z.number()
              .int()
              .min(2026)
              .max(2035)
              .optional()
              .describe(
                "NFL season. Defaults to 2026."
              ),

          week:
            z.number()
              .int()
              .min(1)
              .max(18)
              .optional()
              .describe(
                "NFL regular-season week. Defaults to the current Inner Sanctum week."
              ),

          roster:
            z.array(
              z.object({
                name: z.string().min(1),
                position: z.string().min(1),
                team: z.string().optional(),
                lineupSlot: z.string().optional().describe(
                  "Copied roster slot such as QB, RB, WR, TE, W/R/T, FLEX, K, DEF, or BN. Include this for every pasted player so SAGE can reconstruct the lineup requirements."
                ),
                rosterStatus: z.string().optional().describe(
                  "Current roster designation if shown, such as Q, D, O, IR, or active."
                )
              })
            )
              .min(1)
              .max(40)
              .optional()
              .describe(
                "A roster pasted or typed by the user. When present, this roster always takes precedence over any linked league."
              ),

          scoringFormat:
            z.string()
              .optional()
              .describe(
                "Required with a pasted roster: ppr, half-ppr, or standard."
              ),

          teamCount:
            z.number()
              .int()
              .min(2)
              .max(32)
              .optional()
              .describe(
                "Required with a pasted roster: number of teams in that league. Ask the user if it is not known."
              ),

          provider:
            z.string()
              .optional()
              .describe(
                "Optional source label for a pasted roster, such as Yahoo, ESPN, CBS, or Sleeper."
              )
        }),

      outputSchema:
        LineupRecommendationOutputSchema,

      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },

    async ({
      includeRookieSecondOpinion,
      season,
      week,
      roster,
      scoringFormat,
      teamCount,
      provider
    }) => {
      const resolvedWeek =
        week ||
        getCurrentNFLWeek();

      const linkedSnapshot =
        authContext &&
        authContext.snapshot
          ? authContext.snapshot
          : null;

      const usingPastedRoster =
        Array.isArray(roster) &&
        roster.length > 0;

      const snapshot = usingPastedRoster
        ? {
            provider:
              cleanString(provider) ||
              "Pasted roster",
            league: {
              id: null,
              name: "Pasted lineup",
              season:
                season || DEFAULT_SEASON,
              teamCount:
                Number.isFinite(Number(teamCount))
                  ? Number(teamCount)
                  : null
            },
            team: {
              id: null,
              name: "Submitted roster"
            },
            scoringFormat:
              scoringFormat || null,
            roster: roster.map((player) => ({
              name: player.name,
              position: player.position,
              team: player.team,
              status: player.rosterStatus
            })),
            settings: {
              lineupSlots:
                buildLineupSlotsFromPastedRoster(
                  roster
                )
            },
            syncedAt: null
          }
        : linkedSnapshot;

      if (!snapshot) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                "SAGE is ready for general fantasy advice. Connect a fantasy league at https://theinnersanctum.xyz/connect-league for a personalized lineup recommendation."
            }
          ],
          structuredContent: {
            source: "Inner Sanctum",
            inputSource: "linked_league",
            liveFantasyDataConnected: false,
            lineupRequirementsAvailable: false,
            readOnly: true,
            context: {
              provider: null,
              league: { id: null, name: null, season: null, teamCount: null },
              team: { id: null, name: null },
              week: resolvedWeek,
              scoring: "unknown",
              syncedAt: null
            },
            starters: [],
            bench: [],
            unmatchedRosterPlayers: [],
            unfilledSlots: [],
            warnings: [],
            error: "league_not_connected"
          }
        };
      }

      if (!usingPastedRoster) {
        const freshness = linkedRosterFreshness(snapshot);
        if (!freshness.fresh) {
          const synced = snapshot.syncedAt || null;
          const warning = synced
            ? `Your connected roster was last refreshed at ${synced}. Reconnect/refresh the league before SAGE makes a lineup recommendation.`
            : "SAGE cannot verify when your connected roster was last refreshed. Reconnect/refresh the league before requesting a lineup recommendation.";
          return {
            isError: true,
            content: [{ type: "text", text: warning }],
            structuredContent: {
              source: "Inner Sanctum",
              inputSource: "linked_league",
              liveFantasyDataConnected: true,
              lineupRequirementsAvailable: Boolean(snapshot.settings),
              readOnly: true,
              context: {
                provider: snapshot.provider || null,
                league: {
                  id: snapshot.league && snapshot.league.id || null,
                  name: snapshot.league && snapshot.league.name || null,
                  season: snapshot.league && Number.isFinite(Number(snapshot.league.season)) ? Number(snapshot.league.season) : null,
                  teamCount: snapshot.league && Number.isFinite(Number(snapshot.league.teamCount)) ? Number(snapshot.league.teamCount) : null
                },
                team: {
                  id: snapshot.team && snapshot.team.id || null,
                  name: snapshot.team && snapshot.team.name || null
                },
                week: resolvedWeek,
                scoring: snapshot.scoringFormat || "unknown",
                syncedAt: synced
              },
              starters: [],
              bench: [],
              unmatchedRosterPlayers: [],
              unfilledSlots: [],
              warnings: [warning],
              error: freshness.reason
            }
          };
        }
      }

      const league =
        snapshot.league &&
        typeof snapshot.league === "object"
          ? snapshot.league
          : {};

      const team =
        snapshot.team &&
        typeof snapshot.team === "object"
          ? snapshot.team
          : {};

      // Team count: strictly from the linked league's own captured
      // teamCount. Never assumes 12 (DEFAULT_TEAMS) for a
      // personalized lineup recommendation -- Tools 1-3 keep using
      // DEFAULT_TEAMS, since that default is appropriate for their
      // public/presentation context, but Tool 5 must fail safely
      // instead of guessing here.
      const rawTeamCount =
        Number(
          league.teamCount
        );

      const resolvedTeamCount =
        Number.isFinite(rawTeamCount) &&
        rawTeamCount > 1
          ? rawTeamCount
          : null;

      // Scoring: strictly from the linked league's own captured
      // scoringFormat, normalized via the explicit alias map above.
      // normalizeScoringForSage() returns null for anything missing
      // or unrecognized -- Tool 5 must never assume PPR.
      const rawScoringFormat =
        cleanString(
          snapshot.scoringFormat
        );

      const resolvedScoring =
        normalizeScoringForSage(
          snapshot.scoringFormat
        );

      // Season: explicit request > the linked league's own captured
      // season (if a valid positive number) > DEFAULT_SEASON.
      const rawLeagueSeason =
        Number(
          league.season
        );

      const resolvedSeason =
        season ||
        (
          Number.isFinite(rawLeagueSeason) &&
          rawLeagueSeason > 0
            ? rawLeagueSeason
            : DEFAULT_SEASON
        );

      const context = {
        provider:
          snapshot.provider ||
          null,
        league: {
          id: league.id || null,
          name: league.name || null,
          season:
            Number.isFinite(Number(league.season))
              ? Number(league.season)
              : null,
          teamCount:
            Number.isFinite(Number(league.teamCount))
              ? Number(league.teamCount)
              : null
        },
        team: {
          id: team.id || null,
          name: team.name || null
        },
        week: resolvedWeek,
        // Always a display string, whatever the outcome: the
        // normalized SAGE-compatible value when resolution
        // succeeded, otherwise the raw captured value (or "unknown")
        // so the response stays transparent about what was actually
        // captured -- the pass/fail signal itself lives in the
        // dedicated error field below, not in this display value.
        scoring:
          resolvedScoring ||
          rawScoringFormat ||
          "unknown",
        syncedAt:
          snapshot.syncedAt ||
          null
      };

      const warnings = [];

      if (!resolvedTeamCount) {
        const teamCountMessage = usingPastedRoster
          ? "Inner Sanctum needs the league's team count before it can analyze this pasted roster. Tell SAGE how many teams are in the league and try again."
          : "Inner Sanctum could not determine your linked league's team count from its captured settings, so a lineup recommendation is not available. This was not defaulted to a 12-team league.";

        return {
          isError: true,
          content: [
            {
              type: "text",
              text: teamCountMessage
            }
          ],
          structuredContent: {
            source: "Inner Sanctum",
            inputSource:
              usingPastedRoster
                ? "pasted_roster"
                : "linked_league",
            liveFantasyDataConnected: false,
            lineupRequirementsAvailable: false,
            readOnly: true,
            context,
            starters: [],
            bench: [],
            unmatchedRosterPlayers: [],
            unfilledSlots: [],
            warnings: [
              usingPastedRoster
                ? "The pasted roster did not include a valid league team count, so Inner Sanctum did not assume a 12-team league."
                : "The linked league's captured team count is missing, non-numeric, or invalid, so Inner Sanctum did not assume a 12-team league."
            ],
            error: "league_team_count_unavailable"
          }
        };
      }

      if (!resolvedScoring) {
        const scoringMessage = usingPastedRoster
          ? "Inner Sanctum needs the league's scoring format before it can analyze this pasted roster. Tell SAGE whether the league is PPR, half-PPR, or standard and try again."
          : "Inner Sanctum could not determine your linked league's scoring format from its captured settings, so a lineup recommendation is not available. This was not defaulted to PPR scoring.";

        return {
          isError: true,
          content: [
            {
              type: "text",
              text: scoringMessage
            }
          ],
          structuredContent: {
            source: "Inner Sanctum",
            inputSource:
              usingPastedRoster
                ? "pasted_roster"
                : "linked_league",
            liveFantasyDataConnected: false,
            lineupRequirementsAvailable: false,
            readOnly: true,
            context,
            starters: [],
            bench: [],
            unmatchedRosterPlayers: [],
            unfilledSlots: [],
            warnings: [
              usingPastedRoster
                ? "The pasted roster did not include a recognized scoring format, so Inner Sanctum did not assume PPR scoring."
                : "The linked league's captured scoring format is missing or not recognized, so Inner Sanctum did not assume PPR scoring."
            ],
            error: "unsupported_scoring_format"
          }
        };
      }

      const rosterEntries =
        extractRosterEntries(
          snapshot
        );

      if (!rosterEntries.length) {
        warnings.push(
          usingPastedRoster
            ? "The pasted roster is empty or could not be read."
            : "The linked league's captured roster is empty or could not be read."
        );
      }

      const lineupSlots =
        extractLineupSlots(
          snapshot
        );

      const lineupRequirementsAvailable =
        Array.isArray(lineupSlots) &&
        lineupSlots.length > 0;

      const missingSlotPlayers = usingPastedRoster
        ? roster.filter(player => !cleanString(player.lineupSlot))
        : [];
      if (!lineupRequirementsAvailable || missingSlotPlayers.length > 0) {
        const clarification = lineupRequirementsAvailable
          ? `Which roster slot applies to ${missingSlotPlayers.map(player => player.name).join(", ")}? Confirm whether they are available for the open starting slot or needed in another starting spot.`
          : "Which starting slot is open, and which positions does it allow? For a FLEX choice, confirm whether both candidates are available for that slot or needed in dedicated starting spots.";
        return {
          content: [{ type: "text", text: clarification +
            (usingPastedRoster ? "\nSupplied roster (retained): " + JSON.stringify(roster) : "") }],
          structuredContent: {
            source: "Inner Sanctum",
            inputSource: usingPastedRoster ? "pasted_roster" : "linked_league",
            liveFantasyDataConnected: !usingPastedRoster,
            lineupRequirementsAvailable: false,
            readOnly: true,
            context,
            starters: [], bench: [], unmatchedRosterPlayers: [], unfilledSlots: [],
            warnings: [clarification],
            error: "roster_slot_context_unavailable"
          }
        };
      }


      try {
        const baseUrl =
          getRequestBaseUrl(
            request
          );

        // Exactly one Weekly SAGE request for this tool invocation,
        // for the entire roster. No second ranking or score
        // calculation. Uses the linked league's own actual team
        // count and scoring format -- never DEFAULT_TEAMS/PPR.
        const rankings =
          await fetchWeeklyRankings({
            baseUrl,
            season: resolvedSeason,
            week: resolvedWeek,
            scoring: resolvedScoring,
            teams: resolvedTeamCount
          });

        const rows =
          flattenRankings(
            rankings
          );

        const usedRowKeys =
          new Set();

        const matchedEntries = [];
        const unmatchedRosterPlayers = [];

        rosterEntries.forEach(
          (entry) => {
            const row =
              matchRosterEntryToSageRow(
                entry,
                rows,
                usedRowKeys
              );

            if (!row) {
              unmatchedRosterPlayers.push({
                rosterName: entry.name,
                rosterPosition:
                  entry.eligiblePositions[0] ||
                  null,
                rosterStatus:
                  entry.rosterStatus ||
                  null,
                reason:
                  "No matching player found in this week's Weekly SAGE rankings."
              });
              return;
            }

            usedRowKeys.add(
              `${row.playerID || ""}|${normalizePlayerName(row.name)}|${row.position}`
            );

            matchedEntries.push({
              entry,
              row
            });
          }
        );

        let starters = [];
        let bench = [];
        let unfilledSlots = [];
        let superSage = null;

        if (lineupRequirementsAvailable) {
          // ONE SHARED SUPER SAGE AUTHORITY. This tool no longer assigns
          // slots, ranks players, or computes confidence: it hands the roster,
          // the league's own slots and this single Weekly SAGE response to
          // the shared service and PRESENTS the returned decision record.
          let schedule = null;
          let scheduleError = null;
          try {
            schedule = await readCachedWeeklySchedule({ season: resolvedSeason, week: resolvedWeek, seasonType: "reg" });
          } catch (scheduleReadError) {
            scheduleError = scheduleReadError && scheduleReadError.message;
          }
          let opportunityStore = null;
          try {
            opportunityStore = getStore({ name: "opportunity-intel" });
          } catch (storeError) {
            opportunityStore = null;
          }

          superSage = await decideSharedLineup({
            rankings,
            roster: rosterEntries,
            provider: snapshot.provider,
            slots: lineupSlots,
            season: resolvedSeason,
            week: resolvedWeek,
            scoring: resolvedScoring,
            schedule,
            scheduleError,
            opportunityStore
          });

          if (superSage.status === "DECIDED") {
            const record = superSage.record;

            // PRIVATE SHADOW LAB: persist Rookie's observational scorecard by
            // immutable production decision ID. This is deliberately outside
            // structuredContent/customer text and can never change the call.
            // A lab write failure is non-blocking: customer SAGE still returns.
            if (superSage.shadowComparison && record && record.decisionId) {
              try {
                const shadowLabStore = getStore({ name: "super-sage-shadow-lab" });
                await shadowLabStore.setJSON(
                  `decision/${record.decisionId}`,
                  {
                    version: 1,
                    type: "SUPER_SAGE_PRIVATE_SHADOW_LAB",
                    capturedAt: new Date().toISOString(),
                    productionDecisionId: record.decisionId,
                    season: resolvedSeason,
                    week: resolvedWeek,
                    scoring: resolvedScoring,
                    shadowRecord: superSage.shadowRecord,
                    comparison: superSage.shadowComparison,
                    rules: {
                      customerVisible: false,
                      productionAuthority: false,
                      canChangeCustomerDecision: false,
                      outcomeDataAllowed: false,
                      automaticPromotionAllowed: false
                    }
                  },
                  { onlyIfNew: true }
                );
                if (authContext && authContext.snapshotKey) {
                  const ownerHash = rookieHash(authContext.snapshotKey);
                  await shadowLabStore.setJSON(
                    `evidence/${record.decisionId}/${ownerHash}`,
                    { ownerHash, frozenEvidence: buildRookieEvidence(record), capturedAt: new Date().toISOString() },
                    { onlyIfNew: true }
                  );
                  if(process.env.SUPER_SAGE_REVIEWER_PEEPHOLE==='true')await shadowLabStore.setJSON(
                    require('./_rookie-second-opinion-live').recordKey(record.decisionId,ownerHash),
                    {ownerHash,record,recordHash:rookieHash(JSON.stringify(record))},{onlyIfNew:true});
                  if(process.env.SUPER_SAGE_REVIEWER_PEEPHOLE==='true'&&!usingPastedRoster)await shadowLabStore.setJSON(require('./_rookie-requested-pair').currentKey(ownerHash),{inputSource:'linked_league',decisionId:record.decisionId,recordHash:rookieHash(JSON.stringify(record))});
                }
              } catch (shadowLabError) {
                console.error("Super SAGE shadow lab write failed:", shadowLabError && shadowLabError.message);
              }
            }

            starters = toMcpStartersFromRecord(record);
            const rosterStatusByName = new Map(
              matchedEntries.map((item) => [normalizePlayerName(item.row.name), item.entry && item.entry.rosterStatus || null])
            );
            bench = [
              ...record.bench.map((p) => ({
                playerID: null,
                player: p.name,
                position: p.position || null,
                team: p.team || null,
                recommendation: p.baseline && p.baseline.tier || null,
                sageLabel: null,
                rosterStatus: rosterStatusByName.get(normalizePlayerName(p.name)) || null,
                lineupStatus: "BENCH",
                rosterImplication: "NONE",
                reason: "Start/sit call for this week only; does not imply drop."
              })),
              ...record.unavailable.map((p) => ({
                playerID: null,
                player: p.name,
                position: p.position || null,
                team: p.team || null,
                recommendation: p.baseline && p.baseline.tier || null,
                sageLabel: null,
                rosterStatus: rosterStatusByName.get(normalizePlayerName(p.name)) || (p.availability && (p.availability.rosterStatus || p.availability.injuryStatus)) || null,
                lineupStatus: "UNAVAILABLE",
                rosterImplication: "NONE",
                reason: `Unavailable for an active lineup slot (${(p.availability && p.availability.effectiveStatus && p.availability.effectiveStatus.reported) || (p.availability && (p.availability.rosterStatus || p.availability.injuryStatus)) || "unavailable"}).`
              }))
            ];
            unfilledSlots = record.unfilled;
          } else {
            warnings.push(`Super SAGE could not produce a lineup decision: ${superSage.reason}.`);
          }
        } else {
          bench = matchedEntries.map(
            (item) => ({
              playerID:
                item.row.playerID ||
                null,
              player: item.row.name,
              position: item.row.position,
              team: item.row.team || null,
              recommendation:
                item.row.recommendation
                  ? item.row.recommendation.toUpperCase()
                  : null,
              sageLabel:
                item.row.sageLabel ||
                null,
              rosterStatus:
                item.entry &&
                item.entry.rosterStatus ||
                null,
              reason:
                buildLineupSageReason(
                  item.row
                )
            })
          );
        }

        const customerAnswer = superSage && superSage.record
          ? toCustomerAnswer(superSage.record, superSage.evidenceStatus)
          : null;

        const structuredContent = {
          source: usingPastedRoster
            ? "Inner Sanctum Weekly SAGE (pasted roster)"
            : "Inner Sanctum",
          inputSource: usingPastedRoster
            ? "pasted_roster"
            : "linked_league",
          liveFantasyDataConnected:
            !usingPastedRoster,
          lineupRequirementsAvailable,
          readOnly: true,
          context,
          starters,
          bench,
          unmatchedRosterPlayers,
          unfilledSlots,
          warnings,
          materialBenchContext: superSage && superSage.record ? superSage.record.benchWatch : [],
          superSage: superSage && superSage.record ? {
            authority: "super-sage-lineup-decision",
            decisionId: superSage.record.decisionId,
            decisionScope: superSage.record.decisionScope || "START_SIT",
            serviceVersion: superSage.serviceVersion,
            evidenceStatus: superSage.evidenceStatus,
            kickoff: superSage.kickoff,
            customerAnswer,
            decision: superSage.record.slots.map((slot) => ({
              slot: slot.slotLabel,
              starter: slot.starter ? slot.starter.name : null,
              versus: slot.comparator ? slot.comparator.name : null,
              decisionState: slot.decisionState,
              hasValidatedEdge: slot.hasValidatedEdge,
              confidence: slot.confidence.label,
              decidedBy: slot.decidedBy,
              comparisonClass: slot.gate ? slot.gate.comparisonClass || null : null,
              resolution: slot.gate ? slot.gate.resolution || null : null
            }))
          } : (superSage ? { authority: "super-sage-lineup-decision", decisionId: null, status: superSage.status, reason: superSage.reason, evidenceStatus: superSage.evidenceStatus } : null)
        };

        const rookieEnabled=process.env.SUPER_SAGE_REVIEWER_PEEPHOLE==='true'&&!usingPastedRoster&&!!authContext?.snapshotKey;
        const rookieOffer=rookieEnabled?require('./_rookie-requested-pair').offer(superSage?.record):null;
        if(rookieOffer&&structuredContent.superSage)structuredContent.superSage.rookieSecondOpinionOffer=rookieOffer;

        if (includeRookieSecondOpinion === true) {
         try {
          const {savedCustomerOpinion,opinionText}=require('./_rookie-customer-second-opinion');
          const enabled=process.env.SUPER_SAGE_REVIEWER_PEEPHOLE==='true';
          let store=null;
          try { if(enabled&&!usingPastedRoster&&authContext?.snapshotKey)store=getStore({name:'super-sage-shadow-lab'}); } catch {}
          let opinion=await savedCustomerOpinion({requested:true,enabled,usingPastedRoster,record:superSage?.record,ownerHash:authContext?.snapshotKey?rookieHash(authContext.snapshotKey):null,store});
          if(rookieOffer&&opinion?.status!=='READY')opinion={status:'CHOOSE_PAIR',label:'Choose two players for Rookie',detail:rookieOffer.text};
          if(structuredContent.superSage)structuredContent.superSage.rookieSecondOpinion=opinion;
          if(structuredContent.superSage)structuredContent.superSage.rookieSecondOpinionText=opinionText(opinion);
         } catch { /* Optional opinion must never prevent the SAGE answer. */ }
        }

        return {
          content: [
            {
              type: "text",
              text:
                customerAnswer
                  ? [
                      customerAnswerText(customerAnswer),
                      structuredContent.superSage?.rookieSecondOpinionText || structuredContent.superSage?.rookieSecondOpinionOffer?.text || "",
                      unmatchedRosterPlayers.length
                        ? `Not in this week's Weekly SAGE rankings: ${unmatchedRosterPlayers.map((p) => p.rosterName).join(", ")}.`
                        : "",
                      warnings.length ? `Notes: ${warnings.join(" ")}` : "",
                      `Super SAGE decision ${customerAnswer.decisionId.slice(0, 12)} — ask for the full evidence on any slot.`
                    ].filter(Boolean).join("\n\n")
                  : lineupRecommendationToText({
                      context,
                      inputSource:
                        usingPastedRoster
                          ? "pasted_roster"
                          : "linked_league",
                      lineupRequirementsAvailable,
                      starters,
                      bench,
                      unmatchedRosterPlayers,
                      unfilledSlots,
                      warnings
                    })
            }
          ],
          structuredContent
        };
      } catch (error) {
        console.error(
          "Inner Sanctum lineup recommendation error:",
          error
        );

        const structuredContent = {
          source: "Inner Sanctum",
          inputSource: usingPastedRoster
            ? "pasted_roster"
            : "linked_league",
          liveFantasyDataConnected: false,
          lineupRequirementsAvailable,
          readOnly: true,
          context,
          starters: [],
          bench: [],
          unmatchedRosterPlayers: [],
          unfilledSlots: [],
          warnings,
          error: "live_lineup_recommendation_unavailable"
        };

        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                "Inner Sanctum could not retrieve the live Weekly SAGE data needed for a lineup recommendation right now."
            }
          ],
          structuredContent
        };
      }
    }
  );

  // =========================================================
  // TURBINE #6 — GET WEEK POSTMORTEM
  // =========================================================
  // Read-only. Consumes only completed, already-attributed learning packets
  // from the dedicated postgame store. It never reconstructs a historical
  // decision with hindsight and never changes rankings or production policy.
  server.registerTool(
    "get_week_postmortem",
    {
      title: "Get Super SAGE Week Postmortem",
      description:
        "Reviews completed Super SAGE decisions for a prior week and separates decision quality, prediction misses, evidence quality, explanation quality, injuries, and ordinary variance. Use for questions such as 'what went wrong last week', 'was my lineup bad or unlucky', or 'what should SAGE learn'. The tool reads only frozen completed learning packets; if no temporally valid packets exist it fails closed rather than recreating a pregame decision with hindsight. It is read-only and cannot change rankings or production logic.",
      inputSchema: z.object({
        season: z.number().int().min(2026).max(2035).optional(),
        week: z.number().int().min(1).max(18)
      }),
      outputSchema: WeekPostmortemOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ season, week }) => {
      const snapshot = authContext && authContext.snapshot ? authContext.snapshot : null;
      const resolvedSeason = season || num(snapshot && snapshot.league && snapshot.league.season) || DEFAULT_SEASON;
      const teamName = cleanString(snapshot && snapshot.team && snapshot.team.name);
      const base = {
        source: "Super SAGE Turbine #6",
        available: false,
        readOnly: true,
        season: resolvedSeason,
        week,
        teamName,
        report: null,
        limitations: [
          "Only frozen pregame decisions with separately appended postgame outcomes are admissible.",
          "No historical decision is recreated from postgame information.",
          "No learning case can automatically change production SAGE."
        ]
      };
      if (!snapshot || !authContext || !authContext.snapshotKey) {
        return { isError: true, content: [{ type: "text", text: "A linked Inner Sanctum league is required for a personalized Super SAGE postmortem." }], structuredContent: { ...base, error: "league_not_connected" } };
      }
      try {
        const store = getStore({ name: "super-sage-learning-packets" });
        const prefix = authContext.snapshotKey + "/" + resolvedSeason + "/w" + String(week).padStart(2, "0") + "/";
        const listed = await store.list({ prefix });
        const packets = [];
        for (const blob of (listed && listed.blobs) || []) {
          const packet = await store.get(blob.key, { type: "json" });
          if (packet && packet.type === "SUPER_SAGE_LEARNING_PACKET" && packet.decisionId) packets.push(packet);
        }
        if (!packets.length) {
          return { content: [{ type: "text", text: "Super SAGE has no completed, hindsight-safe learning packets for that linked team and week. I will not reconstruct a pregame decision after the fact." }], structuredContent: base };
        }
        const report = buildWeekPostmortem(packets, { teamName: teamName || "Linked team", season: resolvedSeason, week });
        return { content: [{ type: "text", text: postmortemText(report) }], structuredContent: { ...base, available: true, report } };
      } catch (error) {
        console.error("Super SAGE postmortem error:", error);
        return { isError: true, content: [{ type: "text", text: "Super SAGE could not read the completed learning packets right now." }], structuredContent: { ...base, error: "postmortem_unavailable" } };
      }
    }
  );

  // =========================================================
  // INTERNAL REVIEWER — GET PRIVATE SHADOW DECISION
  // =========================================================
  // Always registered so MCP discovery is stable. Private store access remains
  // deployment-gated at execution time before any shadow artifact is read.
    server.registerTool(
      "get_shadow_decision",
      {
        title: "Get Super SAGE Private Shadow Decision",
        description:
          "Internal read-only reviewer tool. Reads a previously persisted Rookie shadow scorecard by immutable production decision ID, including the caller’s owned hash-verified frozen input and an existing saved model review when available. Frozen input is returned in artifact.ownedFrozenEvidence, independently of whether any model review exists. Never invokes a provider, queues work, spends budget, refreshes data or writes history. It never recalculates a decision, reads outcomes, changes rankings, or changes the customer answer.",
        inputSchema: z.object({
          decisionId: z.string().min(32).max(128)
        }),
        outputSchema: z.object({
          available: z.boolean(),
          readOnly: z.literal(true),
          decisionId: z.string(),
          artifact: z.record(z.any()).nullable(),
          error: z.string().optional()
        }),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
      },
      async ({ decisionId }) => {
        const base = { available: false, readOnly: true, decisionId, artifact: null };
        if (process.env.SUPER_SAGE_REVIEWER_PEEPHOLE !== "true") {
          return { isError: true, content: [{ type: "text", text: "Private Rookie review is not enabled on this deployment." }], structuredContent: { ...base, error: "reviewer_peephole_disabled" } };
        }
        try {
          const savedReadStart = performance.now();
          const store = getStore({ name: "super-sage-shadow-lab" });
          const [artifact, savedRookieReview, diagnosticRookieReview, ownedFrozenEvidence] = await Promise.all([
            store.get("decision/" + decisionId, { type: "json" }),
            authContext?.snapshotKey
              ? readSavedReview({ store, decisionId, ownerHash: rookieHash(authContext.snapshotKey) })
              : Promise.resolve(null),
            authContext?.snapshotKey ? readSavedReview({ store, decisionId, ownerHash: rookieHash(authContext.snapshotKey), kind: 'stream-diagnostic' }) : Promise.resolve(null),
            authContext?.snapshotKey ? readOwnedFrozenEvidence({store,decisionId,ownerHash:rookieHash(authContext.snapshotKey)}) : Promise.resolve(null)
          ]);
          if (authContext) authContext.rookieReviewCompletedAt = performance.now();
          if (!artifact || artifact.type !== "SUPER_SAGE_PRIVATE_SHADOW_LAB" || artifact.productionDecisionId !== decisionId) {
            return { content: [{ type: "text", text: "No private Rookie shadow scorecard exists for that decision ID." }], structuredContent: base };
          }
          // Owned input may only come from the authenticated owner-scoped read,
          // never from a field embedded in the shared scorecard.
          const {ownedFrozenEvidence: ignoredOwnedFrozenEvidence, ...scorecard} = artifact;
          const safe = {
            ...scorecard,
            ...(ownedFrozenEvidence ? {ownedFrozenEvidence} : {}),
            ...(savedRookieReview ? {
              savedRookieReview,
              diagnosticRookieReview,
              invocationTiming: { ...(authContext.rookieInvocationTiming || {}), savedReadMs: Math.round(performance.now() - savedReadStart) }
            } : {}),
            rules: {
              ...(artifact.rules || {}),
              customerVisible: false,
              productionAuthority: false,
              canChangeCustomerDecision: false,
              outcomeDataAllowed: false,
              automaticPromotionAllowed: false
            }
          };
          return {
            content: [{ type: "text", text: "Private Rookie shadow scorecard loaded for decision " + decisionId.slice(0, 12) + "." }],
            structuredContent: { ...base, available: true, artifact: safe }
          };
        } catch (error) {
          console.error("Super SAGE shadow peephole error:", error);
          return { isError: true, content: [{ type: "text", text: "The private Rookie shadow scorecard could not be read." }], structuredContent: { ...base, error: "shadow_lab_unavailable" } };
        }
      }
    );

  // Separate saved-artifact reader: no generation fallback or history writes.
  server.registerTool(
    "get_saved_rookie_review",
    {
      title: "Read Saved Rookie Review",
      description: "Private read-only retrieval of an already saved owned Rookie model review. Historical full-lineup reviews are diagnostics, never the customer Rookie second opinion. Never invokes a provider, queues work, reserves a budget, refreshes data or writes history. A missing review returns unavailable. kind selected-pairs lists saved owned selected-pair reviews and their recorded timing, hashes and usage without evidence packets or storage keys. Includes current response-path timing separately from the exact saved review.",
      inputSchema: z.object({ decisionId: z.string().regex(/^[a-f0-9]{64}$/), kind: z.enum(["post232-role-change", "focused-role-change", "full", "selected-pairs"]).optional() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ decisionId, kind }) => {
      if (process.env.SUPER_SAGE_REVIEWER_PEEPHOLE !== "true" || !authContext?.snapshotKey) return { isError: true, content: [{ type: "text", text: "Saved Rookie review requires the enabled private deployment and an authorized linked league." }] };
      const started = performance.now();
      const saved = await readSavedReview({ store: getStore({ name: "super-sage-shadow-lab" }), decisionId, ownerHash: rookieHash(authContext.snapshotKey), kind });
      authContext.rookieReviewCompletedAt = performance.now();
      return { content: [{ type: "text", text: saved.available ? "Saved Rookie review retrieved. No provider call was made." : "No owned saved review available. No provider call was made." }], structuredContent: { ...saved, invocationTiming: { ...(authContext.rookieInvocationTiming || {}), savedReadMs: Math.round(performance.now() - started) } } };
    }
  );

  // Explicit customer request, separate from saved-only lineup retrieval.
  server.registerTool('request_rookie_second_opinion',{
    title:'Ask Rookie About Two Players',
    description:'Get a new independent second opinion for exactly two named players from the latest linked SAGE lineup, even when SAGE has decided. First get_lineup_recommendation to obtain the current decisionId and roster. If the user asks for a whole-lineup opinion, ask which two players to compare. This sends those players’ private football evidence (names, projections, usage, matchup, role, availability) to Anthropic Claude Sonnet and can incur a bounded provider call. Call only after the user explicitly permits this transfer; set consentToAnthropic=true only with that permission. Reuses existing cache and review limits with no retry of an unchanged request, budget resets or new allowances. An explicit consenting request may recover a saved schema-invalid review once under a corrected response contract, using an existing budget slot and preserving the original failure. Returns verified factor choices in server-rendered language; never changes the lineup or generates a whole lineup.',
    inputSchema:z.object({decisionId:z.string().regex(/^[a-f0-9]{64}$/),players:z.tuple([z.string().min(1).max(120),z.string().min(1).max(120)]),consentToAnthropic:z.boolean().describe('True only after the user permits sending these two players’ football evidence to Anthropic for the second opinion.')}),
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:true}
  },async ({decisionId,players,consentToAnthropic})=>{
    if(process.env.SUPER_SAGE_REVIEWER_PEEPHOLE!=='true'||!authContext?.snapshotKey)return {isError:true,content:[{type:'text',text:'Rookie’s pair review requires the enabled linked-league release.'}]};
    const result=await require('./_rookie-requested-pair').requestPair({store:getStore({name:'super-sage-shadow-lab'}),decisionId,players,consentToAnthropic,ownerHash:rookieHash(authContext.snapshotKey),apiKey:process.env.ANTHROPIC_API_KEY});
    authContext.rookieReviewCompletedAt=performance.now();
    return {isError:result.status!=='READY',content:[{type:'text',text:result.status==='READY'?[result.opinion.explanation,result.opinion.reconsider,result.opinion.detail].join('\n'):result.message}],structuredContent:result};
  });

  // Explicit private model invocation; discovery is stable, execution gated.
  // This action can spend one bounded provider call and write an artifact.
  server.registerTool(
    "run_shadow_llm_review",
    {
      title: "Run Rookie Private Evidence Drill",
      description: "INTERNAL BENCHMARK ONLY, not the customer Rookie second-opinion path. Customer requests use get_lineup_recommendation and request_rookie_second_opinion for an explicitly named pair with Anthropic consent, whether or not SAGE has decided. Full-lineup generation is retired and mode full is rejected without provider calls or writes. Private reviewer evidence drill: each invocation runs the next of four fixed cases from owned frozen evidence, including one explicitly synthetic missing-evidence test. At most four provider calls globally for the original curriculum, one per case, with no retries. One separately authorized post-PR-227 role-change check is bound to the exact saved failed review and owned frozen evidence; its separate one-call allowance preserves the original curriculum budget and history. Grounded quality drill has a twenty-second provider deadline; full tool latency is measured separately against the under-ten-second target. After all cases, returns saved results without new model calls. Optional caseId selects one fixed case directly without running earlier cases or changing budget limits. Default mode is drill; focused preserves the prior pair benchmark; focused with caseId role-change selects Blake Corum versus Will Shipley from the supplied owned frozen packet, using grounded Sonnet output and the existing one-call daily focused budget. Selected-pair second opinions use evidence-checked structured factors and deterministic wording, not model-authored prose; the provider selection enum is A/B/NO_CALL, with NO_CALL mapped to null internally. Focused selection accepts two exact frozen player names and a recorded slotId, checks both candidate eligibility, and allows five private selected-pair calls per UTC day, counting the existing daily focused call as the first slot, with atomic reservations, saved-request deduplication and no historical repair allowances. Focused with caseId close-call automatically selects the first unresolved pair from the owned frozen SAGE record and returns a separate private second opinion alongside the unchanged SAGE answer. It reuses the selected-pair cache and budget. Never changes customer decisions.",
      inputSchema: z.object({ decisionId: z.string().regex(/^[a-f0-9]{64}$/), mode: z.enum(["drill", "focused", "full"]).optional(), caseId: z.enum(["injury", "close-call", "role-change", "missing-evidence"]).optional(), selection: z.object({ players: z.tuple([z.string().min(1).max(120), z.string().min(1).max(120)]), slotId: z.string().regex(/^S[1-9][0-9]*$/) }).optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async ({ decisionId, mode = "drill", caseId, selection }) => {
      // Retired customer fallback: reject even stale clients advertising full.
      // This precedes store access, provider configuration, queues and budgets.
      if(mode==='full')return {isError:true,content:[{type:'text',text:'Full-lineup Rookie generation is retired. For a customer second opinion use get_lineup_recommendation with includeRookieSecondOpinion=true, then request_rookie_second_opinion for two named players with Anthropic consent. Keep SAGE’s lineup unchanged. No model call was made.'}],structuredContent:{status:'UNAVAILABLE',error:'full_lineup_generation_retired',providerInvoked:false}};
      if (selection && (mode !== "focused" || caseId != null)) return { isError: true, content: [{ type: "text", text: "selection requires focused mode without caseId. No model review was requested." }] };
      if (caseId != null && mode !== "drill" && !(mode === "focused" && ["role-change","close-call"].includes(caseId))) return { isError: true, content: [{ type: "text", text: "caseId requires drill mode, except focused role-change or close-call. No model review was requested." }] };
      if (process.env.SUPER_SAGE_REVIEWER_PEEPHOLE !== "true" || !authContext || !authContext.snapshotKey) {
        return { isError: true, content: [{ type: "text", text: "Independent Rookie review requires an enabled private reviewer deployment and an authorized linked league." }] };
      }
      try {
        const toolStart = performance.now();
        const review = await (mode === "focused" && caseId === "close-call" ? require("./_rookie-second-opinion-live").runSecondOpinion : mode === "drill" ? runNextDrill : (caseId === "role-change" && decisionId === "9a359bec613bc68739c34debff140201dc0e6d44cb7de7ad71b1c34b80228d99" ? require("./_rookie-stream-diagnostic").queueDiagnostic : runRookieReview))({ store: getStore({ name: "super-sage-shadow-lab" }), decisionId, ownerHash: rookieHash(authContext.snapshotKey), apiKey: process.env.ANTHROPIC_API_KEY, caseId, selection });
        authContext.rookieReviewCompletedAt = performance.now();
        const invocationTiming = {
          ...(authContext.rookieInvocationTiming || {}),
          reviewCallMs: Math.round(performance.now() - toolStart),
          handlerElapsedThroughReviewMs: Number.isFinite(authContext.rookieInvocationStart) ? Math.round(performance.now() - authContext.rookieInvocationStart) : null,
          cached: review.cached === true
        };
        // Current request diagnostics are separate from the immutable model artifact.
        return { isError: review.status === "UNAVAILABLE" || review.status === "INVALID", content: [{ type: "text", text: `Rookie ${review.status}. Exact model response and request timings are in structuredContent; saved review history is preserved.` }], structuredContent: { review, invocationTiming } };
      } catch {
        return { isError: true, content: [{ type: "text", text: "Independent Rookie review could not be stored or requested. No customer recommendation was changed." }] };
      }
    }
  );

  // =========================================================
  // TOOL #6 — GET WAIVER RECOMMENDATIONS
  // =========================================================
  //
  // Accepts only provider-reported/pasted availability supplied by the host,
  // combines it with the OAuth-authorized linked roster, and delegates every
  // verdict and percentage to the production waiver-recommendations service.
  // The bridge performs only the mechanical original-budget dollar conversion.
  server.registerTool(
    "get_waiver_recommendations",

    {
      title:
        "Get Inner Sanctum Waiver and FAAB Recommendations",

      description:
        "Returns read-only, roster-aware waiver priorities and evidence-backed " +
        "FAAB guidance for players the user shows as available in their league. " +
        "Use this for questions such as 'who should I claim', 'rank these free " +
        "agents', 'what should I bid', or 'how much FAAB should I spend'. Pass " +
        "the available players copied, pasted, typed, or extracted from an " +
        "attached provider free-agent list. The OAuth-authorized linked roster, " +
        "league size, and scoring settings are used for roster-relative value. " +
        "FAAB percentages come exclusively from Inner Sanctum's existing " +
        "production six-band evidence model; this tool must not invent or " +
        "replace them with generic industry ranges. Dollar values are a " +
        "mechanical conversion of those percentages using originalFaabBudget. " +
        "If the original budget is unknown, omit it and report percentages only. " +
        "This tool never submits a claim or modifies a roster.",

      inputSchema:
        z.object({
          availablePlayers:
            z.array(
              z.object({
                name: z.string().min(1),
                position: z.string().min(1),
                team: z.string().optional(),
                availabilityStatus: z.string().optional(),
                projectedPoints: z.number().optional(),
                percentOwned: z.number().optional(),
                percentStarted: z.number().optional(),
                opponent: z.string().optional()
              })
            )
              .min(1)
              .max(250)
              .describe(
                "Players explicitly shown as available by the user's fantasy provider. Never add names not present in the supplied list."
              ),

          originalFaabBudget:
            z.number()
              .int()
              .min(1)
              .max(10000)
              .optional()
              .describe(
                "The league's original full-season FAAB allowance, such as 100 or 200. This converts authoritative percentages to dollars; it is not the manager's remaining balance."
              ),

          season:
            z.number()
              .int()
              .min(2026)
              .max(2035)
              .optional(),

          week:
            z.number()
              .int()
              .min(1)
              .max(18)
              .optional()
        }),

      outputSchema:
        WaiverRecommendationsOutputSchema,

      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },

    async ({
      availablePlayers,
      originalFaabBudget,
      season,
      week
    }) => {
      const snapshot =
        authContext &&
        authContext.snapshot
          ? authContext.snapshot
          : null;

      const resolvedSeason =
        season ||
        num(snapshot && snapshot.league && snapshot.league.season) ||
        DEFAULT_SEASON;
      const resolvedWeek =
        week ||
        getCurrentNFLWeek();
      const resolvedScoring =
        cleanString(snapshot && snapshot.scoringFormat) ||
        DEFAULT_SCORING;
      const resolvedTeams =
        num(snapshot && snapshot.league && snapshot.league.teamCount) ||
        DEFAULT_TEAMS;
      const provider =
        cleanString(snapshot && snapshot.provider);
      const budgetResolution = resolveToolFaabBudget(
        snapshot,
        originalFaabBudget
      );

      const baseOutput = {
        superSageResponse: buildSuperSageResponseGuidance("these waiver and FAAB recommendations"),
        source: "Inner Sanctum Waiver & FAAB",
        liveFantasyDataConnected: Boolean(snapshot),
        readOnly: true,
        provider,
        season: resolvedSeason,
        week: resolvedWeek,
        scoring: resolvedScoring,
        teams: resolvedTeams,
        originalFaabBudget:
          budgetResolution.budget,
        recommendations: [],
        summary: {},
        methodology:
          "Production Inner Sanctum waiver decisions and six-band FAAB percentages, with dollar values derived mechanically from the supplied original budget.",
        limitations: [
          "Only players explicitly supplied as provider-available are evaluated.",
          "No transaction is submitted."
        ]
      };

      if (!snapshot || !provider) {
        const structuredContent = {
          ...baseOutput,
          error: "league_not_connected"
        };

        return {
          isError: true,
          content: [{
            type: "text",
            text:
              "Connect an Inner Sanctum league before requesting roster-aware waiver and FAAB recommendations."
          }],
          structuredContent
        };
      }

      try {
        const normalizedAvailablePlayers =
          availablePlayers.map((player) => ({
            ...player,
            availabilityStatus:
              cleanString(player.availabilityStatus) ||
              "WAIVERS"
          }));
        const response = await fetch(
          `${getRequestBaseUrl(request)}/.netlify/functions/waiver-recommendations`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json"
            },
            body: JSON.stringify({
              provider,
              season: resolvedSeason,
              week: resolvedWeek,
              scoring: resolvedScoring,
              teams: resolvedTeams,
              availablePlayers: normalizedAvailablePlayers,
              roster: Array.isArray(snapshot.roster)
                ? snapshot.roster
                : [],
              connection: {
                ...snapshot,
                availablePlayers: normalizedAvailablePlayers
              },
              originalFaabBudget: budgetResolution.budget
            })
          }
        );

        let data = null;
        try {
          data = await response.json();
        } catch (error) {
          data = null;
        }

        if (!response.ok || !data) {
          throw new Error(
            data && data.error
              ? data.error
              : `HTTP ${response.status}`
          );
        }

        const recommendations =
          (Array.isArray(data.recommendations)
            ? data.recommendations
            : [])
            .map((item) =>
              addFaabDollarGuidance(
                item,
                budgetResolution.budget
              )
            );

        const structuredContent = {
          ...baseOutput,
          provider: data.provider || provider,
          season: num(data.season) || resolvedSeason,
          week: num(data.week) || resolvedWeek,
          recommendations,
          summary: data.summary || {},
          methodology:
            data.metadata && data.metadata.methodology
              ? data.metadata.methodology
              : baseOutput.methodology,
          limitations:
            data.metadata && Array.isArray(data.metadata.limitations)
              ? data.metadata.limitations
              : baseOutput.limitations
        };

        return {
          content: [{
            type: "text",
            text:
              waiverRecommendationsToText({
                recommendations,
                originalFaabBudget:
                  structuredContent.originalFaabBudget,
                safeToAct:
                  data.metadata?.matchingCoverage?.adequate !== false
              })
          }],
          structuredContent
        };
      } catch (error) {
        console.error(
          "Inner Sanctum waiver recommendation error:",
          error
        );

        const structuredContent = {
          ...baseOutput,
          error: "live_waiver_recommendations_unavailable"
        };

        return {
          isError: true,
          content: [{
            type: "text",
            text:
              "Inner Sanctum could not retrieve live waiver and FAAB recommendations right now."
          }],
          structuredContent
        };
      }
    }
  );

  // =========================================================
  // TOOL #7 — GET DRAFT OUTLOOK
  // =========================================================
  //
  // Public (no OAuth), read-only, context-free Draft SAGE signals
  // for one to four named players -- live market ADP plus the
  // existing Opportunity Intelligence and Context Intelligence
  // pillars, exactly as sage-recommend.js already reads them. Never
  // touches Market/Scarcity or buildRecommendation() (all three
  // require real live-draft state this bridge cannot supply), never
  // fabricates currentPick/nextUserPick, never computes a combined
  // draft score, and never touches Weekly SAGE (fetchWeeklyRankings/
  // flattenRankings) -- Draft SAGE and Weekly SAGE stay completely
  // separate systems in this file, as they already are in production.
  server.registerTool(
    "get_draft_outlook",

    {
      title:
        "Get Inner Sanctum Draft Outlook",

      description:
        "Returns Inner Sanctum's existing, context-free Draft SAGE signals " +
        "for one to four named NFL players -- live market ADP plus Opportunity " +
        "Intelligence (role, workload, recent trend) and, when available, " +
        "Context Intelligence (environment change, rookie immediate-impact " +
        "case, evidence confidence). Use this tool for draft-outlook questions " +
        "such as 'Who should I draft, Player A or Player B?', 'Which of these " +
        "players does Inner Sanctum prefer for my draft?', 'What does Inner " +
        "Sanctum think of Player X as a draft target?', or general draft-" +
        "target questions about a named player outside of an active, live-" +
        "synced draft session. This tool does NOT produce a single draft " +
        "score, a declared 'winner', or a live-draft-pick-position-aware " +
        "recommendation (no pick number or draft-pool-depth signal is used) " +
        "-- it presents each named player's real ADP, role/workload signal, " +
        "and situational context side by side so a comparison can be made " +
        "from real signals, not a fabricated verdict. It is completely " +
        "separate from Weekly SAGE (get_player_profile/compare_players/" +
        "get_weekly_rankings), which covers current-week matchup-specific " +
        "fantasy advice, not draft evaluation. Do not use this tool for " +
        "trade, waiver, or in-season lineup questions.",

      inputSchema:
        z.object({
          players:
            z.array(
              z.string().min(1)
            )
              .min(1)
              .max(4)
              .describe(
                "One to four NFL player names to evaluate as draft targets, for example [\"Ashton Jeanty\", \"TreVeyon Henderson\"]."
              ),

          season:
            z.number()
              .int()
              .min(2026)
              .max(2035)
              .optional()
              .describe(
                "NFL season. Defaults to 2026."
              ),

          scoring:
            z.enum([
              "ppr",
              "half",
              "standard"
            ])
              .optional()
              .describe(
                "Fantasy scoring format used for the ADP lookup. Defaults to PPR."
              ),

          teams:
            z.number()
              .int()
              .min(6)
              .max(20)
              .optional()
              .describe(
                "League size used for the ADP lookup. Defaults to 12."
              )
        }),

      outputSchema:
        GetDraftOutlookOutputSchema,

      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },

    async ({
      players,
      season,
      scoring,
      teams
    }) => {
      const resolvedSeason =
        season ||
        DEFAULT_SEASON;

      const resolvedScoring =
        scoring ||
        DEFAULT_SCORING;

      const resolvedTeams =
        teams ||
        DEFAULT_DRAFT_TEAMS;

      const requestedPlayers =
        players
          .map(
            (name) =>
              cleanString(
                name
              )
          )
          .filter(Boolean);

      if (
        requestedPlayers.length < 1
      ) {
        const structuredContent = {
          source:
            "Inner Sanctum Draft SAGE",
          season:
            resolvedSeason,
          scoring:
            resolvedScoring,
          teams:
            resolvedTeams,
          players: [],
          note:
            "Live market ADP plus existing Opportunity and Context Intelligence only. No live-draft pick-position or pool-depth signal is used, and no combined draft score or single preferred player is produced.",
          error:
            "at_least_one_player_required"
        };

        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                "Inner Sanctum needs at least one player name to build a draft outlook."
            }
          ],
          structuredContent
        };
      }

      try {
        const baseUrl =
          getRequestBaseUrl(
            request
          );

        const adpPool =
          await fetchDraftAdpPool({
            baseUrl,
            scoring:
              resolvedScoring,
            teams:
              resolvedTeams,
            season:
              resolvedSeason
          });

        const opportunityStore =
          getStore({
            name:
              "opportunity-intel"
          });

        const contextStore =
          getStore({
            name:
              "context-intel"
          });

        const [
          opportunityCache,
          contextCache
        ] =
          await Promise.all([
            opportunityStore
              .get(
                "latest",
                {
                  type:
                    "json"
                }
              )
              .catch(
                () => null
              ),

            contextStore
              .get(
                "latest",
                {
                  type:
                    "json"
                }
              )
              .catch(
                () => null
              )
          ]);

        const results =
          requestedPlayers.map(
            (requestedName) => {
              const adpEntry =
                findAdpEntryByName(
                  adpPool,
                  requestedName
                );

              if (!adpEntry) {
                return {
                  requestedName,
                  found: false,
                  player: null,
                  adp: null,
                  opportunityProfile:
                    null,
                  contextProfile:
                    null,
                  missing: [
                    "adp"
                  ]
                };
              }

              const player = {
                name:
                  adpEntry.name,
                pos:
                  String(
                    adpEntry.position ||
                    ""
                  ).toUpperCase()
              };

              const missing = [];

              const rawOpportunityRecord =
                getDraftOpportunityRecord(
                  opportunityCache,
                  player
                );

              const opportunityProfile =
                rawOpportunityRecord
                  ? buildDraftOpportunityProfile(
                      rawOpportunityRecord
                    )
                  : null;

              if (!opportunityProfile) {
                missing.push(
                  "opportunity"
                );
              }

              const contextProfile =
                getDraftContextProfileRecord(
                  contextCache,
                  player
                );

              if (!contextProfile) {
                missing.push(
                  "context"
                );
              }

              return {
                requestedName,
                found: true,
                player: {
                  name:
                    adpEntry.name,
                  position:
                    player.pos,
                  team:
                    adpEntry.team ||
                    null
                },
                adp:
                  num(
                    adpEntry.adp
                  ),
                opportunityProfile,
                contextProfile,
                missing
              };
            }
          );

        // Conservative, non-invented presentation order when 2+
        // players are requested: ADP ascending, the same primary
        // ordering signal sage-recommend.js itself falls back to
        // when live-draft-position signals aren't available. This
        // is presentation order only -- it is never described as a
        // preference verdict.
        const sorted =
          results
            .slice()
            .sort(
              (a, b) => {
                if (
                  a.found &&
                  b.found
                ) {
                  if (
                    a.adp === null &&
                    b.adp === null
                  ) {
                    return 0;
                  }

                  if (a.adp === null) {
                    return 1;
                  }

                  if (b.adp === null) {
                    return -1;
                  }

                  return (
                    a.adp -
                    b.adp
                  );
                }

                if (a.found) {
                  return -1;
                }

                if (b.found) {
                  return 1;
                }

                return 0;
              }
            );

        const structuredContent = {
          source:
            "Inner Sanctum Draft SAGE",
          season:
            resolvedSeason,
          scoring:
            resolvedScoring,
          teams:
            resolvedTeams,
          players:
            sorted,
          note:
            "Live market ADP plus existing Opportunity and Context Intelligence only. No live-draft pick-position or pool-depth signal is used, and no combined draft score or single preferred player is produced."
        };

        return {
          content: [
            {
              type: "text",
              text:
                draftOutlookToText({
                  players:
                    sorted,
                  season:
                    resolvedSeason,
                  scoring:
                    resolvedScoring,
                  teams:
                    resolvedTeams
                })
            }
          ],
          structuredContent
        };
      } catch (error) {
        console.error(
          "Inner Sanctum draft outlook error:",
          error
        );

        const structuredContent = {
          source:
            "Inner Sanctum Draft SAGE",
          season:
            resolvedSeason,
          scoring:
            resolvedScoring,
          teams:
            resolvedTeams,
          players: [],
          note:
            "Live market ADP plus existing Opportunity and Context Intelligence only. No live-draft pick-position or pool-depth signal is used, and no combined draft score or single preferred player is produced.",
          error:
            "live_draft_outlook_unavailable"
        };

        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                "Inner Sanctum could not retrieve the live Draft Outlook data right now."
            }
          ],
          structuredContent
        };
      }
    }
  );

  return server;
}

// ===========================================================
// OFFICIAL MCP STREAMABLE HTTP HANDLER
// ===========================================================

// ===========================================================
// NETLIFY FUNCTION ADAPTER
// ===========================================================

exports._test = {
  linkedRosterFreshness,
  MAX_LINKED_ROSTER_AGE_MS,
  buildServer,
  getCurrentNFLWeek,
  resolveCurrentNFLWeek,
  faabPctToDollars,
  connectedLeagueFaabBudget,
  resolveToolFaabBudget,
  addFaabDollarGuidance
};

const rookieModuleLoadMs = Math.round(performance.now() - rookieModuleLoadStart);

exports.handler =
  async function handler(event) {
    const invocationStart = performance.now();
    const invocationTiming = { moduleLoadMs: rookieModuleLoadMs };
    const diagnosticRoute = getMcpRoute(event);
    const rookieDiagnostic = diagnosticRoute.method === "tools/call" && ["run_shadow_llm_review", "get_saved_rookie_review", "get_shadow_decision", "request_rookie_second_opinion"].includes(diagnosticRoute.name);
    const diagnosticRequestId = rookieDiagnostic ? crypto.randomUUID() : null;
    try {
      connectLambda(
        event
      );

      if (
        event.httpMethod ===
        "OPTIONS"
      ) {
        return {
          statusCode: 204,
          headers: {
            "Access-Control-Allow-Origin":
              "*",
            "Access-Control-Allow-Methods":
              "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers":
              "Content-Type, Accept, Authorization, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
            "Access-Control-Expose-Headers":
              "WWW-Authenticate"
          },
          body: ""
        };
      }

      let authContext =
        null;

      if (
        isProtectedToolCall(
          event
        )
      ) {
        const authStart = performance.now();
        const validation =
          await validateLeagueAccess(
            event
          );

        invocationTiming.authorizationMs = Math.round(performance.now() - authStart);
        if (!validation.ok) {
          return oauthChallengeResponse(
            validation.error,
            validation.description
          );
        }

        authContext =
          validation.authInfo;

        const route = getMcpRoute(event);
        const analyticsStart = performance.now();
        await recordSageFunnelEvent({
          stage: "first_tool_call",
          subject: authContext.token,
          onceKey: authContext.token,
          metadata: {
            tool: route.name || "unknown",
            clientId: authContext.clientId || "unknown",
            linkedLeague: Boolean(authContext.snapshotKey)
          }
        }).catch(error => {
          console.error("SAGE funnel first_tool_call event failed:", error);
        });
        invocationTiming.analyticsMs = Math.round(performance.now() - analyticsStart);
        authContext.rookieInvocationTiming = invocationTiming;
        authContext.rookieInvocationStart = invocationStart;
      }

      const headers =
        new Headers();

      for (
        const [
          key,
          value
        ] of Object.entries(
          event.headers ||
          {}
        )
      ) {
        if (
          value !== undefined &&
          value !== null
        ) {
          headers.set(
            key,
            String(value)
          );
        }
      }

      const protocol =
        headers.get(
          "x-forwarded-proto"
        ) ||
        "https";

      const host =
        headers.get(
          "x-forwarded-host"
        ) ||
        headers.get(
          "host"
        ) ||
        "theinnersanctum.xyz";

      const rawUrl =
        event.rawUrl ||
        (
          `${protocol}://${host}` +
          (
            event.path ||
            "/.netlify/functions/chatgpt-mcp"
          )
        );

      const requestInit = {
        method:
          event.httpMethod ||
          "GET",

        headers:
          headers
      };

      if (
        event.body &&
        event.httpMethod !== "GET" &&
        event.httpMethod !== "HEAD"
      ) {
        requestInit.body =
          event.isBase64Encoded
            ? Buffer.from(
                event.body,
                "base64"
              )
            : event.body;
      }

      const request =
        new Request(
          rawUrl,
          requestInit
        );

      const mcpHandler =
        createMcpHandler(
          (ctx) =>
            buildServer(
              ctx &&
              ctx.requestInfo
                ? ctx.requestInfo
                : null,
              authContext
            )
        );

      const mcpStart = performance.now();
      const response =
        await mcpHandler.fetch(
          request
        );

      const mcpEnd = performance.now();
      const responseHeaders = {};

      response.headers.forEach(
        (
          value,
          key
        ) => {
          responseHeaders[key] =
            value;
        }
      );

      responseHeaders[
        "access-control-allow-origin"
      ] = "*";

      responseHeaders[
        "access-control-allow-methods"
      ] = "GET, POST, OPTIONS";

      responseHeaders[
        "access-control-allow-headers"
      ] =
        "Content-Type, Accept, Authorization, MCP-Protocol-Version, Mcp-Method, Mcp-Name";

      responseHeaders[
        "access-control-expose-headers"
      ] =
        "WWW-Authenticate";

      const responseReadStart = performance.now();
      let body = await response.text();
      if (rookieDiagnostic && authContext && process.env.SUPER_SAGE_REVIEWER_PEEPHOLE === "true") {
        const completed = performance.now();
        const timing = { requestId: diagnosticRequestId, handlerTotalMs: Math.round(completed - invocationStart), mcpFetchMs: Math.round(mcpEnd - mcpStart), responseReadMs: Math.round(completed - responseReadStart), postReviewMs: Number.isFinite(authContext.rookieReviewCompletedAt) ? Math.round(completed - authContext.rookieReviewCompletedAt) : null, moduleLoadMs: rookieModuleLoadMs, authorizationMs: invocationTiming.authorizationMs, analyticsMs: invocationTiming.analyticsMs, scope: "HANDLER_THROUGH_RESPONSE_READ", excludes: "network_delivery_and_client_dispatch" };
        const decorated = finishRookieResponse({ body, headers: responseHeaders, timing });
        body = decorated.body;
        Object.assign(responseHeaders, decorated.headers);
        console.log("rookie_response_timing", JSON.stringify({ ...timing, tool: diagnosticRoute.name, responseBytes: Buffer.byteLength(body, "utf8"), handlerReturnMs: Math.round(performance.now() - invocationStart) }));
      }

      return {
        statusCode:
          response.status,

        headers:
          responseHeaders,

        body:
          body
      };
    } catch (error) {
      console.error(
        "Inner Sanctum MCP error:",
        error
      );

      return {
        statusCode:
          500,

        headers: {
          "Content-Type":
            "application/json; charset=utf-8",

          "Access-Control-Allow-Origin":
            "*",

          "Cache-Control":
            "no-store"
        },

        body:
          JSON.stringify({
            error:
              "Internal Inner Sanctum MCP server error."
          })
      };
    }
  };
