'use strict';
// Separate editorial QA: read existing cached ranking responses, no Tank01
// calls, no score changes, no influence on production refresh or deployment.
const {compareAllAuthorities}=require('./audit-qb-ranking-authority');
const {resolveCurrentNFLWeek}=require('../netlify/functions/_current-nfl-week');
const POSITIONS=['QB','RB','WR','TE','K','DEF'];
const FORMATS=['half','ppr','standard'];
function validate(snapshot,{season,week,scoring}){
  if(String(snapshot.season)!==String(season)||Number(snapshot.targetWeek)!==week||snapshot.scoring!==scoring)
    throw Error('Ranking identity mismatch');
  const errors=[];
  if(snapshot.metadata?.complete!==true)errors.push('Incomplete rankings');
  if(snapshot.metadata?.availability?.fresh!==true)errors.push('Availability cache not fresh');
  if(snapshot.metadata?.projections?.fresh!==true)errors.push('Projection cache not fresh');
  const authority=compareAllAuthorities(snapshot);
  const reports=POSITIONS.map(position=>{
    const rows=snapshot.positions[position], eligible=rows.filter(r=>r.eligibleForWeeklyRanking!==false);
    if(!eligible.length)errors.push(position+': no eligible rows');
    if(rows.some((row,index)=>row.rank!==index+1))errors.push(position+': inconsistent rank sequence');
    const report=authority[position];
    const top=eligible.slice(0,12);
    const issues=report.advisories.map(r=>({player:r.player,publishedRank:r.publishedRank,modelRank:r.modelRank,flags:r.flags}));
    for(const row of top){
      if(row.projectionRankStatus!=='projected')issues.push({player:row.name,publishedRank:row.rank,flags:['MISSING_PROJECTION']});
      if(report.unscored.includes(row.name))issues.push({player:row.name,publishedRank:row.rank,flags:['MISSING_SAGE_SCORE']});
      if(/^(OUT|IR|INACTIVE|SUSPENDED|PUP|NFI)$/i.test(String(row.injuryStatus||'')))errors.push(position+': ineligible top-12 player '+row.name);
    }
    const workloadShadow=position==='QB'?top.filter(r=>r.workloadShadow).map(r=>({
      player:r.name,actualAppearances:r.gamesUsed,primarySample:r.workloadShadow.candidate?.gamesUsed??null,
      qualified:r.workloadShadow.qualified,reason:r.workloadShadow.reason,excludedWeeks:r.workloadShadow.excludedWeeks
    })):undefined;
    return {position,eligible:eligible.length,top12Overlap:report.top12Overlap,issues,...(workloadShadow?{workloadShadow}: {})};
  });
  return {season,week,scoring,status:errors.length?'DATA_FAILURE':reports.some(r=>r.issues.length)?'REVIEW_REQUIRED':'PASS',errors,reports};
}
async function main(){
  const now=new Date(),season=now.getUTCMonth()===0?now.getUTCFullYear()-1:now.getUTCFullYear();
  const week=resolveCurrentNFLWeek(now,season);
  if(!week||week===1||now.getTime()>=Date.UTC(season+1,0,12)){console.log('No supported active Week 2–18 regular-season audit.');return;}
  const base=process.env.SAGE_HEALTH_URL||'https://theinnersanctum.xyz';
  let failed=false;
  for(const scoring of FORMATS){
    try{
      const r=await fetch(base+'/.netlify/functions/weekly-sage-rankings?'+new URLSearchParams({season,week,scoring}),{signal:AbortSignal.timeout(90000)});
      if(!r.ok)throw Error('HTTP '+r.status);
      const report=validate(await r.json(),{season,week,scoring});
      console.log('WEEKLY_RANKING_VALIDATION '+JSON.stringify(report));
      if(report.status==='DATA_FAILURE')failed=true;
      if(report.status==='REVIEW_REQUIRED')console.log('::warning::'+scoring+' ranking outliers require editorial review; production is unchanged.');
      if(process.env.GITHUB_STEP_SUMMARY){
        const lines=['## '+scoring+' — '+report.status,'| Position | Top 12 overlap | Review flags |','|---|---:|---:|',...report.reports.map(p=>'| '+p.position+' | '+p.top12Overlap+' | '+p.issues.length+' |'),''];
        for(const p of report.reports)for(const issue of p.issues)lines.push('- '+p.position+' '+issue.player+': published '+(issue.publishedRank??'—')+', score-order '+(issue.modelRank??'—')+' — '+issue.flags.join(', '));
        if(report.errors.length)lines.push(...report.errors.map(e=>'- Data failure: '+e));
        require('node:fs').appendFileSync(process.env.GITHUB_STEP_SUMMARY,lines.join('\n')+'\n\n');
      }
    }catch(error){failed=true;console.error(scoring+': '+error.message);}
  }
  if(failed)process.exitCode=1;
}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1;});
module.exports={validate};
