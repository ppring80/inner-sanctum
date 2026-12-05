'use strict';
const assert=require('node:assert/strict');
const {verifyRankedAvailability}=require('../scripts/verify-weekly-tools');
const {MODE}=require('../netlify/functions/_tank01-player-cache');
const now=Date.now();
function fixture(){
 const players={},rows=[];
 for(let i=0;i<1000;i++){
  const id=String(i+1),name='Fixture Player '+i;
  players[id]={longName:name,pos:'TE',team:'SEA',active:true};
  if(i<300)rows.push({playerID:id,name,position:'TE',team:'SEA',rank:i+1,recommendation:i<24?'START':'SIT',availabilityVerified:true});
 }
 return {positions:{TE:rows},cache:{availabilityMode:MODE,updatedAt:new Date(now).toISOString(),teamsSucceeded:32,teamsFailed:0,players}};
}
function mismatch(f,i){const row=f.positions.TE[i];f.cache.players[row.playerID].pos='FB';row.availabilityVerified=false;}
function run(f){return verifyRankedAvailability(f.positions,f.cache,now);}
let f=fixture();assert.equal(run(f).discrepancies.length,0);
f=fixture();mismatch(f,299);mismatch(f,298);assert.equal(run(f).discrepancies.length,2);
f=fixture();mismatch(f,0);assert.throws(()=>run(f),/integrity failure/);
f=fixture();mismatch(f,299);f.positions.TE[299].availabilityVerified=true;assert.throws(()=>run(f),/integrity failure/);
f=fixture();for(let i=296;i<300;i++)mismatch(f,i);assert.throws(()=>run(f),/integrity failure/);
f=fixture();delete f.cache.players['300'];f.cache.players.extra={longName:'Extra'};assert.throws(()=>run(f),/identity missing/);
f=fixture();mismatch(f,299);f.cache.players['300'].rosterStatus='IR';assert.throws(()=>run(f),/restriction/);
f=fixture();mismatch(f,299);f.cache.players['300'].team='BUF';assert.throws(()=>run(f),/identity mismatch/);
f=fixture();f.cache.updatedAt=new Date(now-9*3600000).toISOString();assert.throws(()=>run(f),/stale/);
console.log('PASS weekly health player resilience');
