'use strict';
const assert=require('node:assert/strict');
const {applyCentralAvailability}=require('../netlify/functions/weekly-sage-rankings');
const {resolveCurrentNFLWeek}=require('../netlify/functions/_current-nfl-week');
const now=new Date(),season=now.getUTCFullYear(),week=resolveCurrentNFLWeek(now,season);
if(week){
 const row={playerID:'synthetic-missing',name:'Synthetic Missing',team:'WSH',position:'WR',recommendation:'START'};
 const run=(fresh,target,providerAvailability=true)=>{
  const positions={WR:[{...row}]},inactive={WR:[]};
  applyCentralAvailability(positions,inactive,{players:{},byName:new Map(),fresh,providerAvailability,transactions:[]},season,target);
  return {positions,inactive};
 };
 const current=run(true,week);
 assert.equal(current.positions.WR.length,0);
 assert.equal(current.inactive.WR[0].eligibleForWeeklyRanking,false);
 assert.equal(current.inactive.WR[0].status,'UNVERIFIED');
 assert.equal(run(false,week).positions.WR.length,1);
 assert.equal(run(true,week,false).positions.WR.length,1);
 if(week>1)assert.equal(run(true,week-1).positions.WR.length,1);
}
console.log('PASS: current missing identity containment');
