'use strict';
// Read-only production smoke check. Fixture availability is synthetic and
// never represents a customer's provider pool. No claim is submitted and
// none of these endpoints calls Tank01.
const assert=require('node:assert/strict');
const {_test:{normalizeTeam}}=require('../netlify/functions/waiver-candidates');
const {resolveCurrentNFLWeek}=require('../netlify/functions/_current-nfl-week');
const base=process.env.SAGE_HEALTH_URL || 'https://theinnersanctum.xyz';
const positions=['QB','RB','WR','TE','K','DEF'];
async function request(name,body,onData){
 const r=await fetch(`${base}/.netlify/functions/${name}`,{signal:AbortSignal.timeout(90000),...(body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});
 const data=await r.json();if(onData)onData(data);assert.equal(r.status,200,`${name}: HTTP ${r.status}: ${JSON.stringify(data)}`);return data;
}
function identity(row){return {name:row.name,position:row.position,team:row.team};}
// Audit current eligibility from the same cache and normalization as customer tools.
// A blank designation means no restriction is reported, not confirmed activation.
function verifyRankedAvailability(positions,cache,now=Date.now()){
 const cacheEvidence=require('./verify-player-availability').verify(cache,now);
 const {canonicalNameKey,normalizedPosition}=require('../player-identity');
 const {HARD_UNAVAILABLE,normalizeStatus}=require('../netlify/functions/weekly-sage-rb-availability');
 let checked=0,noRestrictionReported=0,explicitlyActive=0;
 const discrepancies=[],critical=[];
 for(const position of ['QB','RB','WR','TE','K'])for(const row of positions[position]||[]){
  const player=row.playerID!=null?cache.players[String(row.playerID)]:null;
  const record=(reason,allowDegraded=false)=>{const item={playerID:row.playerID,name:row.name,position,rank:row.rank,reason};discrepancies.push(item);if(!allowDegraded)critical.push(item);};
  if(!player){record('current availability identity missing');continue;}
  const reportedPosition=normalizedPosition(player.pos);
  // The existing RB snapshot selects provider depthChart.RB members and emits RB,
  // including roster-labelled fullbacks. Audit that fantasy group without changing
  // provider roster labels or assigning any customer-specific slot eligibility.
  const fantasyPosition=reportedPosition==='PK'?'K':reportedPosition==='FB'?'RB':reportedPosition;
  const sameIdentity=canonicalNameKey(player.longName)===canonicalNameKey(row.name)&&normalizeTeam(player.team)===normalizeTeam(row.team);
  const positionalMismatch=fantasyPosition!==position;
  const statuses=[player.injury?.designation,player.rosterStatus,String(player.isFreeAgent).toLowerCase()==='true'?'UNSIGNED':null,player.active===false?'INACTIVE':null].map(normalizeStatus).filter(Boolean);
  const restriction=statuses.find(status=>HARD_UNAVAILABLE.has(status));
  if(restriction){record(`current ${restriction} restriction appears in active rankings`);continue;}
  if(!sameIdentity||positionalMismatch){record('current availability identity mismatch',sameIdentity&&positionalMismatch&&row.availabilityVerified===false&&row.recommendation==='SIT');continue;}
  checked++;
  if(player.active===true||statuses.includes('ACTIVE'))explicitlyActive++;
  else if(!statuses.length)noRestrictionReported++;
 }
 const total=checked+discrepancies.length;
 // Conservative initial tolerance: at most 1% and never more than three isolated non-start positional discrepancies.
 assert(!critical.length&&discrepancies.length<=Math.min(3,Math.floor(total*0.01)),`Ranked availability integrity failure: ${JSON.stringify(discrepancies)}`);
 return {...cacheEvidence,rankedPlayersChecked:checked,explicitlyActive,noRestrictionReported,discrepancies};
}
async function verifyCore({supplementaryFailures=[]}={}){
 const now=new Date(),season=now.getUTCMonth()===0?now.getUTCFullYear()-1:now.getUTCFullYear();
 if(season===2026 && now<Date.parse('2026-09-10T00:00:00Z')){console.log('Before regular-season opener; skipped.');return;}
 const week=resolveCurrentNFLWeek(now,season);assert(week,'Current season requires a supported week calendar.');
 const status=await request('weekly-sage-status',undefined,data=>{
  for(const job of data.supplementary?.jobs || [])if(!job.ready)supplementaryFailures.push({check:job.job,week:job.week,error:job.error||job.reason,budgetReason:job.budgetReason||null});
 });
 assert.equal(status.ready,true,'Weekly caches incomplete');assert.equal(status.core?.ready,true,'Core evidence incomplete');assert.equal(status.week,week);
 assert.equal(status.playerAvailability?.availabilityMode,'tank01-full-player-list-v1','Full-player availability evidence missing');
 assert.equal(status.playerAvailability.fresh,true,'Player availability missing or stale');
 assert.equal(status.playerAvailability.teamsSucceeded,32,'Player availability coverage incomplete');
 assert.equal(status.playerAvailability.teamsFailed,0,'Player availability has failed teams');
 assert(status.playerAvailability.playerCount>=1000,'Player availability population incomplete');
 const data=await request(`weekly-sage-rankings?season=${season}&week=${week}&scoring=half-ppr&evidenceUsage=archive`);
 assert.equal(data.metadata.complete,true);assert.equal(data.metadata.availability.fresh,true,'Player availability stale');assert.equal(data.metadata.projections.fresh,true,'Projections stale');
 const pool={};
 const availability=verifyRankedAvailability(data.positions,await request('player-data'));
 for(const pos of positions){const rows=data.positions[pos];assert(rows.length>0,`${pos}: empty rankings`);assert(rows.every(x=>x.opponent),`${pos}: missing opponent`);assert(rows.every((x,i)=>Number(x.rank)===i+1),`${pos}: authoritative position ranks are missing or out of order`);pool[pos]=rows.filter(x=>Number.isFinite(x.projectedPoints)&&!availability.discrepancies.some(d=>d.position===pos&&d.playerID===x.playerID));assert(pool[pos].length>0,`${pos}: no matched projections`);}
 for(const discrepancy of availability.discrepancies)supplementaryFailures.push({check:'ranked-player-position',...discrepancy});
 const news=await request('sage-newswire');assert(news.stories.length>0);assert.equal(news.mode,'editorial-with-sources','Automatic editorial source refresh incomplete');assert(news.stories.every(s=>s.publishedAt&&s.sageImpact&&s.sageImpact.length>50),'Newswire lacks verified dates or analysis');assert(!news.stories.some(s=>/^(Latest Buzz|Depth Charts|Consistency Ratings|xTD Leaders|xFP Leaders)$/.test(s.headline)),'Generic resource links displaced player news');assert(!news.stories.some(s=>s.sageImpact.includes('This headline alone does not establish availability')),'Newswire boilerplate returned');assert(Date.now()-Date.parse(news.updatedAt)<24*3600000,'Newswire stale');
 // A synthetic multi-initial name must not borrow a genuine player's evidence.
 const fullNameRow=pool.RB.find(row=>/^[A-Za-z]{3,} [A-Za-z]+$/.test(row.name));
 assert(fullNameRow,'Need a full-name fixture for identity health check');
 const [first,last]=fullNameRow.name.split(' ');
 const fakeName=`${first[0]}.${first[0]}. ${last}`;
 const identityCheck=await request('waiver-candidates',{provider:'health-check-fixture',season,week,providerProjectionWeek:week-1,scoring:'half-ppr',roster:[],availablePlayers:[{name:fakeName,providerPlayerId:fullNameRow.playerID,position:'RB',availabilityStatus:'FREE_AGENT'}]});
 assert.equal(identityCheck.candidates.length,1);
 const unmatched=identityCheck.candidates[0];
 assert.equal(unmatched.sage,null,'Multi-initial player inherited another SAGE rank');
 assert.equal(unmatched.opportunity,null,'Multi-initial player inherited another usage record');
 assert.equal(unmatched.providerProjectedPoints,null,'Multi-initial player inherited another projection');
 const marketEstimates=new Map();
 for(const upgrade of [true,false]){
  const roster=[],availablePlayers=[];
  for(const pos of positions){const rows=pool[pos];const n=['RB','WR'].includes(pos)?2:1;const owned=upgrade?rows.slice(-n):rows.slice(0,n);roster.push(...owned.map(identity));const candidate=upgrade?rows[0]:rows.at(-1);availablePlayers.push({...identity(candidate),availabilityStatus:'FREE_AGENT',opponent:'STALE',homeAway:'AWAY',gameTime:'2000-01-01T00:00:00Z',matchup:{opponent:'STALE',homeAway:'AWAY',gameTime:'2000-01-01T00:00:00Z',bye:true}});}
  const result=await request('waiver-recommendations',{provider:'health-check-fixture',providerProjectionWeek:week-1,season,week,scoring:'half-ppr',teams:12,originalFaabBudget:200,roster,availablePlayers,lineupConstruction:{QB:1,RB:2,WR:2,TE:1,K:1,DEF:1}});
  assert.equal(result.metadata.sageIncomplete,false);assert.equal(result.metadata.sageFallbackUsed,false);assert.equal(result.metadata.scheduleDataAvailable,true);
  if(week>=2)assert.equal(result.metadata.opportunityDataAvailable,true,'Current opportunity evidence missing');
  if(week>=3&&result.metadata.trendDataAvailable!==true)supplementaryFailures.push({check:'waiver-trends',error:'Current trend evidence missing'});
  assert.equal(result.recommendations.length,positions.length,'FAAB check lost a provider-supplied candidate');
  assert.deepEqual([...new Set(result.recommendations.map(row=>row.position))].sort(),[...positions].sort(),'FAAB check must cover every position');
  for(const row of result.recommendations){const source=upgrade?pool[row.position][0]:pool[row.position].at(-1);assert.equal(row.opponent,normalizeTeam(source.opponent),`${row.position}: saved provider opponent overrode current week`);assert.equal(row.matchup?.opponent,row.opponent);assert.equal(row.matchup?.bye,row.opponent==='BYE');assert(!row.gameTime||Date.parse(row.gameTime)>Date.parse(`${season}-09-01T00:00:00Z`),'Stale provider kickoff leaked into current schedule');}
  let bids=0;
  for(const row of result.recommendations){assert(row.marketFaab,`${row.position}: missing market estimate with verified evidence`);const f=row.marketFaab;for(const key of ['valuePct','recommendedPct','aggressivePct'])assert(Number.isFinite(f[key])&&f[key]>=0&&f[key]<=100,`${row.position}: invalid ${key}`);assert(f.valuePct<=f.recommendedPct&&f.recommendedPct<=f.aggressivePct,`${row.position}: inverted FAAB bands`);assert.equal(f.recommendedDollars,Math.round(f.recommendedPct*2));if(upgrade)marketEstimates.set(row.position,f);if(!row.faab)continue;bids++;assert(['ADD_NOW','STASH'].includes(row.verdict),'Unsupported verdict has bid');assert(row.swapFor||row.lineupFor||row.benchFor,'Bid has no roster move');assert.equal(row.faab.recommendedDollars,Math.round(row.faab.recommendedPct*2));}
  if(upgrade)assert(bids>0,'Verified upgrade fixture produced no bid');else assert.equal(bids,0,'Downgrade fixture produced bids');
 }
 // Price the same six candidates against a different roster. Market value
 // must survive a WATCH/REVIEW/PASS verdict and remain independent of roster fit.
 const independent=await request('waiver-recommendations',{provider:'health-check-fixture',connection:{provider:'cbs',syncedAt:'2000-01-01T00:00:00Z'},season,week,scoring:'half-ppr',teams:12,originalFaabBudget:200,roster:positions.flatMap(pos=>pool[pos].slice(1,['RB','WR'].includes(pos)?3:2).map(identity)),availablePlayers:positions.map(pos=>({...identity(pool[pos][0]),availabilityStatus:'FREE_AGENT'})),lineupConstruction:{QB:1,RB:2,WR:2,TE:1,K:1,DEF:1}});
 assert.equal(independent.recommendations.length,positions.length,'Independent market check lost a candidate');
 assert.equal(independent.metadata.providerSnapshot.stale,true,'Stale snapshot was not disclosed');
 for(const row of independent.recommendations){assert.equal(row.faab,null,'Stale snapshot supplied an actionable bid');assert(!['ADD_NOW','STASH'].includes(row.verdict),'Stale snapshot supplied an actionable move');}
 assert.deepEqual([...new Set(independent.recommendations.map(row=>row.position))].sort(),[...positions].sort(),'Independent market check must cover every position');
 for(const row of independent.recommendations){assert(marketEstimates.has(row.position),`Unexpected FAAB position ${row.position}`);assert.deepEqual(row.marketFaab,marketEstimates.get(row.position),`${row.position}: market value changed with roster fit`);}
 return {season,week,availability,supplementaryFailures};
}
async function verifySupplementary(){
 const now=new Date(),season=now.getUTCMonth()===0?now.getUTCFullYear()-1:now.getUTCFullYear();
 if(resolveCurrentNFLWeek(now,season)<3)return;
 const trends=await request('get-risers-fallers');
 assert.equal(trends.status,'Success','Public trends endpoint failed');
 try {
  assert.equal(trends.fullAccess,false,'Anonymous check must remain a preview');
  assert.equal(trends.preview,true);
  assert(trends.risers.length<=1&&trends.fallers.length<=1,'Preview exposed full paid lists');
 } catch(error) { error.critical=true; throw error; }
}
async function runHealthChecks({coreCheck=verifyCore,supplementaryCheck=verifySupplementary}={}){
 // Run both sections even if core fails. Supplementary failure never claims core success.
 const failures=[];
 const [core,supplementary]=await Promise.allSettled([Promise.resolve().then(()=>coreCheck({supplementaryFailures:failures})),Promise.resolve().then(supplementaryCheck)]);
 if(core.status==='fulfilled'&&core.value?.supplementaryFailures&&core.value.supplementaryFailures!==failures)failures.push(...core.value.supplementaryFailures);
 if(supplementary.status==='rejected')failures.push({check:'public-risers-fallers',error:supplementary.reason.message});
 const critical=supplementary.status==='rejected'&&supplementary.reason.critical;
 return {core:{status:core.status==='fulfilled'&&!critical?'PASS':'FAIL',...(critical?{error:supplementary.reason.message}:{}),...(core.status==='rejected'?{error:core.reason.message}:{season:core.value?.season,week:core.value?.week,...(core.value?.availability?{availability:core.value.availability}:{})})},
  supplementary:{status:failures.length?'DEGRADED':'PASS',failures}};
}
async function main(){
 const report=await runHealthChecks();
 console.log('WEEKLY_TOOLS_HEALTH '+JSON.stringify(report));
 if(report.supplementary.status==='DEGRADED')console.log('::warning::Supplementary SAGE intelligence is degraded; see WEEKLY_TOOLS_HEALTH failures.');
 if(report.core.status==='FAIL')process.exitCode=1;
}
if(require.main===module)main().catch(error=>{console.error(error.message);process.exitCode=1;});
module.exports={runHealthChecks,verifyCore,verifyRankedAvailability};
