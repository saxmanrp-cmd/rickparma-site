import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {digest,issueReaderCode,exchangeReaderCode,isGigReader,revokeReader} from '../lib/gig-reader-session.js';
import {isPayHubAdmin,base64url,digest as payDigest,decode64} from '../functions/api/admin/passkey.js';
import {onRequestPost as authorize} from '../functions/api/admin/gig-connect.js';
import {onRequestPost as exchange,onRequestDelete as disconnect} from '../functions/api/gig-session.js';
import {onRequestGet as feed} from '../functions/api/admin/gig-requests.js';
function database(){const sql=new DatabaseSync(':memory:');return {sql,db:{prepare(query){const s=sql.prepare(query);const statement=(args=[])=>({async first(){return s.get(...args)},async all(){return {results:s.all(...args)}},async run(){return s.run(...args)}});return {...statement(),bind(...args){return statement(args)}}}}}}
const base='https://rickparma.com';const verifier='v'.repeat(43);
const post=(path,body,headers={})=>new Request(base+path,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)});
test('browser authorization requires existing Pay Hub authentication and same origin before any writes',async()=>{
 const {sql,db}=database(),env={PAYMENT_DB:db,ADMIN_API_KEY:'fixture-key'},challenge=await digest(verifier);
 assert.equal((await authorize({env,request:post('/api/admin/gig-connect',{challenge},{origin:base})})).status,401);
 assert.equal((await authorize({env,request:post('/api/admin/gig-connect',{challenge},{authorization:'Bearer fixture-key',origin:'https://other.example'})})).status,403);
 assert.equal((await authorize({env,request:post('/api/admin/gig-connect',{challenge},{authorization:'Bearer fixture-key'})})).status,403);
 assert.equal(sql.prepare('SELECT count(*) AS n FROM sqlite_master').get().n,0);
 const response=await authorize({env,request:post('/api/admin/gig-connect',{challenge},{authorization:'Bearer fixture-key',origin:base})});
 assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');assert.match((await response.json()).code,/^[A-Za-z0-9_-]{43}$/);sql.close();
});
test('existing passkey session cookie authorizes a device without exposing or copying the session cookie',async()=>{
 const {sql,db}=database();sql.exec('CREATE TABLE payhub_sessions (token_hash TEXT PRIMARY KEY,credential_id TEXT,expires_at INTEGER)');
 const cookieToken=base64url(crypto.getRandomValues(new Uint8Array(32))),hash=base64url(await payDigest(decode64(cookieToken)));
 sql.prepare('INSERT INTO payhub_sessions VALUES (?,?,?)').run(hash,'fixture-passkey',Date.now()+10000);
 const result=await authorize({env:{PAYMENT_DB:db},request:post('/api/admin/gig-connect',{challenge:await digest(verifier)},{origin:base,cookie:'__Host-payhub_session='+cookieToken})});
 assert.equal(result.status,200);assert.ok(!(await result.text()).includes(cookieToken));sql.close();
});
test('standard S256 exchange is verifier-bound, one-use, hashed at rest, read-only, expiring and revocable',async()=>{
 const {sql,db}=database(),now=Date.now(),env={PAYMENT_DB:db,ADMIN_API_KEY:'fixture-key'};
 const {code}=await issueReaderCode(db,await digest(verifier),now);
 assert.equal(sql.prepare('SELECT code_hash FROM gig_reader_codes').get().code_hash,await digest(code));
 assert.equal(await exchangeReaderCode(db,code,'wrong'.padEnd(43,'w'),now),null);
 const value=await exchangeReaderCode(db,code,verifier,now);assert.equal(value.scope,'gig-requests:read');assert.match(value.token,/^gigr_[A-Za-z0-9_-]{43}$/);
 assert.equal(await exchangeReaderCode(db,code,verifier,now),null);
 assert.equal(sql.prepare('SELECT token_hash FROM gig_reader_sessions').get().token_hash,await digest(value.token));
 const request=new Request(base+'/api/admin/gig-requests',{headers:{authorization:'Bearer '+value.token}});
 assert.equal(await isGigReader(request,env,now),true);assert.equal(await isPayHubAdmin(request,env),false);
 assert.equal(await isGigReader(request,env,value.expiresAt),false);
 await revokeReader(request,env);assert.equal(await isGigReader(request,env,now),false);
 const expired=await issueReaderCode(db,await digest(verifier),now);assert.equal(await exchangeReaderCode(db,expired.code,verifier,now+180000),null);
 assert.deepEqual(sql.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(v=>v.name),['gig_reader_codes','gig_reader_sessions']);sql.close();
});
test('native endpoints reject cross-site exchange, enforce one-use exchange, and revoke only the given reader',async()=>{
 const {sql,db}=database(),env={PAYMENT_DB:db};const {code}=await issueReaderCode(db,await digest(verifier));
 assert.equal((await exchange({env,request:post('/api/gig-session',{code,verifier},{origin:'https://other.example'})})).status,403);
 const result=await exchange({env,request:post('/api/gig-session',{code,verifier})});assert.equal(result.status,200);const {token}=await result.json();
 assert.equal((await exchange({env,request:post('/api/gig-session',{code,verifier})})).status,401);
 assert.equal((await disconnect({env,request:new Request(base+'/api/gig-session',{method:'DELETE',headers:{authorization:'Bearer '+token}})})).status,200);
 assert.equal(await isGigReader(new Request(base,{headers:{authorization:'Bearer '+token}}),env),false);sql.close();
});
test('read-only reader accesses the actual feed but remains unauthorized for Pay Hub administration',async()=>{
 const {sql,db}=database(),env={PAYMENT_DB:db};sql.exec('CREATE TABLE payment_intents(id TEXT,type TEXT,status TEXT,metadata_json TEXT,description TEXT,customer_name TEXT,created_at TEXT,paid_at TEXT,provider TEXT,provider_payment_id TEXT,fulfillment_status TEXT)');
 const code=await issueReaderCode(db,await digest(verifier)),session=await exchangeReaderCode(db,code.code,verifier);
 const request=new Request(base+'/api/admin/gig-requests',{headers:{authorization:'Bearer '+session.token}});const original=globalThis.fetch;
 globalThis.fetch=async url=>Response.json({record:url.endsWith('/songs')?{songs:[{id:'fixture',t:'Original fixture',a:'Fixture artist'}]}:{requests:[]}});
 try{const result=await feed({env,request});assert.equal(result.status,200);assert.equal((await result.json()).catalog[0].id,'fixture');assert.equal(await isPayHubAdmin(request,env),false)}finally{globalThis.fetch=original;sql.close()}
});
test('browser reuses the existing passkey flow and returns only a code and state to a fixed app callback',async()=>{
 const source=readFileSync(new URL('../gig-connect/connect.js',import.meta.url),'utf8');let clicked,callback,logins=0;
 const button={disabled:true,addEventListener(_,fn){clicked=fn}},status={};const state='s'.repeat(43),challenge='c'.repeat(43),code='x'.repeat(43);
 const location={href:base+'/gig-connect/?challenge='+challenge+'&state='+state,assign(url){callback=new URL(url)}};
 vm.runInNewContext(source,{URL,location,document:{getElementById:id=>id==='connect'?button:status},window:{PublicKeyCredential:{}},navigator:{credentials:{}},PayHubPasskeys:{session:async()=>false,login:async()=>{logins++}},fetch:async(url,options)=>{assert.equal(url,'/api/admin/gig-connect');assert.equal(options.credentials,'same-origin');assert.deepEqual(JSON.parse(options.body),{challenge});return Response.json({code})}});
 assert.equal(button.disabled,false);await clicked();assert.equal(logins,1);assert.equal(callback.protocol,'gigpersonal-auth:');assert.equal(callback.host,'payhub');assert.equal(callback.pathname,'/connected');assert.deepEqual([...callback.searchParams.keys()],['code','state']);assert.equal(callback.searchParams.get('state'),state);
});

test('a temporary reader-session database failure is retryable and does not falsely expire the sign-in',async()=>{
 const token='gigr_'+'t'.repeat(43),request=new Request(base+'/api/admin/gig-requests',{headers:{authorization:'Bearer '+token}});
 const broken={PAYMENT_DB:{prepare(){throw new Error('fixture temporary store failure')}}};
 await assert.rejects(()=>isGigReader(request,broken));
 const original=console.error;console.error=()=>{};
 try{
  const response=await feed({env:broken,request});assert.equal(response.status,503);assert.equal(response.headers.get('cache-control'),'no-store');
  assert.ok(!(await response.text()).includes(token));
  const unavailable=await feed({env:{},request});assert.equal(unavailable.status,503);
 }finally{console.error=original}
 const {sql,db}=database();const code=await issueReaderCode(db,await digest(verifier));
 const session=await exchangeReaderCode(db,code.code,verifier);
 assert.equal(await isGigReader(new Request(base,{headers:{authorization:'Bearer '+session.token}}),{PAYMENT_DB:db}),true);
 const expired=new Request(base+'/api/admin/gig-requests',{headers:{authorization:'Bearer '+token}});
 assert.equal((await feed({env:{PAYMENT_DB:db},request:expired})).status,401);sql.close();
});
