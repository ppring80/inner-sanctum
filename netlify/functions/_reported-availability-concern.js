'use strict';
const {resolveCurrentNFLWeek}=require('./_current-nfl-week');
const key=s=>String(s||'').toLowerCase().replace(/[^a-z0-9]/g,'');
const time=s=>Date.parse(s||'');
// Editorial reports are a risk overlay, never an official game designation or
// a replacement for Tank01 roster/transaction authority.
function reportedAvailabilityConcern(row,stories,season,week,now=new Date()){
  const t=new Date(now).getTime();
  if(!Number.isFinite(t)||Number(week)!==resolveCurrentNFLWeek(new Date(t),Number(season)))return null;
  const matching=(Array.isArray(stories)?stories:[]).filter(s=>{
    const r=s?.availabilityReport;
    if(s?.editorial!==true||!r||!['AT_RISK','CLEARED'].includes(r.state)||
      !key(row.name)||key(s.player)!==key(row.name)||s.team!==row.team||s.position!==row.position||
      Number(s.season)!==Number(season)||Number(s.week)!==Number(week)||
      typeof r.statement!=='string'||!r.statement.trim()||r.statement.length>400||
      !s.sourceLabel||!s.sourceUrl)return false;
    let url;try{url=new URL(s.sourceUrl);}catch{return false;}
    const published=time(s.publishedAt),verified=time(s.verifiedAt),expires=time(s.expiresAt);
    return url.protocol==='https:'&&!url.username&&!url.password&&
      Number.isFinite(published)&&published<=t&&resolveCurrentNFLWeek(new Date(published),Number(season))===Number(week)&&
      Number.isFinite(verified)&&verified>=published&&verified<=t&&
      Number.isFinite(expires)&&expires>t&&t-published<7*86400000;
  }).sort((a,b)=>time(b.publishedAt)-time(a.publishedAt)||
      (a.availabilityReport.state==='AT_RISK'?-1:1));
  const s=matching[0];
  if(!s||s.availabilityReport.state!=='AT_RISK')return null;
  return {state:'AT_RISK',statement:s.availabilityReport.statement,source:s.sourceLabel,sourceUrl:s.sourceUrl,
    publishedAt:s.publishedAt,verifiedAt:s.verifiedAt,expiresAt:s.expiresAt};
}
module.exports={reportedAvailabilityConcern};
