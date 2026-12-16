'use strict';
const assert=require('node:assert/strict');
const {applyPositionReviews:apply,MOVES,END}=require('../netlify/functions/_weekly-position-review');
const opt={season:'2026',week:15,seasonType:'reg',scoring:'half',now:'2026-12-16T19:00:00Z'};
const make=(id,team,position,patch={})=>({playerID:id,team,position,name:id,rank:1,projectionRankStatus:'projected',projection:{fresh:true,points:9},projectedPoints:9,availabilityVerified:true,...patch});
function fixture(){
 return {
 QB:[make('QB','BUF','QB')],
 RB:[make('4596448','TB','RB',{availabilityVerified:false}),make('3916148','TEN','RB'),make('4242335','IND','RB'),make('4702555','DEN','RB')],
 WR:[make('WR','SEA','WR')],
 TE:[make('4036133','MIN','TE'),make('5083076','CLE','TE'),make('2573401','LAR','TE'),make('4243331','TB','TE')],
 K:[make('4360234','CIN','K'),make('4869461','GB','K'),make('2985659','DEN','K'),make('15683','KC','K'),make('2473037','SEA','K'),make('3150744','TB','K'),make('2971573','HOU','K'),make('3917232','BUF','K'),make('3124679','NYJ','K'),make('4571557','IND','K'),make('3953687','DAL','K'),make('4686361','JAX','K')],
 DEF:[make('NYG','NYG','DEF'),make('SF','SF','DEF'),make('CLE','CLE','DEF'),make('BUF','BUF','DEF'),make('WSH','WSH','DEF')]
 };
}
const p=fixture(),original=structuredClone(p),summaries=apply(p,opt);
assert.deepEqual(summaries.map(r=>r.position),['RB','TE','K','DEF']);
assert.deepEqual(p.QB,original.QB);assert.deepEqual(p.WR,original.WR);
assert.equal(p.RB[0].playerID,'4242335');assert.equal(p.RB.at(-1).playerID,'4596448');assert(p.RB.at(-1).editorialRanking.source.includes('buccaneers.com'));
assert.deepEqual(p.TE.map(r=>r.playerID),['5083076','4036133','4243331','2573401']);
assert.equal(p.K[0].playerID,'2971573');assert.equal(p.DEF[0].playerID,'SF');
for(const pos of Object.keys(p))for(const r of p[pos]){
 const {editorialRanking,...rest}=r;assert.deepEqual(rest,original[pos].find(x=>x.playerID===r.playerID));
}
for(const patch of [{week:16},{now:END},{season:'2027'},{evidenceUsage:'archive'}]){const f=fixture();assert.deepEqual(apply(f,{...opt,...patch}),[]);assert.deepEqual(f,fixture());}
const cleared=fixture();cleared.RB[0].availabilityVerified=true;apply(cleared,opt);assert.equal(cleared.RB[0].playerID,'4596448');
const out=fixture();out.RB[2].injuryStatus='OUT';apply(out,opt);assert.notEqual(out.RB[0].playerID,'4242335');
const stale=fixture();stale.TE[1].projection.fresh=false;apply(stale,opt);assert.equal(stale.TE[0].playerID,'4036133');
const already=fixture();[already.RB[1],already.RB[2]]=[already.RB[2],already.RB[1]];apply(already,opt);assert.equal(already.RB[0].playerID,'4242335');
console.log('PASS: explicit position reviews, conditional Irving, no QB/WR changes, expiry, no unsupported promotions, original evidence preserved.');
