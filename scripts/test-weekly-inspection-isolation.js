const assert=require('node:assert/strict');
const {inspectJobs,nextJob}=require('../netlify/functions/_weekly-refresh-recovery');
(async()=>{
let count=0;
const store=({name})=>({get:async key=>{
 if(name==='opportunity-intel'){count++;throw Error('offline')}
 if(name==='weekly-sage-schedule'&&key!=='week:2026:17:reg')return {evidenceType:name,season:2026,week:+key.split(':')[2],seasonType:'reg',games:[{}],gamesReturned:1};
 if(name==='sage-role-events')return {version:1,season:2026,events:[]};
 return null;
}});
let rows=await inspectJobs(store,2026,17);
assert.equal(count,1);
assert.equal(rows.filter(r=>r.inspectionFailed).length,16);
for(let r of rows)if(['weekly-projections','player-data'].includes(r.store))r.ready=true;
assert.equal(nextJob(rows).week,17);
assert.equal(nextJob(rows).store,'weekly-sage-schedule');
assert.equal(nextJob(rows.filter(r=>r.inspectionFailed)),null);
console.log('passed',rows.length)
})();