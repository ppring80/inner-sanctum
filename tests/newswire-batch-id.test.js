const {test}=require('node:test');
const assert=require('node:assert/strict');
const {analyzeStories}=require('../netlify/functions/_newswire-analysis');
const sources=['A','B'].map(player=>({player,id:'https://www.espn.com/story/'+player+'?ref=123',_sourceContext:'practice'}));
function mock(change){
 return async (_,options)=>{
  const prompt=JSON.parse(options.body).messages[0].content;
  const facts=JSON.parse(prompt.split('Reports:\n').pop());
  assert.deepEqual(facts.map(x=>x.id),facts.map((_,i)=>'R'+(i+1)));
  const stories=change(facts.map(({id,player})=>({id,summary:player+' participated in practice today.',sageImpact:player+' practiced today but his role on Sunday still depends on final clearance.'})));
  return {ok:true,json:async()=>({content:[{type:'text',text:JSON.stringify({stories})}]})};
 };
}
test('reordered summaries retain original source identity',async()=>{
 const result=await analyzeStories(sources,mock(rows=>rows.reverse()),'test');
 result.forEach((row,i)=>{
  assert.equal(row.id,sources[i].id);
  assert.equal(row.summary[0],sources[i].player);
  assert.ok(!('_sourceContext' in row));
 });
});
test('ambiguous or absent identities cannot replace the previous feed',async()=>{
 for(const change of [rows=>[rows[0],rows[0]],()=>[],()=>[null,{id:'R3'}]])
  await assert.rejects(analyzeStories(sources,mock(change),'test'),/identity mismatch/);
});
test('a bad second row never invalidates the first',async()=>{
 for(const change of [
  ([a,b])=>[b,a,b], ([a,b])=>[a,{...b,id:'R3'}], ([a])=>[a], ([a])=>[null,a],
  ([a,b])=>[a,{...b,summary:'short'}], ([a,b])=>[a,{...b,sageImpact:a.sageImpact}],
  ([a,b])=>[a,{...b,sageImpact:'As an AI '+b.sageImpact}]
 ]){
  const rows=await analyzeStories(sources,mock(change),'test');
  assert.deepEqual(rows.map(r=>r.id),[sources[0].id]);
 }
});
test('one invalid story leaves 11 of 12 or 19 of 20 with original links',async()=>{
 for(const size of [12,20]){
  const input=Array.from({length:size},(_,i)=>({id:'https://www.nfl.com/news/'+i,player:'Player '+i}));
  const rows=await analyzeStories(input,mock(items=>{
   items[5].sageImpact=null;
   return items.reverse();
  }),'test');
  assert.deepEqual(rows.map(r=>r.id),input.filter((_,i)=>i!==5).map(r=>r.id));
 }
});
