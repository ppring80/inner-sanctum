'use strict';
// Read-only shadow comparison: neither candidate is published. No provider calls.
const fs = require('node:fs');
const finite = value => typeof value === 'number' && Number.isFinite(value);
const score = row => finite(row.rankingScore) ? row.rankingScore : finite(row.sage?.rankingScore) ? row.sage.rankingScore : finite(row.sageScore) ? row.sageScore : finite(row.sage?.score) ? row.sage.score : null;
function comparePositionAuthority(snapshot, position, {projectedOnly=false}={}) {
  if (!Array.isArray(snapshot?.positions?.[position])) throw new Error('A captured weekly position ranking payload is required.');
  const rows = snapshot.positions[position].filter(r => r.eligibleForWeeklyRanking !== false && (!projectedOnly || r.projectionRankStatus === 'projected'));
  const ranked = rows.filter(r => score(r) !== null).sort((a,b) =>
    score(b)-score(a) || (b.sageConfidence||0)-(a.sageConfidence||0) ||
    (b.role?.adjustedScore||0)-(a.role?.adjustedScore||0) ||
    String(a.name||'').localeCompare(String(b.name||'')));
  const candidates = ranked.map((row,index) => {
    const modelRank = index+1;
    const publishedRank = finite(row.rank) ? row.rank : null;
    const difference = publishedRank === null ? null : publishedRank-modelRank;
    const flags = [];
    const relevant = modelRank<=24 || (publishedRank!==null && publishedRank<=24);
    const qb1 = modelRank<=12 || (publishedRank!==null && publishedRank<=12);
    if (difference !== null && relevant && Math.abs(difference)>=(qb1?4:8)) flags.push('MATERIAL_RANK_DISAGREEMENT');
    if (publishedRank !== null && ((publishedRank<=12)!==(modelRank<=12))) flags.push('TOP_12_BOUNDARY');
    if (relevant && row.roleContext?.status==='REASSESS') flags.push('ROLE_REASSESSMENT');
    if (relevant && (row.availabilityVerified===false || /^(Q|QUESTIONABLE|D|DOUBTFUL)$/i.test(row.injuryStatus||''))) flags.push('AVAILABILITY_REVIEW');
    return {player:row.name,publishedRank,modelRank,difference,score:score(row),
      projectedPoints:finite(row.projectedPoints)?row.projectedPoints:null,
      gamesUsed:row.gamesUsed??null,role:row.role?.adjustedScore??null,production:row.production?.adjustedScore??null,
      matchup:row.matchup?.adjustedScore??null,flags};
  });
  return {position,season:snapshot.season,week:snapshot.targetWeek??snapshot.week,scoring:snapshot.scoring,
    capturedAt:snapshot.generatedAt,eligible:rows.length,modelScored:ranked.length,
    unscored:rows.filter(r=>score(r)===null).map(r=>r.name),
    candidates,advisories:candidates.filter(r=>r.flags.length)};
}
function compareQbAuthority(snapshot) { return comparePositionAuthority(snapshot,'QB'); }
function compareAllAuthorities(snapshot) {
  return Object.fromEntries(['QB','RB','WR','TE','K','DEF'].map(position => {
    const report = comparePositionAuthority(snapshot,position,{projectedOnly:true});
    const top12Overlap = report.candidates.filter(r=>r.modelRank<=12 && r.publishedRank<=12).length;
    return [position,{...report,top12Overlap}];
  }));
}
if (require.main===module) {
  if (!process.argv[2]) throw new Error('Usage: node scripts/audit-qb-ranking-authority.js <frozen-rankings.json>');
  const snapshot=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
  const report=process.argv.includes('--all') ? compareAllAuthorities(snapshot) : compareQbAuthority(snapshot);
  console.log(JSON.stringify(report,null,2));
}
module.exports={compareQbAuthority,compareAllAuthorities};
