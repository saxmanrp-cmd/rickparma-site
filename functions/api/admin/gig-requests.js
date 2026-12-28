import { isPayHubAdmin } from './passkey.js';
import { isGigReader } from '../../../lib/gig-reader-session.js';
const PROXY='https://rickparma-jsonbin-proxy.saxmanrp.workers.dev';
const text=(v,max=300)=>String(v??'').trim().slice(0,max);
const normalize=v=>text(v).normalize('NFKD').toLowerCase().replace(/\s+/g,' ');
const parse=v=>{try{return JSON.parse(v||'{}')}catch{return {}}};
function json(body,status=200){return Response.json(body,{status,headers:{'cache-control':'no-store'}})}
async function proxy(path){const r=await fetch(PROXY+path,{cache:'no-store'});if(!r.ok)throw new Error('Song Manager is unavailable');return (await r.json()).record||{}}
function songsFor(row,catalog){
  const m=parse(row.metadata_json);
  if(m.requestType==='dj')return [{catalogID:null,title:text(m.djSong||row.description),artist:text(m.djArtist)}];
  const ids=text(m.songRequestId,500).split(',').filter(Boolean);
  const labels=text(m.song||row.description,1000).split(/\s+\+\s+BOGO:\s+/i);
  return labels.slice(0,2).map((label,index)=>{
    const found=catalog.find(s=>String(s.id)===ids[index])||catalog.find(s=>normalize(`${s.t}${s.a?' - '+s.a:''}`)===normalize(label));
    return {catalogID:found?text(found.id,100):null,title:text(found?.t||label),artist:text(found?.a)};
  });
}
// Read-only projection of existing records: no counter, claim, payment or SMS writes.
export async function buildGigFeed(env,now=Date.now()){
  const [settings,log]=await Promise.all([proxy('/songs'),proxy('/song-requests-log')]);
  const catalog=Array.isArray(settings.songs)?settings.songs:[];
  const rows=await env.PAYMENT_DB.prepare(`SELECT id,status,metadata_json,description,customer_name,created_at,paid_at,provider,provider_payment_id,fulfillment_status
    FROM payment_intents WHERE type='song_request' ORDER BY created_at DESC LIMIT 500`).all();
  const events=(rows.results||[]).map(row=>{
    const m=parse(row.metadata_json),songs=songsFor(row,catalog);
    const verified=row.status==='PAID'&&['square','paypal'].includes(row.provider)&&Boolean(text(row.provider_payment_id));
    return {id:'r'+row.id,deliveryID:'paid:'+row.id,name:text(row.customer_name,100),requestType:m.requestType==='dj'?'dj':'performance',
      kind:songs.length>1?'BOGO':'PAID',status:row.status==='PAID'&&!verified?'UNVERIFIED':row.status,verified,
      songs,ts:Date.parse(row.paid_at||row.created_at)||0,requestURL:m.requestType==='dj'?text(m.requestLink,1000):'',
      fulfillmentStatus:text(row.fulfillment_status,40)};
  });
  let claims=[];
  const table=await env.PAYMENT_DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='song_free_spin_claims'").first();
  if(table){const r=await env.PAYMENT_DB.prepare('SELECT token,song_id,claimed_at FROM song_free_spin_claims WHERE claimed_at IS NOT NULL ORDER BY claimed_at DESC LIMIT 500').all();claims=r.results||[]}
  const used=new Set();
  const free=(Array.isArray(log.requests)?log.requests:[]).filter(r=>r.outcome==='FREE').sort((a,b)=>Number(a.ts)-Number(b.ts));
  for(const record of free){
    const song=catalog.find(s=>normalize(s.t)===normalize(record.song)&&(!text(record.artist)||normalize(s.a)===normalize(record.artist)));
    const ts=Number(record.ts)||0;
    const matches=song?claims.filter(c=>!used.has(c.token)&&String(c.song_id)===String(song.id)&&Math.abs(Date.parse(c.claimed_at)-ts)<300000):[];
    matches.sort((a,b)=>Math.abs(Date.parse(a.claimed_at)-ts)-Math.abs(Date.parse(b.claimed_at)-ts));
    const claim=matches[0];
    if(claim)used.add(claim.token);
    if(!text(record.id,150))continue;
    const digest=claim?new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(claim.token))):null;
    const deliveryID=claim?'free:'+Array.from(digest,b=>b.toString(16).padStart(2,'0')).join(''):'unverified:'+text(record.id,150);
    events.push({id:text(record.id,150),deliveryID,name:text(record.name,100),requestType:'performance',kind:'FREE',status:claim?'FREE':'UNVERIFIED',verified:Boolean(claim),
      songs:[{catalogID:song?text(song.id,100):null,title:text(song?.t||record.song),artist:text(song?.a||record.artist)}],ts,requestURL:'',fulfillmentStatus:''});
  }
  const clean=events.filter(e=>e.id&&e.ts>0&&e.ts<=now+60000);
  clean.sort((a,b)=>a.ts-b.ts||a.id.localeCompare(b.id));
  return {serverTime:now,settings:{songRequestLive:settings.songRequestLive!==false,performanceModeEnabled:settings.performanceModeEnabled!==false,
    djModeEnabled:settings.djModeEnabled===true,spinEnabled:settings.spinEnabled!==false,powerSongsAvailable:settings.powerSongsAvailable===true,
    dinnerMusicOnly:settings.dinnerMusicOnly===true,rnbSoulOnly:settings.rnbSoulOnly===true,fanCamLive:settings.fanCamLive!==false,
    smsRequestsEnabled:settings.smsRequestsEnabled!==false,spinCycleId:text(settings.spinCycleId||'legacy',100),
    performancePrice:Number(settings.prices?.general??5),djPrice:Number(settings.prices?.dj??settings.prices?.general??5)},
    requests:clean,catalog:catalog.map(s=>({id:text(s.id,100),title:text(s.t),artist:text(s.a),tags:Array.isArray(s.tags)?s.tags.map(t=>text(t,80)):[]})),
    limited:(rows.results||[]).length===500};
}
export async function onRequestGet({request,env}){
  if(!await isPayHubAdmin(request,env) && !await isGigReader(request,env))return json({error:'Sign in with your existing Pay Hub account.'},401);
  try{if(!env.PAYMENT_DB)throw new Error('Request records unavailable');return json(await buildGigFeed(env))}
  catch(error){console.error('GIG request feed unavailable',error?.message);return json({error:'Could not refresh Song Requests. Existing playback is unaffected.'},503)}
}
