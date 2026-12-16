'use strict';
const assert = require('node:assert/strict');
const {applyWeeklyEditorialRanking:apply, REVIEW} = require('../netlify/functions/_weekly-ranking-editorial');
const display = require('../netlify/functions/sage-take');
const options={season:'2026',week:15,seasonType:'reg',scoring:'half',now:'2026-12-16T18:00:00Z'};
const names=['Allen','Burrow','Purdy','Love','Daniels','Ward','Young','Stroud','Williams','Mahomes','Stafford','Nix','Prescott','Smith','Richardson','Mayfield'];
const ids={Daniels:'4426348',Ward:'4688380',Young:'4685720',Williams:'4431611',Mahomes:'3139477',Richardson:'4429084'};
const teams={Daniels:'WSH',Ward:'TEN',Young:'CAR',Williams:'CHI',Mahomes:'KC',Richardson:'IND'};
const fixture=()=>({QB:names.map((name,i)=>({name,playerID:ids[name]||name,team:teams[name]||'NA',position:'QB',rank:i+1,sageScore:80-i,projectedPoints:25-i/2,
  projection:{fresh:true,points:25-i/2,source:'Tank01',season:'2026',week:15,scoring:'half'},projectionRankStatus:'projected',projectionOrderMode:'complete',eligibleForWeeklyRanking:true,availabilityVerified:true,...(name==='Mahomes'?{injuryStatus:'QUESTIONABLE'}:{})})),
  RB:[{name:'RB',rank:1}],WR:[{name:'WR'}],TE:[{name:'TE'}],K:[{name:'K'}],DEF:[{name:'DEF'}]});
const p=fixture(), original=structuredClone(p);
const result=apply(p,options);
assert.deepEqual(p.QB.slice(0,12).map(r=>r.name), ['Allen','Burrow','Purdy','Love','Williams','Ward','Richardson','Young','Stroud','Daniels','Mahomes','Stafford']);
assert.equal(result.reviewId,REVIEW.id);
for(const [pos,rows] of Object.entries(p)) {
  if(pos!=='QB') assert.deepEqual(rows,original[pos]);
  else for(const row of rows){
    const {editorialRanking,...unchanged}=row;
    assert.deepEqual(unchanged,original.QB.find(r=>r.name===row.name));
  }
}
const rich=p.QB[6];
assert.equal(rich.editorialRanking.originalProjectionRank,15);
assert.match(display.buildWeeklyRankingExplanation({...rich,rank:7,recommendation:'START'},options),/editorial review.*Provider projection unchanged/i);
assert.match(display.weeklyInjuryCondition({...p.QB[10],recommendation:'START'}),/Questionable/);
for (const opt of [{season:'2027'},{week:16},{seasonType:'post'},{now:REVIEW.expiresAt},{now:'2026-12-16T16:59:59Z'},{evidenceUsage:'archive'},{evidenceUsage:'waiver'},{now:'invalid'}]){
  const sample=fixture();assert.equal(apply(sample,{...options,...opt}),null);assert.deepEqual(sample,fixture());
}
for(const patch of [{injuryStatus:'OUT'},{injuryStatus:'QUESTIONABLE'},{eligibleForWeeklyRanking:false},{availabilityVerified:false},{projection:{fresh:false}},{team:'OTHER'}]){
  const sample=fixture();const row=sample.QB.find(r=>r.name==='Richardson');Object.assign(row,patch);apply(sample,options);
  assert.equal(sample.QB.find(r=>r.name==='Richardson').editorialRanking?.source,undefined);
}
const noAnchor=fixture();noAnchor.QB=noAnchor.QB.filter(r=>r.name!=='Young');apply(noAnchor,options);assert.equal(noAnchor.QB.find(r=>r.name==='Richardson').editorialRanking?.source,undefined);
const src=require('node:fs').readFileSync('netlify/functions/weekly-sage-rankings.js','utf8');
assert(src.indexOf('orderPositionsByDisplayedProjections(positions);')<src.indexOf('.applyWeeklyEditorialRanking(positions,'));
assert(src.indexOf('.applyWeeklyEditorialRanking(positions,')<src.indexOf('reconcileRankedRecommendations(positions, scoring);'));
console.log('PASS: reviewed QB order, time bounds, injury/freshness, disclosure, other positions unchanged');
