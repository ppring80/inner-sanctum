'use strict';

// Explicit, time-bounded Week 15 review. Never changes provider points,
// model scores, availability, or the relative order of unreviewed rows.
const REVIEW = Object.freeze({
  id: '2026-W15-QB-2026-12-16',
  season: '2026', week: 15,
  effectiveAt: '2026-12-16T17:00:00.000Z',
  expiresAt: '2026-12-22T06:00:00.000Z',
  moves: [
    { player: '4431611', team: 'CHI', before: '4688380', beforeTeam: 'TEN',
      reason: 'Caleb Williams: 801 passing yards, seven passing touchdowns and one interception in his last three games.',
      source: 'https://www.chicagobears.com/team/players-roster/caleb-williams/logs/' },
    { player: '4429084', team: 'IND', before: '4685720', beforeTeam: 'CAR',
      reason: 'Anthony Richardson: 408 passing yards, three passing touchdowns, 114 rushing yards and a rushing touchdown in his last two starts; limited backup appearances are not representative of his starter workload.',
      source: 'https://www.colts.com/team/players-roster/anthony-richardson/logs/' },
    { player: '4426348', team: 'WSH', before: '3139477', beforeTeam: 'KC',
      reason: 'Jayden Daniels: one passing touchdown over his last four appearances, including injury-shortened work; 75 rushing yards last game preserve upside but recent passing production calls for caution.',
      source: 'https://www.commanders.com/team/players-roster/jayden-daniels/logs/' }
  ]
});
function applyWeeklyEditorialRanking(positions, {season, week, seasonType, scoring, now = new Date(), evidenceUsage = 'rankings'} = {}) {
  const timestamp = new Date(now).getTime();
  if (String(season) !== REVIEW.season || Number(week) !== REVIEW.week || seasonType !== 'reg' ||
      !['half','ppr','standard'].includes(scoring) || evidenceUsage !== 'rankings' ||
      !Number.isFinite(timestamp) || timestamp < Date.parse(REVIEW.effectiveAt) || timestamp >= Date.parse(REVIEW.expiresAt) ||
      !Array.isArray(positions.QB)) return null;
  const rows = positions.QB;
  const eligible = row => row && row.position === 'QB' && row.eligibleForWeeklyRanking !== false &&
    row.projectionRankStatus === 'projected' && row.projection?.fresh === true &&
    row.availabilityVerified !== false &&
    !/^(Q|QUESTIONABLE|D|DOUBTFUL|OUT|IR|INACTIVE|INJURED RESERVE|SUSPENDED|PUP|NFI)$/i.test(String(row.injuryStatus || ''));
  const anchorEligible = row => row && row.position === 'QB' && row.eligibleForWeeklyRanking !== false &&
    row.projectionRankStatus === 'projected' && row.projection?.fresh === true;
  const get = (id, team) => rows.find(row => String(row.playerID) === id && row.team === team);
  const moves = REVIEW.moves.map(move => ({...move, row:get(move.player, move.team), anchor:get(move.before, move.beforeTeam)}))
    .filter(move => eligible(move.row) && anchorEligible(move.anchor));
  if (!moves.length) return null;
  const original = new Map(rows.map((row,index) => [row,index+1]));
  const reviewed = rows.filter(row => !moves.some(move=>move.row===row));
  for (const move of moves) reviewed.splice(reviewed.indexOf(move.anchor),0,move.row);
  const changed = [];
  positions.QB = reviewed.map((row,index) => {
    const originalProjectionRank = original.get(row);
    if (originalProjectionRank === index+1) return row;
    const move = moves.find(move=>move.row===row);
    changed.push({player:row.name, originalProjectionRank, reviewedRank:index+1});
    return {...row, editorialRanking: {
      reviewId: REVIEW.id, originalProjectionRank, reviewedRank:index+1, expiresAt:REVIEW.expiresAt,
      reason:move?.reason || 'Rank shifted by the Week 15 quarterback editorial review; provider points are unchanged.',
      ...(move ? { source:move.source } : {})
    }};
  });
  return changed.length ? {reviewId:REVIEW.id, position:'QB', expiresAt:REVIEW.expiresAt, changed} : null;
}
module.exports = { applyWeeklyEditorialRanking, REVIEW };
