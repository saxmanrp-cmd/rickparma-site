import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {sendFreeSongAlert} from '../functions/api/[[path]].js';
import {buildGigFeed,onRequestGet} from '../functions/api/admin/gig-requests.js';
const safety=fs.readFileSync(new URL('../song-request/request-safety.js',import.meta.url),'utf8');
const song={id:'s1',t:'Original evening song',a:'Demo artist'};
function database(){
 const sql=new DatabaseSync(':memory:');
 sql.exec(`CREATE TABLE payment_intents(id TEXT,type TEXT,status TEXT,metadata_json TEXT,description TEXT,customer_name TEXT,created_at TEXT,paid_at TEXT,provider TEXT,provider_payment_id TEXT,fulfillment_status TEXT);
 CREATE TABLE song_free_spin_claims(token TEXT PRIMARY KEY,song_id TEXT,created_at TEXT,claimed_at TEXT);`);
 sql.prepare('INSERT INTO song_free_spin_claims VALUES (?,?,?,NULL)').run('fixture-free-token',song.id,new Date().toISOString());
 const db={prepare(q){const prepare=(args=[])=>({async first(){return sql.prepare(q).get(...args)},async all(){return {results:sql.prepare(q).all(...args)}},async run(){const r=sql.prepare(q).run(...args);return {meta:{changes:r.changes}}}});return {...prepare(),bind(...args){return prepare(args)}}}};
 return {sql,db};
}
function guest({muted,fetch,log}){
 const storage=new Map();const button={dataset:{},style:{},setAttribute(){},removeAttribute(){}};
 const ctx=vm.createContext({URL,URLSearchParams,crypto,Date,Math:Object.create(Math),console:{error(){}},
  songs:[song],smsRequestsEnabled:!muted,spinCycleId:'fixture-cycle',fetch,
  localStorage:{getItem(k){return storage.get(k)||null},setItem(k,v){storage.set(k,String(v))},removeItem(k){storage.delete(k)}},
  document:{addEventListener(){},getElementById(id){return id==='reqName'?{value:'Fixture guest'}:id==='requestBackHome'?{}:null}},
  window:{spinWheel(){}},async markRequested(){},async logSongRequest(entry){log.push(entry)}
 });
 vm.runInContext(safety,ctx);
 return {button,storage,async send(){await ctx.window.spinWheel(song.id,5);return ctx.window.prepareSend(button,song.id,'FREE')},async sendAgain(){return ctx.window.prepareSend(button,song.id,'FREE')}};
}
for(const muted of [true,false])test(`actual guest → server claim → protected GIG feed, texts ${muted?'muted':'enabled'}, replay sends no duplicate`,async()=>{
 const {sql,db}=database();const prior=globalThis.fetch;const log=[];let sms=0,claims=0;
 const settings={songs:[song],songRequestLive:true,performanceModeEnabled:true,djModeEnabled:true,smsRequestsEnabled:!muted,prices:{general:7,dj:12},spinCycleId:'fixture-cycle'};
 const env={PAYMENT_DB:db,ADMIN_API_KEY:'fixture-admin',SMS_BLAST_ADMIN_TOKEN:'fixture-sms',TIP_NOTIFICATION_PHONE:'+12025550123'};
 globalThis.fetch=async(url,options={})=>{
  if(url.endsWith('/songs'))return Response.json({record:settings});
  if(url.endsWith('/song-requests-log'))return Response.json({record:{requests:log}});
  if(url.includes('sms-blast.')&&options.method==='POST'){sms++;return Response.json({ok:true})}
  throw new Error('Unexpected external call '+url);
 };
 const browser=guest({muted,log,async fetch(url,options){
  if(url==='/api/song-spin')return Response.json({outcome:'FREE',token:'fixture-free-token',cycleId:'fixture-cycle'});
  assert.equal(url,'/api/song-free-alert');claims++;
  return sendFreeSongAlert(new Request('https://rickparma.com'+url,{method:'POST',body:options.body}),env);
 }});
 try{
  await browser.send();await browser.sendAgain();
  assert.equal(claims,1);assert.equal(log.length,1);assert.equal(sms,muted?0:1);
  assert.ok(sql.prepare('SELECT claimed_at FROM song_free_spin_claims').get().claimed_at);
  const response=await onRequestGet({request:new Request('https://rickparma.com/api/admin/gig-requests',{headers:{Authorization:'Bearer fixture-admin'}}),env});
  assert.equal(response.status,200);const feed=await response.json();const free=feed.requests.filter(r=>r.verified);
  assert.equal(free.length,1);assert.equal(free[0].id,log[0].id);assert.equal(free[0].songs[0].catalogID,song.id);
  assert.equal(free[0].status,'FREE');assert.ok(!JSON.stringify(feed).includes('fixture-free-token'));
  const replay=await sendFreeSongAlert(new Request('https://rickparma.com/api/song-free-alert',{method:'POST',body:JSON.stringify({token:'fixture-free-token',songId:song.id})}),env);
  assert.equal(replay.status,409);assert.equal(sms,muted?0:1);
  assert.equal((await buildGigFeed(env)).requests.filter(r=>r.verified).length,1);
 }finally{globalThis.fetch=prior;sql.close()}
});
test('muted guest still checks acceptance and never logs or locks a rejected request',async()=>{
 const log=[];let calls=0;
 const browser=guest({muted:true,log,async fetch(url){
  if(url==='/api/song-spin')return Response.json({outcome:'FREE',token:'fixture-free-token',cycleId:'fixture-cycle'});
  assert.equal(url,'/api/song-free-alert');calls++;return Response.json({error:'Expired'},409);
 }});
 await browser.send();assert.equal(calls,1);assert.equal(log.length,0);assert.equal(browser.storage.get('rp_song_submit_s1'),undefined);
 assert.equal(browser.button.dataset.requestSubmitting,'0');
});
test('master off rejects FREE acceptance without consuming claim or sending an alert',async()=>{
 const {sql,db}=database();const prior=globalThis.fetch;
 globalThis.fetch=async()=>Response.json({record:{songs:[song],songRequestLive:false}});
 try{
  const response=await sendFreeSongAlert(new Request('https://rickparma.com/api/song-free-alert',{method:'POST',body:JSON.stringify({token:'fixture-free-token',songId:song.id})}),{PAYMENT_DB:db});
  assert.equal(response.status,409);assert.equal(sql.prepare('SELECT claimed_at FROM song_free_spin_claims').get().claimed_at,null);
 }finally{globalThis.fetch=prior;sql.close()}
});
