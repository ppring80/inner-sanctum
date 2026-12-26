const {test}=require('node:test');
const assert=require('node:assert/strict');
const {analyzeStories}=require('../netlify/functions/_newswire-analysis');
const sources=['A','B'].map(player=>({player,id:'https://www.espn.com/story/'+player+'?ref=123',_sourceContext:'practice'}));
function mock(change){
 return async (_,options)=>{
  const prompt=JSON.parse(options.body).messages[0].content;
  const facts=JSON.parse(prompt.split('Reports:\n').pop());
  assert.deepEqual(facts.map(x=>x.id),['R1','R2']);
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
test('duplicate, unknown and missing IDs still fail closed',async()=>{
 for(const change of [rows=>[rows[0],rows[0]],rows=>[rows[0],{...rows[1],id:'R3'}],rows=>rows.slice(1)])
  await assert.rejects(analyzeStories(sources,mock(change),'test'),/mismatch/);
});
