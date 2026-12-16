'use strict';

// Shadow policy: select a sustained, recent primary-workload segment, not
// an asserted NFL start. No roster labels or future games enter the sample.
const POLICY = Object.freeze({
  version:'qb-primary-workload-shadow-v1', primarySnapPct:70,
  passAttemptsWithoutSnapEvidence:20, combinedAttemptsWithoutSnapEvidence:25,
  minimumGames:2
});
function count(value){
  if(value===null||value===undefined||String(value).trim()==='')return null;
  const n=Number(value);
  return Number.isInteger(n)&&n>=0?n:null;
}
function snapPercent(value){
  if(value===null||value===undefined||String(value).trim()==='')return null;
  const str=String(value).trim(), explicit=str.endsWith('%');
  let n=Number(explicit?str.slice(0,-1):str);
  if(!Number.isFinite(n)||n<0||n>100)return null;
  if(!explicit&&n>0&&n<=1)n*=100;
  return n;
}
function classify(game){
  const p=game.Passing||{}, r=game.Rushing||{}, s=game.snapCounts||{};
  const pass=count(p.passAttempts??p.attempts), rush=count(r.carries??r.rushAttempts);
  const snap=snapPercent(s.offSnapPct??s.offensePct??s.offensiveSnapPct);
  if(snap!==null)return {kind:snap>=POLICY.primarySnapPct?'primary':'limited',basis:'offensive_snap_share',snap,pass,rush};
  if(pass!==null&&(pass>=POLICY.passAttemptsWithoutSnapEvidence||
      (rush!==null&&pass+rush>=POLICY.combinedAttemptsWithoutSnapEvidence)))
    return {kind:'primary',basis:'recorded_workload_proxy',snap,pass,rush};
  // Missing workload data is not evidence of a backup role.
  return {kind:'unresolved',basis:'insufficient_workload_evidence',snap,pass,rush};
}
function selectWorkloadSample(priorGames,targetWeek){
  const games=Array.isArray(priorGames)?priorGames:[];
  const valid=Number.isInteger(targetWeek)&&games.every(g=>Number.isInteger(g.sageWeek)&&g.sageWeek>0&&g.sageWeek<targetWeek);
  const sorted=valid?[...games].sort((a,b)=>a.sageWeek-b.sageWeek):[];
  const duplicate=sorted.some((g,i)=>i>0&&g.sageWeek===sorted[i-1].sageWeek);
  if(!valid||duplicate)return {version:POLICY.version,qualified:false,reason:'invalid_or_duplicate_preweek_evidence',games:[],appearances:[],excludedWeeks:[]};
  const appearances=sorted.map(g=>({week:g.sageWeek,...classify(g)}));
  let first=appearances.length;
  // A recent partial/unknown workload must not be hidden by older starts.
  while(first>0&&appearances[first-1].kind==='primary')first--;
  const segment=sorted.slice(first);
  const minimum=Math.min(POLICY.minimumGames,Math.max(1,targetWeek-1));
  const qualified=segment.length>=minimum;
  return {version:POLICY.version,qualified,reason:qualified?'recent_primary_workload':
    (appearances.at(-1)?.kind!=='primary'?'latest_workload_not_primary':'insufficient_primary_workload_games'),
    games:segment,appearances,excludedWeeks:sorted.slice(0,first).map(g=>g.sageWeek)};
}
module.exports={POLICY,classify,selectWorkloadSample};
