const { readWeeklyProjections, attachProjectionPositions } = require("./_weekly-projections.js");
// netlify/functions/weekly-sage-rankings.js
//
// WEEKLY SAGE — UNIFIED WEEKLY RANKINGS ENDPOINT
//
// Customer-facing entry point for Weekly Rankings. It combines the
// position-specific leaderboards without recalculating their scores,
// order, or recommendations.

const { connectLambda, getStore } = require("@netlify/blobs");

const DEFAULT_SEASON_TYPE = "reg";

const {
  buildWeek2PlusSageTake
} = require(
  "./sage-take.js"
);

const {
  POLICY: RANKING_GUARDRAIL_POLICY
} = require(
  "./weekly-sage-ranking-guardrails.js"
);

const CACHE_CONTROL =
  "no-store";

const POSITIONS = ["QB", "RB", "WR", "TE", "K", "DEF"];
const PLAYER_AVAILABILITY_POSITIONS = new Set(["QB", "RB", "WR", "TE", "K"]);
const HARD_UNAVAILABLE = new Set([
  "OUT", "IR", "INACTIVE", "INJURED RESERVE", "RESERVE/INJURED",
  "SUSPENDED", "COMMISSIONER EXEMPT", "COMMISSIONER'S EXEMPT LIST",
  "COMMISSIONER EXEMPT NO PLAY", "PUP", "RESERVE/PUP", "NFI", "RESERVE/NFI", "UNSIGNED", "RELEASED", "WAIVED", "CUT", "PS", "PRACTICE SQUAD"
]);

const LEADERBOARD_FUNCTION_BY_POSITION = {
  QB: "weekly-sage-qb-leaderboard",
  RB: "weekly-sage-rb-leaderboard",
  WR: "weekly-sage-wr-leaderboard",
  TE: "weekly-sage-te-leaderboard",
  K: "weekly-sage-k-leaderboard",
  DEF: "weekly-sage-def-leaderboard"
};

function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": CACHE_CONTROL
    },
    body: JSON.stringify(body, null, 2)
  };
}

function getBaseUrl(event) {
  const headers = event.headers || {};
  const proto =
    headers["x-forwarded-proto"] ||
    headers["X-Forwarded-Proto"] ||
    "https";
  const host = headers.host || headers.Host;
  if (!host) {
    throw new Error("Could not determine host.");
  }
  return `${proto}://${host}`;
}

/*
  Connected-roster identity contract for team defenses
  ----------------------------------------------------
  ESPN's roster payload identifies a defense by its NFL team abbreviation
  (for example HOU), while the Week 1 ADP source names that same entry
  "Houston Texans". Weekly's My Roster pipeline intentionally matches by
  exact name, and Weeks 2-18 DEF leaderboards already use the team code as
  both `name` and `team`.

  Normalize ONLY the Week 1 DEF rows at the unified Weekly boundary so the
  customer-facing identity is stable across all 18 weeks:

      ESPN HOU D/ST -> connected roster name HOU -> Weekly DEF name HOU

  Keep the source's full team name as displayName for any future UI that
  wants it. This does not change ADP, rank, recommendation, score, or order,
  and it leaves the Draft Command ADP endpoint untouched.
*/
function normalizeWeek1DefenseIdentity(positions) {
  const normalized = {
    ...(positions || {})
  };

  normalized.DEF = Array.isArray(normalized.DEF)
    ? normalized.DEF.map(function (row) {
        if (!row || !row.team) {
          return row;
        }

        const team = String(row.team).trim().toUpperCase();
        if (!team) {
          return row;
        }

        return {
          ...row,
          displayName: row.displayName || row.name || null,
          name: team,
          team
        };
      })
    : [];

  return normalized;
}

function normalizeInactiveRows(data, position) {
  return Array.isArray(data && data.inactive)
    ? data.inactive.map(function (row) {
        return {
          ...row,
          position: row.position || position,
          eligibleForWeeklyRanking: false,
          recommendation: "INELIGIBLE",
          sageTake: row.reason || "Unavailable for this week's lineup."
        };
      })
    : [];
}

function normalizePlayerName(value) {
  return String(value || "").trim().toLowerCase()
    .replace(/\b(jr|sr|ii|iii|iv)\b/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function normalizeAvailabilityStatus(value) {
  return String(value || "").trim().replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ").toUpperCase();
}

function easternClockParts(now) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(now instanceof Date ? now : new Date(now));
  const values = {};
  parts.forEach(part => {
    if (part.type !== "literal") values[part.type] = part.value;
  });
  return {
    date: `${values.year}${values.month}${values.day}`,
    minuteOfDay: Number(values.hour) * 60 + Number(values.minute)
  };
}

function normalizeGameDate(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (digits.length >= 8) return digits.slice(0, 8);
  return null;
}

function gameMinuteOfDay(value) {
  const raw = String(value || "").trim().toLowerCase();
  const match = raw.match(/^(\d{1,2}):(\d{2})\s*([ap](?:m)?)?$/);
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  const meridiem = match[3] && match[3][0];
  if (meridiem) {
    hour %= 12;
    if (meridiem === "p") hour += 12;
  }
  return hour * 60 + minute;
}

function hasGameStarted(row, now) {
  const gameDate = normalizeGameDate(row && row.gameDate);
  if (!gameDate) return false;
  const easternNow = easternClockParts(now || new Date());
  if (gameDate < easternNow.date) return true;
  if (gameDate > easternNow.date) return false;
  const kickoffMinute = gameMinuteOfDay(row && row.gameTime);
  return kickoffMinute !== null && easternNow.minuteOfDay >= kickoffMinute;
}

function removeStartedGames(positions, now) {
  const removed = [];
  const startedTeams = new Set();
  POSITIONS.forEach(position => {
    const rows = Array.isArray(positions[position]) ? positions[position] : [];
    rows.forEach(row => {
      if (!hasGameStarted(row, now)) return;
      const team = String(row.team || (position === "DEF" ? row.name : ""))
        .trim().toUpperCase();
      const opponent = String(row.opponent || "").trim().toUpperCase();
      if (team) startedTeams.add(team);
      if (opponent) startedTeams.add(opponent);
    });
  });
  POSITIONS.forEach(position => {
    const rows = Array.isArray(positions[position]) ? positions[position] : [];
    positions[position] = rows
      .filter(row => {
        const team = String(row.team || (position === "DEF" ? row.name : ""))
          .trim().toUpperCase();
        if (!hasGameStarted(row, now) && (!team || !startedTeams.has(team))) return true;
        removed.push({
          playerID: row.playerID || null,
          name: row.name || null,
          position,
          gameID: row.gameID || null,
          gameDate: row.gameDate || null,
          gameTime: row.gameTime || null
        });
        return false;
      })
      .map((row, index) => ({ ...row, rank: index + 1 }));
  });
  return removed;
}

function applyGameEligibility(positions, now, evidenceUsage) {
  // Lineup/rankings consumers must stop presenting a player at kickoff.
  // Waiver analysis is different: it needs the completed target week's
  // authoritative pregame SAGE evidence to compare provider-available players
  // and the connected roster. Provider availability remains the hard claim
  // gate, and all injury/inactive exclusions above still apply.
  return (evidenceUsage === "waiver" || evidenceUsage === "archive")
    ? []
    : removeStartedGames(positions, now);
}

function weeklyRecommendation(position, rank) {
  const positionRank = Number(rank);
  if (!Number.isFinite(positionRank) || positionRank < 1) return null;
  if (position === "QB" || position === "K" || position === "DEF") {
    return positionRank <= 12 ? "START" : "SIT";
  }
  if (position === "TE") {
    if (positionRank <= 12) return "START";
    return positionRank <= 24 ? "FLEX" : "SIT";
  }
  if (position === "RB" || position === "WR") {
    if (positionRank <= 24) return "START";
    return positionRank <= 48 ? "FLEX" : "SIT";
  }
  return null;
}

function scoringLabel(scoring) {
  const key = String(scoring || "").toLowerCase();
  if (key === "half" || key === "half-ppr" || key === "halfppr") return "Half-PPR";
  if (key === "ppr") return "PPR";
  if (key === "standard" || key === "std") return "Standard";
  return key ? key.toUpperCase() : "Selected-scoring";
}

function orderPositionsByDisplayedProjections(positions) {
  const audit = {};
  POSITIONS.forEach(position => {
    const rows = Array.isArray(positions[position]) ? positions[position] : [];
    const hasProjection = row =>
      typeof row.projectedPoints === "number" &&
      Number.isFinite(row.projectedPoints) &&
      row.projection &&
      Number(row.projection.points) === row.projectedPoints;
    const eligible = rows.filter(row => row.eligibleForWeeklyRanking !== false);
    const projected = eligible.filter(hasProjection);
    const originalIndex = new Map(rows.map((row, index) => [row, index]));
    // Never represent a missing projection as zero or silently rank it
    // against a player with a measured projected score.
    positions[position] = [...rows].sort((a, b) => {
      const aUnavailable = a.eligibleForWeeklyRanking === false ? 1 : 0;
      const bUnavailable = b.eligibleForWeeklyRanking === false ? 1 : 0;
      if (aUnavailable !== bUnavailable) return aUnavailable - bUnavailable;
      if (aUnavailable) return originalIndex.get(a) - originalIndex.get(b);
      const aMissing = hasProjection(a) ? 0 : 1;
      const bMissing = hasProjection(b) ? 0 : 1;
      if (aMissing !== bMissing) return aMissing - bMissing;
      if (!aMissing) return b.projectedPoints - a.projectedPoints || originalIndex.get(a) - originalIndex.get(b);
      return originalIndex.get(a) - originalIndex.get(b);
    }).map(row => ({
      ...row,
      projectionOrderMode: projected.length === eligible.length && eligible.length ? "complete" : projected.length ? "partial" : "sage_fallback",
      projectionRankStatus: row.eligibleForWeeklyRanking === false
        ? "unavailable"
        : hasProjection(row) ? "projected" : "unprojected"
    }));
    audit[position] = {
      mode: projected.length === eligible.length && eligible.length ? "complete"
        : projected.length ? "partial" : "sage_fallback",
      eligible: eligible.length,
      projected: projected.length,
      missing: eligible.length - projected.length
    };
  });
  return audit;
}

function reconcileRankedRecommendations(positions, scoring) {
  POSITIONS.forEach(position => {
    const usesOwnSageTake = position === "K" || position === "DEF";
    positions[position] = (Array.isArray(positions[position]) ? positions[position] : [])
      .map((row, index) => {
        const rank = index + 1;
        const recommendation = row.projectionOrderMode === "partial" && row.projectionRankStatus === "unprojected" ? null : weeklyRecommendation(position, rank);
        const reconciled = { ...row, rank, recommendation, recommendationEvidence: row.projectionOrderMode === "partial" && row.projectionRankStatus === "unprojected" ? "insufficient_projection" : row.projectionOrderMode === "sage_fallback" ? "sage_fallback" : "ranked" };
        if (usesOwnSageTake) return reconciled;
        const baseline = (row.sage && row.sage.baseline) || row.baseline || null;
        const baselineText = baseline && baseline.applied
          ? ` Early-season ${scoringLabel(scoring)} baseline weight: ${Math.round(baseline.weight * 100)}%; current-season evidence weight: ${Math.round((1 - baseline.weight) * 100)}%.`
          : "";
        return {
          ...reconciled,
          sageTake: `${buildWeek2PlusSageTake(reconciled) || row.sageTake || ""}${baselineText}`.trim()
        };
      });
  });
}

async function loadCentralAvailability() {
  try {
    const store = getStore({ name: "player-data" });
    const cached = await store.get("playerData", { type: "json" });
    // Availability now comes solely from Tank01. A missing/stale provider
    // cache must not resurrect retired scraped transactions or static seeds.
    const providerAvailability=true;
    const transactionCache=null;
    const clubCustomerReadsEnabled=false;
    const clubReserveEvidence=null;
    const newswireCache = await getStore({name:'sage-newswire'}).get('latest',{type:'json'}).catch(()=>null);
    const editorialNewswire = require('./_newswire-editorial').editorialStories();
    const newswireStories = [...editorialNewswire,...(Array.isArray(newswireCache?.stories)?newswireCache.stories:[])];
    const players = cached && cached.players && typeof cached.players === "object"
      ? cached.players
      : {};
    const byName = new Map();
    Object.entries(players).forEach(([playerID, player]) => {
      const key = normalizePlayerName(player && player.longName);
      if (key) {
        if (!byName.has(key)) byName.set(key, []);
        byName.get(key).push({ ...player, playerID });
      }
    });
    const updatedAt = cached && cached.updatedAt ? cached.updatedAt : null;
    const ageHours = updatedAt && Number.isFinite(Date.parse(updatedAt))
      ? Math.max(0, (Date.now() - Date.parse(updatedAt)) / 3600000)
      : null;
    return {
      available: Object.keys(players).length > 0,
      updatedAt,
      ageHours,
      fresh: ageHours !== null && ageHours <= 8,
      playerCount: Object.keys(players).length,
      players,
      byName,
      providerAvailability,
      transactions: providerAvailability?[]:require('./_injury-transactions').mergeTransactions(transactionCache,[]).records,
      transactionsCheckedAt: transactionCache?.checkedAt || null,
      clubCustomerReadsEnabled,
      clubReserveEvidence,
      newswireStories
    };
  } catch (error) {
    return {
      available: false, updatedAt: null, ageHours: null, fresh: false,
      playerCount: 0, players: {}, byName: new Map(), providerAvailability:true, transactions:[], newswireStories:require('./_newswire-editorial').editorialStories(), error: error.message
    };
  }
}

function reconcileCurrentPlayerTeams(positions, availability) {
  if (!availability?.fresh) return;
  const teamCode = value => String(value || "").trim().toUpperCase();
  for (const position of PLAYER_AVAILABILITY_POSITIONS) {
    for (const row of positions[position] || []) {
      const player = row.playerID && availability.players[String(row.playerID)];
      const team = teamCode(player?.team);
      const pos = teamCode(player?.pos || player?.position);
      if (!/^[A-Z]{2,3}$/.test(team) || !row.team || team === teamCode(row.team) ||
          (pos === "PK" ? "K" : pos) !== position ||
          !normalizePlayerName(row.name) ||
          normalizePlayerName(player.longName) !== normalizePlayerName(row.name)) continue;
      const games = new Map();
      for (const peer of Object.values(positions).flat()) {
        if (peer === row || teamCode(peer.team) !== team ||
            (peer.currentTeam && teamCode(peer.currentTeam) !== team) ||
            !peer.gameID || !peer.opponent || !normalizeGameDate(peer.gameDate) ||
            gameMinuteOfDay(peer.gameTime) === null) continue;
        const key = JSON.stringify([peer.gameID, peer.opponent, peer.gameDate, peer.gameTime]);
        games.set(key, peer);
      }
      const game = games.size === 1 ? games.values().next().value : null;
      Object.assign(row, {
        team, currentTeam:team, opponent:game?.opponent ?? null, gameID:game?.gameID ?? null,
        gameDate:game?.gameDate ?? null, gameTime:game?.gameTime ?? null,
        matchup: null, projectedPoints:null, projection:null,
        sageTake:"Team changed. Previous matchup analysis no longer applies."
      });
    }
  }
}

function applyCentralAvailability(positions, inactive, availability, season, week, now = new Date()) {
  const applied = [];
  availability = availability || {players:{},byName:new Map(),available:false};

  PLAYER_AVAILABILITY_POSITIONS.forEach(position => {
    const activeRows = Array.isArray(positions[position]) ? positions[position] : [];
    const inactiveRows = Array.isArray(inactive[position]) ? inactive[position] : [];
    const kept = [];

    activeRows.forEach(row => {
      const compatible = candidate => {
        const reportedPosition = String(candidate?.pos || candidate?.position || "").toUpperCase();
        return candidate && (reportedPosition === "PK" ? "K" : reportedPosition) === position;
      };
      const identified = row.playerID && availability.players[String(row.playerID)];
      const named = availability.byName.get(normalizePlayerName(row.name));
      const candidates = (Array.isArray(named) ? named : named ? [named] : [])
        .filter(candidate => compatible(candidate) && (!row.team ||
          String(candidate.team || "").toUpperCase() === String(row.team).toUpperCase()));
      const player = identified && (!(identified.pos || identified.position) || compatible(identified))
        ? identified : candidates.length === 1 ? candidates[0] : null;
      const injury = player && player.injury && typeof player.injury === "object"
        ? player.injury
        : null;
      let transaction = require('./_injury-transactions').matchingTransaction(row,season,week,availability.transactions);
      const clubDecision=require('./_club-weekly-reserve').weeklyReserveDecision({player:row,season,week,report:availability.clubReserveEvidence?.teams?.[row.team],baseline:transaction,enabled:availability.clubCustomerReadsEnabled===true});
      if(clubDecision.action==='EXPLICIT_RESERVE_EXIT'){
        transaction={...row,status:'ACTIVE',season,reportedAt:clubDecision.reportedAt,source:clubDecision.source,sourceUrl:clubDecision.sourceUrl,reason:clubDecision.reason};
        // In-memory only: downstream backfield reads see the same explicit exit.
        // The preserved NFL cache and frozen review packets are never written.
        availability.transactions=(availability.transactions||[]).filter(record=>!(record.team===row.team&&require('./_injury-transactions').playerKey(record.name)===require('./_injury-transactions').playerKey(row.name)));
        availability.transactions.push(transaction);
      }
      const ordinaryReserve = transaction ? (transaction.status==='ACTIVE'?null:transaction) : availability.providerAvailability?null:require("./_reserve-transactions.js").reserveTransaction(row,season,week);
      const reserve = clubDecision.action==='KEEP_RESERVE_RESTRICTION'?clubDecision:clubDecision.action==='EXPLICIT_DEPARTURE'?{...clubDecision,status:'INACTIVE'}:ordinaryReserve;
      const reported = (String(player?.isFreeAgent).toLowerCase()==='true'?['UNSIGNED']:[(injury && injury.designation), player?.rosterStatus])
        .map(normalizeAvailabilityStatus).filter(Boolean).filter(status=>transaction?.status!=='ACTIVE'||!['IR','INJURED RESERVE','RESERVE/INJURED','PUP','RESERVE/PUP','NFI','RESERVE/NFI'].includes(status));
      const status = reserve ? reserve.status : reported.find(value => HARD_UNAVAILABLE.has(value)) ||
        (player?.active === false ? "INACTIVE" : reported[0]);
      const concern = require('./_reported-availability-concern').reportedAvailabilityConcern({...row,position},availability.newswireStories,season,week,now);
      const verified = compatible(player) && availability.fresh === true && !clubDecision.gap && !concern;
      const concernFields = concern ? {availabilityConcern:concern,injuryDescription:concern.statement} : {};
      const description = reserve ? reserve.reason : injury && injury.description ? String(injury.description) : null;

      // A fresh authoritative full-player list must contain the ranked ID.
      // Preserve unresolved evidence separately; never infer an IR designation.
      if (availability.fresh === true && availability.providerAvailability &&
          Number(season) === new Date().getUTCFullYear() &&
          Number(week) >= (require('./_current-nfl-week').resolveCurrentNFLWeek(new Date(), Number(season)) || Infinity) &&
          !identified && !HARD_UNAVAILABLE.has(status)) {
        const reason = "Ranked player ID absent from current authoritative availability evidence.";
        inactiveRows.push({...row,status:"UNVERIFIED",availabilityVerified:false,
          eligibleForWeeklyRanking:false,recommendation:"INELIGIBLE",
          source:"player-data",reason,sageTake:reason});
        applied.push({playerID:row.playerID||null,name:row.name,position,status:"UNVERIFIED"});
        return;
      }

      if (!status) {
        kept.push(player ? {...row,...concernFields,availabilityVerified:verified} : {...row,status:"UNVERIFIED",availabilityVerified:false,injuryStatus:"UNVERIFIED",availabilitySource:"player-data",injuryDescription:"Player absent from the current roster/injury cache; availability is not verified."});
        return;
      }

      if (!HARD_UNAVAILABLE.has(status)) {
        kept.push({
          ...row,
          injuryStatus: status,
          ...concernFields,
          availabilityVerified: verified,
          injuryDescription: [description, concern?.statement].filter(Boolean).join(' ') || null,
          availabilitySource: "player-data"
        });
        return;
      }

      const alreadyInactive = inactiveRows.some(item =>
        (row.playerID && item.playerID && String(item.playerID) === String(row.playerID)) ||
        normalizePlayerName(item.name) === normalizePlayerName(row.name)
      );
      if (!alreadyInactive) {
        const reason = clubDecision.action==='EXPLICIT_DEPARTURE'?description:description
          ? `Current injury report: ${status} — ${description}.`
          : `Current injury report: ${status}.`;
        inactiveRows.push({
          ...row,
          status,
          eligibleForWeeklyRanking: false,
          recommendation: "INELIGIBLE",
          source: reserve ? reserve.source : "player-data",
          sourceUrl: reserve?.sourceUrl || null,
          reason,
          sageTake: reason
        });
      }
      applied.push({ playerID: row.playerID || null, name: row.name, position, status });
    });

    positions[position] = kept;
    inactive[position] = inactiveRows;
  });

  return applied;
}

async function fetchPositionLeaderboard({ baseUrl, position, season, week, seasonType, scoring }) {
  const functionName = LEADERBOARD_FUNCTION_BY_POSITION[position];
  const url =
    `${baseUrl}/.netlify/functions/${functionName}` +
    `?${new URLSearchParams({
      season,
      week: String(week),
      seasonType,
      scoring,
      _fresh: String(Date.now())
    }).toString()}`;

  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json", "Cache-Control": "no-cache" },
      cache: "no-store"
    });
  } catch (error) {
    return {
      ok: false,
      error: `${position} leaderboard request failed: ${error && error.message}`
    };
  }

  let data = null;
  try {
    data = await response.json();
  } catch (error) {
    data = null;
  }

  if (!response.ok || !data) {
    const detail =
      (data && (data.detail || data.error)) || `HTTP ${response.status}`;
    return {
      ok: false,
      error: `${position} leaderboard unavailable: ${detail}`
    };
  }

  if (!Array.isArray(data.leaderboard) || !data.leaderboard.length) {
    const reasons = (Array.isArray(data.failures) ? data.failures : []).slice(0, 3)
      .map(item => typeof item === 'string' ? item : item && item.error).filter(Boolean);
    return { ok: false, data, error: `${position} leaderboard returned no active player evidence${reasons.length ? ': ' + reasons.join('; ') : ''}` };
  }
  return { ok: true, data };
}

exports.handler = async function (event) {
  if (event.httpMethod && event.httpMethod !== "GET") {
    return jsonResponse(405, { error: "Method not allowed." });
  }

  connectLambda(event);

  const query = event.queryStringParameters || {};
  const season = String(query.season || new Date().getFullYear());
  const targetWeek = Number(query.week);
  const seasonType = String(query.seasonType || DEFAULT_SEASON_TYPE);
  const scoring = String(query.scoring || "ppr").toLowerCase();
  const evidenceUsage = String(query.evidenceUsage || "rankings").toLowerCase();

  if (!Number.isInteger(targetWeek) || targetWeek < 1 || targetWeek > 18) {
    return jsonResponse(400, {
      error: "week must be an integer from 1 through 18."
    });
  }

  if (!["reg", "pre", "post", "all"].includes(seasonType)) {
    return jsonResponse(400, {
      error: "seasonType must be reg, pre, post, or all."
    });
  }

  const projectionCache = seasonType === "reg" ? await readWeeklyProjections(season,targetWeek,scoring) : null;

  let baseUrl;
  try {
    baseUrl = getBaseUrl(event);
  } catch (error) {
    return jsonResponse(500, { error: error.message });
  }

  if (targetWeek === 1) {
    const scoring = String(query.scoring || "ppr");
    const teams = String(query.teams || "12");
    const url =
      `${baseUrl}/.netlify/functions/weekly-sage-week1-rankings` +
      `?${new URLSearchParams({
        season,
        week: "1",
        seasonType,
        scoring,
        teams
      }).toString()}`;

    try {
      const response = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json", "Cache-Control": "no-cache" },
      cache: "no-store"
      });

      const data = await response.json();

      if (!response.ok) {
        return jsonResponse(502, {
          error: "Week 1 rankings could not be produced.",
          detail: data.detail || data.error || `HTTP ${response.status}`
        });
      }

      const week1Positions = normalizeWeek1DefenseIdentity(data.positions);
      const projectionCoverage = attachProjectionPositions(week1Positions,projectionCache);
      return jsonResponse(200, {
        evidenceType: "weekly-sage-rankings",
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        season,
        targetWeek,
        seasonType,
        scoring,
        teams: Number(teams),
        positions: week1Positions,
        failures: data.failures,
        metadata: {
          ...data.metadata,
          projections: projectionCoverage,
          route: "week1-adp-baseline",
          defenseIdentity: "canonical-nfl-team-code"
        }
      });
    } catch (error) {
      return jsonResponse(502, {
        error: "Week 1 rankings could not be produced.",
        detail: error && error.message
      });
    }
  }

  const results = await Promise.all(
    POSITIONS.map(position =>
      fetchPositionLeaderboard({
        baseUrl,
        position,
        season,
        week: targetWeek,
        seasonType,
        scoring
      })
    )
  );

  const positions = {};
  const inactive = {};
  const failures = {};
  let successCount = 0;

  POSITIONS.forEach((position, index) => {
    const result = results[index];
    if (result.ok) {
      const leaderboard = Array.isArray(result.data.leaderboard)
        ? result.data.leaderboard
        : [];

      const usesOwnSageTake = position === "K" || position === "DEF";
      positions[position] = leaderboard.map((row) => {
        const earlySeasonBaseline =
          (row.sage && row.sage.baseline) ||
          row.baseline ||
          null;

        return {
          ...row,
          sageTake:
            (position === "RB" || position === "WR") &&
            earlySeasonBaseline &&
            earlySeasonBaseline.applied
              ? `${buildWeek2PlusSageTake(row)} Early-season ${earlySeasonBaseline.scoring.toUpperCase()} baseline weight: ${Math.round(earlySeasonBaseline.weight * 100)}%; current-season evidence weight: ${Math.round((1 - earlySeasonBaseline.weight) * 100)}%.`
              : usesOwnSageTake
                ? row.sageTake
                : buildWeek2PlusSageTake(row)
        };
      });

      inactive[position] = normalizeInactiveRows(result.data, position);

      failures[position] = [];
      successCount++;
    } else {
      positions[position] = [];
      inactive[position] = result.data ? normalizeInactiveRows(result.data, position) : [];
      failures[position] = [result.error];
    }
  });

  const centralAvailability = await loadCentralAvailability();
  reconcileCurrentPlayerTeams(positions, centralAvailability);
  const projectionCoverage = attachProjectionPositions(positions,projectionCache);
  const availabilityExclusions = applyCentralAvailability(
    positions,
    inactive,
    centralAvailability,
    season,
    targetWeek
  );
  const startedGameExclusions = applyGameEligibility(positions, new Date(), evidenceUsage);
  const projectionOrderAudit = orderPositionsByDisplayedProjections(positions);
  const editorialRanking = require("./_weekly-ranking-editorial").applyWeeklyEditorialRanking(positions, {season, week:targetWeek, seasonType, scoring, evidenceUsage});
  const positionEditorialReviews = require("./_weekly-position-review").applyPositionReviews(positions, {season, week:targetWeek, seasonType, scoring, evidenceUsage});
  reconcileRankedRecommendations(positions, scoring);
  // Shared read-time context: one cached status change reaches every weekly
  // consumer, without rebuilding provider statistics or inventing workload.
  const depthCache = await getStore({name:"current-nfl-facts"}).get("latest",{type:"json"}).catch(()=>null);
  const teamRoles = await getStore({name:"team-backfield-roles"}).get("latest",{type:"json"}).catch(()=>null);
  const roleEvidence = [...(centralAvailability.providerAvailability?[]:require('./_reserve-transactions').TRANSACTIONS).filter(t=>Number(season)===t.season&&targetWeek>=t.fromWeek&&(!t.activationWeek||targetWeek<t.activationWeek)&&!require('./_injury-transactions').matchingTransaction(t,season,targetWeek,centralAvailability.transactions)),...(centralAvailability.transactions||[])];
  for(const row of positions.RB||[]) {
    const reportedRole = require("./_reported-role-evidence").reportedRoleEvidence(row,centralAvailability.newswireStories,season,targetWeek);
    if(reportedRole) row.reportedRole = reportedRole;
    const backfield = require("./_backfield-evidence").backfieldEvidence(row,depthCache,centralAvailability,season,targetWeek);
    if(backfield) row.backfieldContext = require("./_team-backfield-roles").reportedRoles(backfield,row,teamRoles);
    const context=require('./_injury-transactions').roleContext(row,centralAvailability.players,roleEvidence,season,targetWeek,centralAvailability.updatedAt);
    if(context){row.roleContext=context;row.sageTake=`${context.note} ${row.sageTake||''}`;}
  }

  // Carry dated direct reports without turning teammate absence into a starter claim.
  const roleReader=require('./_role-event-ingestion');
  const roleHistory=await roleReader.readRoleHistory(getStore,season);
  const roleStories=roleReader.mergeRoleStories(roleReader.roleHistoryStories(roleHistory,season,targetWeek),require('./_newswire-editorial').editorialRoleStories(season,targetWeek));
  require('./_reported-role-evidence').applyReportedRoleEvents(positions,[...roleStories,...centralAvailability.newswireStories],season,targetWeek);

  // Surface the same verified risk on every ranking consumer without modifying
  // numerical rank, projections, or the official injury designation.
  for(const row of Object.values(positions).flat()) {
    if(row.availabilityConcern) row.sageTake=[row.availabilityConcern.statement,row.sageTake].filter(Boolean).join(' ');
  }

  // Columbia state-change propagation: a verified unavailable QB changes the
  // offensive environment for same-team WR/TE/RB. This schedules/reports
  // reassessment only; it never invents a fantasy-point penalty or replacement
  // quality. The material fact is carried into the initial 1/3/10 explanation.
  const unavailableQbs=[];
  const seenQbs=new Set();
  const addUnavailableQb=(p,source)=>{
    const pos=String(p?.pos||p?.position||'').toUpperCase();
    if(pos!=='QB') return;
    const tx=require('./_injury-transactions').matchingTransaction({name:p.longName||p.name,team:p.team,position:'QB'},season,targetWeek,roleEvidence);
    const status=normalizeAvailabilityStatus(tx?.status||p?.injury?.designation||p?.rosterStatus||(p?.active===false?'INACTIVE':''));
    if(!HARD_UNAVAILABLE.has(status)&&p?.active!==false) return;
    const team=String(p.team||'').toUpperCase(), name=p.longName||p.name||'Quarterback', k=team+'|'+normalizePlayerName(name);
    if(!team||seenQbs.has(k)) return; seenQbs.add(k);
    unavailableQbs.push({name,team,status:status||'OUT',description:tx?.reason||p?.injury?.description||null,source:tx?.source||source});
  };
  for(const p of Object.values(centralAvailability.players||{})) addUnavailableQb(p,'fresh central availability');
  // Transactions are a second verified path. This prevents a material QB event
  // from disappearing merely because the roster cache omitted/lagged the QB.
  for(const tx of roleEvidence) if(String(tx?.position||'').toUpperCase()==='QB'&&tx.status!=='ACTIVE') addUnavailableQb({name:tx.name,longName:tx.name,team:tx.team,position:'QB',rosterStatus:tx.status,injury:{description:tx.reason}},tx.source||'verified transaction');
  // The verified Newswire is the authoritative bridge for late weekly OUT
  // reports that are not reserve transactions and may precede provider-cache
  // refresh. Only explicit QB OUT reports qualify; monitor/practice stories do
  // not. This is context propagation, never a numerical fantasy adjustment.
  for(const story of centralAvailability.newswireStories||[]) {
    if(String(story?.position||'').toUpperCase()!=='QB'||String(story?.status||'').toUpperCase()!=='OUT') continue;
    const team=String(story.team||'').toUpperCase(), name=story.player||'Quarterback', k=team+'|'+normalizePlayerName(name);
    if(!team||seenQbs.has(k)) continue; seenQbs.add(k);
    unavailableQbs.push({name,team,status:'OUT',description:story.summary||story.headline||null,source:story.sourceLabel||'verified SAGE Newswire'});
  }
  for(const qb of unavailableQbs) {
    for(const pos of ['WR','TE','RB']) for(const row of positions[pos]||[]) {
      if(String(row.team||'').toUpperCase()!==qb.team) continue;
      row.environmentContext={
        type:'QB_AVAILABILITY_CHANGE',status:'REASSESS',source:'fresh central availability',
        note:`Offensive environment change: ${qb.name} (${qb.status}) unavailable. ${row.name} will play with a changed quarterback environment. SAGE does not assign an unverified numerical penalty; confidence should reflect the uncertainty.`
      };
    }
  }

  if (successCount === 0) {
    return jsonResponse(502, {
      evidenceType: "weekly-sage-rankings",
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      season,
      targetWeek,
      seasonType,
      error: "No positional leaderboard could be produced for this week.",
      positions,
      failures
    });
  }

  // Separate presentation from the original evidence used by rankings and Rookie.
  const display = require('./sage-take');
  for (const row of Object.values(positions).flat()) {
    if (display.needsWeeklyDisplayCleanup(row)) {
      row.displaySageTake = display.buildWeeklyRankingExplanation(row, {season, week:targetWeek, scoring});
    }
  }

  return jsonResponse(200, {
    evidenceType: "weekly-sage-rankings",
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    season,
    targetWeek,
    seasonType,
    scoring,

    positions,

    inactive,

    failures,

    metadata: {
      projections: projectionCoverage,
      ...(editorialRanking ? { editorialRanking } : {}),
      ...(positionEditorialReviews.length ? { positionEditorialReviews } : {}),
      roleIngestion:{available:roleHistory?.version===roleReader.VERSION,checkedAt:roleHistory?.checkedAt||null,events:roleStories.length,coverage:roleHistory?.collection?.coverage||'NOT_YET_OBSERVED',collection:roleHistory?.collection||null,dedicatedCollection:roleHistory?.dedicatedCollection?{...roleHistory.dedicatedCollection,progress:undefined}:null,unresolvedReports:roleHistory?.unresolved?.length||0},
      complete: successCount === POSITIONS.length,
      positionsRequested: POSITIONS,
      positionsSucceeded: POSITIONS.filter((_, i) => results[i].ok),
      positionsFailed: POSITIONS.filter((_, i) => !results[i].ok),
      availability: {
        source: "cached Tank01 team rosters",
        available: centralAvailability.available,
        updatedAt: centralAvailability.updatedAt,
        ageHours: centralAvailability.ageHours === null
          ? null
          : Number(centralAvailability.ageHours.toFixed(2)),
        fresh: centralAvailability.fresh,
        freshnessThresholdHours: 8,
        playerCount: centralAvailability.playerCount,
        transactionsCheckedAt: centralAvailability.transactionsCheckedAt,
        exclusionsApplied: availabilityExclusions.length,
        positionsCovered: Array.from(PLAYER_AVAILABILITY_POSITIONS),
        note: centralAvailability.fresh
          ? "Current cached injury data enforced across offensive positions and kicker."
          : "Injury cache is stale or unavailable; verify late-breaking game statuses."
      },
      gameEligibility: {
        rule: (evidenceUsage === "waiver" || evidenceUsage === "archive")
          ? "Preserve target-week pregame SAGE rows as historical waiver evidence; provider availability and inactive-player guardrails remain authoritative."
          : "Players and team defenses leave actionable rankings at scheduled kickoff.",
        evidenceUsage,
        startedGameEvidencePreserved: (evidenceUsage === "waiver" || evidenceUsage === "archive"),
        timeZone: "America/New_York",
        exclusionsApplied: startedGameExclusions.length,
        excluded: startedGameExclusions
      },
      rankingGuardrails: {
        ...RANKING_GUARDRAIL_POLICY,
        purpose:
          "Weekly QA benchmark across every position. Competitor rankings do not enter SAGE scores or silently rewrite rankings.",
        enforcement:
          "Outliers require an explicit injury, role, usage, matchup, or freshness explanation before approval."
      },
      note:
        "Eligible players with valid sourced projections are ordered by displayed points; players without projections are separated after them in original SAGE order, flagged unprojected. When none have projections the original SAGE order is retained. Positions are not merged into one cross-position rank." + (editorialRanking || positionEditorialReviews.length ? " Week 15 editorial ordering is disclosed separately; provider points are unchanged." : "")
    }
  });
};

exports.normalizeInactiveRows = normalizeInactiveRows;
exports.normalizePlayerName = normalizePlayerName;
exports.normalizeAvailabilityStatus = normalizeAvailabilityStatus;
exports.applyCentralAvailability = applyCentralAvailability;
exports.normalizeGameDate = normalizeGameDate;
exports.gameMinuteOfDay = gameMinuteOfDay;
exports.hasGameStarted = hasGameStarted;
exports.removeStartedGames = removeStartedGames;
exports.applyGameEligibility = applyGameEligibility;
exports.weeklyRecommendation = weeklyRecommendation;
exports.scoringLabel = scoringLabel;
exports.orderPositionsByDisplayedProjections = orderPositionsByDisplayedProjections;
exports.reconcileRankedRecommendations = reconcileRankedRecommendations;
