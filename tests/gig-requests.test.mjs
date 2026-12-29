import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {buildGigFeed,onRequestGet} from '../functions/api/admin/gig-requests.js';
import {onRequest as spin} from '../functions/api/song-spin.js';
function database(){
 const sql=new DatabaseSync(':memory:');
 sql.exec(`CREATE TABLE payment_intents(id TEXT,type TEXT,status TEXT,metadata_json TEXT,description TEXT,customer_name TEXT,created_at TEXT,paid_at TEXT,provider TEXT,provider_payment_id TEXT,fulfillment_status TEXT);`);
 const db={prepare(query){return {bind(...args){return {async first(){return sql.prepare(query).get(...args)},async all(){return {results:sql.prepare(query).all(...args)}},async run(){const v=sql.prepare(query).run(...args);return {meta:{changes:v.changes}}}}},async first(){return sql.prepare(query).get()},async all(){return {results:sql.prepare(query).all()}},async run(){const v=sql.prepare(query).run();return {meta:{changes:v.changes}}}}}};
 return {sql,db};
}
const songs=[{id:'s1',t:'Original first song',a:'Demo artist'},{id:'s2',t:'Original bonus song',a:'Demo artist'}];
function settings(overrides={}){return {songs,prices:{general:7,dj:12},spinCycleId:'gig-cycle',songRequestLive:true,performanceModeEnabled:true,djModeEnabled:true,spinEnabled:true,dinnerMusicOnly:true,powerSongsAvailable:false,...overrides}}
function insert(sql,{id='paid',status='PAID',metadata={},provider='square',payment='provider-1',time='2026-12-27T20:00:00Z'}={}){sql.prepare('INSERT INTO payment_intents VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(id,'song_request',status,JSON.stringify(metadata),'Original request','Guest',time,status==='PAID'?time:null,provider,payment,'FULFILLED')}
test('protected feed rejects unauthenticated access without fetching settings or creating records',async()=>{
 const {sql,db}=database();const before=sql.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n;
 const response=await onRequestGet({request:new Request('https://rickparma.com/api/admin/gig-requests'),env:{PAYMENT_DB:db,ADMIN_API_KEY:'fixture-only'}});
 assert.equal(response.status,401);assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n,before);sql.close();
});
test('same settings and verified payments; abandoned/failed/unverified cannot be accepted; BOGO and DJ are preserved',async()=>{
 const {sql,db}=database();const original=globalThis.fetch;
 insert(sql,{metadata:{song:'Original first song - Demo artist + BOGO: Original bonus song - Demo artist',songRequestId:'s1,s2'}});
 insert(sql,{id:'open',status:'OPEN',provider:null,payment:null});insert(sql,{id:'failed',status:'FAILED',provider:null,payment:null});insert(sql,{id:'fake-paid',provider:null,payment:null});
 insert(sql,{id:'dj',metadata:{requestType:'dj',djArtist:'Demo DJ artist',djSong:'Outside catalog',requestLink:'https://example.com/song'}});
 const writes=[];globalThis.fetch=async(url,options={})=>{writes.push(options.method||'GET');return Response.json({record:url.endsWith('/songs')?settings():{requests:[]}})};
 try{
  const feed=await buildGigFeed({PAYMENT_DB:db},Date.parse('2026-12-28T00:00:00Z'));
  assert.equal(feed.settings.performancePrice,7);assert.equal(feed.settings.djPrice,12);assert.equal(feed.settings.dinnerMusicOnly,true);assert.equal(feed.settings.powerSongsAvailable,false);
  const accepted=feed.requests.filter(r=>r.verified);assert.deepEqual(accepted.map(r=>r.id).sort(),['rdj','rpaid']);
  assert.deepEqual(feed.requests.find(r=>r.id==='rpaid').songs.map(s=>s.catalogID),['s1','s2']);
  assert.equal(feed.requests.find(r=>r.id==='rpaid').kind,'BOGO');assert.equal(feed.requests.find(r=>r.id==='rdj').requestType,'dj');
  assert.equal(feed.requests.find(r=>r.id==='rfake-paid').status,'UNVERIFIED');assert.ok(writes.every(m=>m==='GET'));
 }finally{globalThis.fetch=original;sql.close()}
});
test('free claims are required; stable delivery receipts survive duplicate browser log IDs without exposing the token',async()=>{
 const {sql,db}=database();const original=globalThis.fetch;const now=Date.parse('2026-12-27T20:00:00Z');
 sql.exec(`CREATE TABLE song_free_spin_claims(token TEXT,song_id TEXT,created_at TEXT,claimed_at TEXT)`);
 sql.prepare('INSERT INTO song_free_spin_claims VALUES (?,?,?,?)').run('private-used-token','s1',new Date(now).toISOString(),new Date(now).toISOString());
 const logs=[{id:'existing-free-id',song:songs[0].t,artist:songs[0].a,outcome:'FREE',ts:now,name:'Guest'},{id:'duplicate-log',song:songs[0].t,artist:songs[0].a,outcome:'FREE',ts:now+1}];
 globalThis.fetch=async url=>Response.json({record:url.endsWith('/songs')?settings({smsRequestsEnabled:false}):{requests:logs}});
 try{
  const feed=await buildGigFeed({PAYMENT_DB:db},now+1000);assert.equal(feed.requests.filter(r=>r.verified).length,1);
  const event=feed.requests.find(r=>r.verified);assert.equal(event.id,'existing-free-id');assert.ok(event.deliveryID.startsWith('free:'));assert.ok(!JSON.stringify(feed).includes('private-used-token'));
  const repeat=await buildGigFeed({PAYMENT_DB:db},now+1000);assert.equal(repeat.requests.find(r=>r.verified).deliveryID,event.deliveryID);
 }finally{globalThis.fetch=original;sql.close()}
});
test('real existing spin implementation gives nine first-device BOGOs, tenth FREE, then PAID; four verified performance payments unlock one free reward',async()=>{
 const {sql,db}=database();const original=globalThis.fetch;globalThis.fetch=async()=>Response.json({record:settings()});
 const cycle='gig-cycle',device=()=>crypto.randomUUID();
 const request=(phone,id=crypto.randomUUID())=>new Request('https://rickparma.com/api/song-spin',{method:'POST',body:JSON.stringify({deviceId:phone,requestId:id,songId:'s1'})});
 try{
  const phones=[];for(let i=0;i<11;i++){const phone=device();phones.push(phone);const r=await spin({request:request(phone),env:{PAYMENT_DB:db}});assert.equal(r.status,200);const d=await r.json();assert.equal(d.outcome,i<9?'BOGO':i===9?'FREE':'PAID')}
  const phone=phones[0];assert.equal((await (await spin({request:request(phone),env:{PAYMENT_DB:db}})).json()).outcome,'PAID');
  for(let i=0;i<4;i++)insert(sql,{id:'earned-'+i,metadata:{spinDeviceId:phone,spinCycleId:cycle,songRequestId:i===0?'s1,s2':'s1'}});
  insert(sql,{id:'not-counted-open',status:'OPEN',metadata:{spinDeviceId:phone,spinCycleId:cycle}});
  insert(sql,{id:'not-counted-dj',metadata:{requestType:'dj',spinDeviceId:phone,spinCycleId:cycle}});
  const key=crypto.randomUUID();const reward=await (await spin({request:request(phone,key),env:{PAYMENT_DB:db}})).json();assert.equal(reward.outcome,'FREE');
  const repeat=await (await spin({request:request(phone,key),env:{PAYMENT_DB:db}})).json();assert.equal(repeat.token,reward.token);
  assert.equal((await (await spin({request:request(phone),env:{PAYMENT_DB:db}})).json()).outcome,'PAID');
  globalThis.fetch=async()=>Response.json({record:settings({songRequestLive:false})});assert.equal((await spin({request:request(device()),env:{PAYMENT_DB:db}})).status,403);
 }finally{globalThis.fetch=original;sql.close()}
});

test('large legacy catalog matching stays linear while preserving verified paid and BOGO versions',async()=>{
 const {sql,db}=database(),originalFetch=globalThis.fetch,originalNormalize=String.prototype.normalize;
 const catalog=Array.from({length:300},(_,i)=>({id:'s'+i,t:'Original catalog choice '+i,a:'Fixture artist '+i}));
 for(let i=0;i<500;i++){
  const first=catalog[299-i%100],second=catalog[i%100];
  insert(sql,{id:'load-'+i,metadata:{song:first.t+' - '+first.a+(i%3===0?' + BOGO: '+second.t+' - '+second.a:'')},payment:'fixture-payment-'+i});
 }
 globalThis.fetch=async url=>Response.json({record:url.endsWith('/songs')?settings({songs:catalog}):{requests:[]}});
 let normalizationCalls=0;String.prototype.normalize=function(...args){normalizationCalls++;return originalNormalize.apply(this,args)};
 const start=performance.now();
 try{
  const feed=await buildGigFeed({PAYMENT_DB:db},Date.parse('2026-12-28T00:00:00Z'));
  assert.equal(feed.requests.length,500);assert.equal(feed.catalog.length,300);assert.equal(feed.limited,true);
  for(const event of feed.requests){const i=Number(event.id.slice('rload-'.length));assert.equal(event.verified,true);assert.equal(event.songs[0].catalogID,'s'+(299-i%100));if(i%3===0)assert.equal(event.songs[1].catalogID,'s'+(i%100))}
  assert.ok(normalizationCalls<3000,'Catalog normalization must not repeat for every candidate of every request');
  console.log('GIG FEED LOAD BENCHMARK',JSON.stringify({catalog:300,requests:500,normalizationCalls,milliseconds:performance.now()-start}));
 }finally{String.prototype.normalize=originalNormalize;globalThis.fetch=originalFetch;sql.close()}
});


test('exact live BOGO and paid DJ retain IDs; only existing log membership is active; labels never verify payments',async()=>{
 const {sql,db}=database(),original=globalThis.fetch;
 const id='e6fd2cb5-3590-498d-ba81-804b71635d61',time=new Date(1798513932314).toISOString();
 const catalog=[{id:'s34',t:'Bust a Move',a:'Young MC'},{id:'s1',t:'24K Magic',a:'Bruno Mars'}];
 insert(sql,{id,time,metadata:{requestType:'performance',songRequestId:'s34,s1',song:'Bust a Move - Young MC + BOGO: 24K Magic - Bruno Mars'}});
 insert(sql,{id:'historical-paid',time});
 insert(sql,{id:'live-dj',time,metadata:{requestType:'dj',djSong:'Guest DJ choice',djArtist:'Guest artist'}});
 insert(sql,{id:'unverified-live',time,provider:null,payment:null});
 const live=[{id:'r'+id,outcome:'PAID',song:'Bust a Move - Young MC + BOGO: 24K Magic - Bruno Mars',name:'',ts:1798513932314},{id:'rlive-dj',outcome:'PAID'},{id:'runverified-live',outcome:'PAID'}];
 const methods=[];globalThis.fetch=async(url,options={})=>{methods.push(options.method||'GET');return Response.json({record:url.endsWith('/songs')?settings({songs:catalog,songRequestLive:false}):{requests:live}})};
 try {
  const feed=await buildGigFeed({PAYMENT_DB:db},1798513933314);
  const bogo=feed.requests.find(r=>r.id==='r'+id);assert.equal(bogo.deliveryID,'paid:'+id);assert.equal(bogo.active,true);assert.equal(bogo.verified,true);assert.equal(bogo.status,'PAID');assert.equal(bogo.kind,'BOGO');
  assert.deepEqual(bogo.songs,[{catalogID:'s34',title:'Bust a Move',artist:'Young MC'},{catalogID:'s1',title:'24K Magic',artist:'Bruno Mars'}]);
  assert.equal(feed.requests.find(r=>r.id==='rhistorical-paid').active,false);
  assert.equal(feed.requests.find(r=>r.id==='rlive-dj').active,true);assert.equal(feed.requests.find(r=>r.id==='rlive-dj').requestType,'dj');
  const fake=feed.requests.find(r=>r.id==='runverified-live');assert.equal(fake.active,true);assert.equal(fake.verified,false);assert.equal(fake.status,'UNVERIFIED');
  const again=await buildGigFeed({PAYMENT_DB:db},1798513933314);assert.equal(again.requests.find(r=>r.id===bogo.id).deliveryID,bogo.deliveryID);assert.ok(methods.every(m=>m==='GET'));
 }finally{globalThis.fetch=original;sql.close()}
});
