'use strict';

// Explicit pregame editorial review, independent of the approved QB review.
// Preserve provider projections, availability and all unreviewed relative order.
const ID='2026-W15-POSITIONS-2026-12-16';
const START='2026-12-16T17:35:00Z', END='2026-12-22T06:00:00Z';
const hard=/^(OUT|IR|INACTIVE|INJURED RESERVE|SUSPENDED|PUP|NFI|DOUBTFUL|D)$/i;
const uncertain=/^(QUESTIONABLE|Q)$/i;
const move=(id,team,anchor,anchorTeam,reason,source,options={})=>({id,team,anchor,anchorTeam,reason,source,...options});
const MOVES={
 RB:[
  move('4242335','IND','3916148','TEN','Jonathan Taylor logged 35 touches and 135 scrimmage yards in Week 14; his primary workload and favorable Tennessee matchup support a higher rank.','https://www.colts.com/team/players-roster/jonathan-taylor/logs/2026/'),
  move('4596448','TB','4702555','DEN','Tampa Bay excused Bucky Irving from Wednesday activities for personal reasons; ankle injury and unresolved game availability make him a conditional option outside the Top 12 until cleared.','https://www.buccaneers.com/news/todd-bowles-statement-on-bucky-irving',{after:true,conditional:true})
 ],
 TE:[
  move('5083076','CLE','4036133','MIN','Harold Fannin Jr. has 17 receptions over his previous three games and scored in Week 14; sustained usage supports a higher rank.','https://www.nfl.com/players/harold-fannin-jr/stats/logs/2026/'),
  move('4243331','TB','2573401','LAR','Cade Otton has 18 catches, 183 receiving yards and a touchdown across the previous three games.','https://www.buccaneers.com/team/players-roster/cade-otton/logs/')
 ],
 K:[
  move('2971573','HOU','4360234','CIN','Fairbairn made four field goals including a 55-yarder in Week 14; multiple current kicker boards favor him against Jacksonville.','https://www.si.com/fantasy/week-15-start-em-sit-em-team-defenses-kickers'),
  move('3917232','BUF','4360234','CIN','Bass has a strong SAGE scoring-opportunity score and is among the leading options across current specialist rankings.','https://fantasyfootballcalculator.com/rankings/ppr/kicker'),
  move('3124679','NYJ','4869461','GB','Sanders is highly ranked by specialist kicker boards with a favorable Arizona matchup.','https://www.4for4.com/fantasy-football-rankings/half-ppr-6pt-patd/k/2026/week15'),
  move('4571557','IND','2985659','DEN','Shrader has a favorable Tennessee matchup and ranks highly across independent kicker boards.','https://www.si.com/fantasy/week-15-start-em-sit-em-team-defenses-kickers'),
  move('3953687','DAL','2473037','SEA','Aubrey has established long-range upside and is supported by specialist rankings against the Rams.','https://www.si.com/fantasy/week-15-start-em-sit-em-team-defenses-kickers'),
  move('4686361','JAX','2473037','SEA','Cam Little made both field goals and all three extra points in his last game; his SAGE score and independent kicker boards support a higher rank.','https://www.nfl.com/players/cam-little/stats/logs/2026/'),
  move('15683','KC','3150744','TB','Tucker has a small current-season sample and lower SAGE evidence score; other kickers offer more established current scoring evidence.','https://fantasyfootballcalculator.com/rankings/ppr/kicker',{after:true})
 ],
 DEF:[
  move('SF','SF','NYG','NYG','San Francisco combines stronger SAGE pressure and scoring evidence with a favorable matchup in several external defense rankings.','https://endzonehq.com/rankings/?scoring=half'),
  move('CLE','CLE','NYG','NYG','Cleveland has a strong pressure and takeaway profile and faces the Giants; independent streaming projections support a higher rank.','https://www.fantasypros.com/2026/12/lets-stream-defenses-week-15-2026-fantasy-football/'),
  move('WSH','WSH','BUF','BUF','Washington has an Atlanta matchup favored by multiple streaming boards; Buffalo faces a stronger Chicago offense.','https://www.fantasypros.com/2026/12/lets-stream-defenses-week-15-2026-fantasy-football/')
 ]
};
function applyPositionReviews(positions,{season,week,seasonType,scoring,now=new Date(),evidenceUsage='rankings'}={}){
 const t=new Date(now).getTime();
 if(String(season)!=='2026'||Number(week)!==15||seasonType!=='reg'||!['half','ppr','standard'].includes(scoring)||evidenceUsage!=='rankings'||!Number.isFinite(t)||t<Date.parse(START)||t>=Date.parse(END))return [];
 const summaries=[];
 for(const [position,definitions] of Object.entries(MOVES)){
  const rows=positions[position];if(!Array.isArray(rows))continue;
  const usable=r=>r&&r.position===position&&r.eligibleForWeeklyRanking!==false&&r.projectionRankStatus==='projected'&&r.projection?.fresh===true&&!hard.test(r.injuryStatus||'');
  const get=(id,team)=>rows.find(r=>String(r.playerID)===id&&r.team===team);
  const moves=definitions.map(m=>({...m,row:get(m.id,m.team),target:get(m.anchor,m.anchorTeam)})).filter(m=>usable(m.row)&&usable(m.target)&&(m.after?rows.indexOf(m.row)<rows.indexOf(m.target):rows.indexOf(m.row)>rows.indexOf(m.target))&&
   (m.conditional?(m.row.availabilityVerified===false||uncertain.test(m.row.injuryStatus||'')):(m.row.availabilityVerified!==false&&!uncertain.test(m.row.injuryStatus||''))));
  if(!moves.length)continue;
  const original=new Map(rows.map((r,i)=>[r,i+1]));
  const revised=rows.filter(r=>!moves.some(m=>m.row===r));
  for(const m of moves){
   const i=revised.indexOf(m.target);
   if(i<0){revised.splice(Math.min(original.get(m.row)-1,revised.length),0,m.row);continue;}
   revised.splice(i+(m.after?1:0),0,m.row);
  }
  const changed=[];
  positions[position]=revised.map((r,i)=>{
   if(original.get(r)===i+1)return r;
   const m=moves.find(m=>m.row===r);
   changed.push({player:r.name,originalProjectionRank:original.get(r),reviewedRank:i+1});
   return {...r,editorialRanking:{reviewId:ID,originalProjectionRank:original.get(r),reviewedRank:i+1,expiresAt:END,reason:m?.reason||'Rank shifted by Week 15 positional editorial review; provider points are unchanged.',...(m?{source:m.source}:{})}};
  });
  if(changed.length)summaries.push({reviewId:ID,position,expiresAt:END,changed});
 }
 return summaries;
}
module.exports={applyPositionReviews,MOVES,ID,START,END};
