'use strict';
const assert=require('node:assert/strict');
const {compareQbAuthority}=require('../scripts/audit-qb-ranking-authority');
const rows=[
 {name:'Provider favorite',rank:1,projectedPoints:24,sageScore:65,availabilityVerified:true},
 {name:'Model favorite',rank:2,projectedPoints:18,sageScore:80,availabilityVerified:true},
 {name:'Changed role',rank:13,projectedPoints:15,sageScore:70,roleContext:{status:'REASSESS'}},
 {name:'Out',rank:4,sageScore:99,eligibleForWeeklyRanking:false},
 {name:'Missing score',rank:15,sageScore:null},
 {name:'Early season',rank:5,sageScore:90,rankingScore:60},
 {name:'Uncertain availability',rank:6,sageScore:75,injuryStatus:'QUESTIONABLE'}
];
const snapshot={season:2026,targetWeek:15,scoring:'half',positions:{QB:rows,RB:[{name:'Ignored',rank:1,sageScore:100}]}};
const before=JSON.stringify(snapshot),audit=compareQbAuthority(snapshot);
assert.equal(JSON.stringify(snapshot),before);
assert.deepEqual(audit.candidates.map(r=>r.player),['Model favorite','Uncertain availability','Changed role','Provider favorite','Early season']);
assert.deepEqual(audit.unscored,['Missing score']);
assert.equal(audit.candidates[0].projectedPoints,18);
assert(audit.candidates.find(r=>r.player==='Changed role').flags.includes('ROLE_REASSESSMENT'));
assert(audit.candidates.find(r=>r.player==='Changed role').flags.includes('TOP_12_BOUNDARY'));
assert(audit.candidates.find(r=>r.player==='Uncertain availability').flags.includes('AVAILABILITY_REVIEW'));
assert(!audit.candidates.some(r=>r.player==='Out'||r.player==='Ignored'));
console.log('QB authority comparison: independent score order, original projection retained, availability excluded, missing score explicit, role review advisory, immutable inputs.');
const {compareAllAuthorities}=require('../scripts/audit-qb-ranking-authority');
const all={positions:Object.fromEntries(['QB','RB','WR','TE','K','DEF'].map(position=>[position,[
  {name:'A',rank:1,projectionRankStatus:'projected',sage:{score:50}},
  {name:'B',rank:2,projectionRankStatus:'projected',sage:{score:90}},
  {name:'C',rank:3,projectionRankStatus:'unprojected',sage:{score:99}}
]]))};
for(const report of Object.values(compareAllAuthorities(all))){
  assert.equal(report.top12Overlap,2);
  assert.deepEqual(report.candidates.map(r=>r.player),['B','A']);
}
