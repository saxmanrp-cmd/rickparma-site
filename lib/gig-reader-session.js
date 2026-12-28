// A read-only GIG device session, authorized by the existing Pay Hub sign-in.
const ORIGIN='https://rickparma.com';
const CODE_MS=3*60*1000,SESSION_MS=30*24*60*60*1000;
export const encoded=bytes=>btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
export const digest=async value=>encoded(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)));
const random=()=>encoded(crypto.getRandomValues(new Uint8Array(32)));
export function json(body,status=200){return Response.json(body,{status,headers:{'cache-control':'no-store','referrer-policy':'no-referrer'}})}
export function sameOrigin(request,required=false){const supplied=request.headers.get('origin');return new URL(request.url).origin===ORIGIN && (required?supplied===ORIGIN:!supplied||supplied===ORIGIN)}
async function setup(db){
 await db.prepare(`CREATE TABLE IF NOT EXISTS gig_reader_codes (code_hash TEXT PRIMARY KEY, challenge TEXT NOT NULL, expires_at INTEGER NOT NULL)`).run();
 await db.prepare(`CREATE TABLE IF NOT EXISTS gig_reader_sessions (token_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`).run();
}
export async function issueReaderCode(db,challenge,now=Date.now()){
 if(!/^[A-Za-z0-9_-]{43}$/.test(challenge||''))throw new Error('Invalid connection request.');
 await setup(db);await db.prepare('DELETE FROM gig_reader_codes WHERE expires_at <= ?').bind(now).run();
 await db.prepare('DELETE FROM gig_reader_sessions WHERE expires_at <= ?').bind(now).run();
 const code=random();await db.prepare('INSERT INTO gig_reader_codes (code_hash,challenge,expires_at) VALUES (?,?,?)').bind(await digest(code),challenge,now+CODE_MS).run();
 return {code,expiresIn:CODE_MS/1000};
}
export async function exchangeReaderCode(db,code,verifier,now=Date.now()){
 if(!/^[A-Za-z0-9_-]{43}$/.test(code||'') || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier||''))return null;
 const hash=await digest(code),challenge=await digest(verifier);
 const claimed=await db.prepare('DELETE FROM gig_reader_codes WHERE code_hash = ? AND challenge = ? AND expires_at > ? RETURNING code_hash').bind(hash,challenge,now).first();
 if(!claimed)return null;
 const token='gigr_'+random(),expiresAt=now+SESSION_MS;
 await db.prepare('INSERT INTO gig_reader_sessions (token_hash,created_at,expires_at) VALUES (?,?,?)').bind(await digest(token),now,expiresAt).run();
 return {token,expiresAt,scope:'gig-requests:read'};
}
export async function isGigReader(request,env,now=Date.now()){
 const token=(request.headers.get('authorization')||'').replace(/^Bearer /,'');
 if(!/^gigr_[A-Za-z0-9_-]{43}$/.test(token))return false;
 if(!env.PAYMENT_DB)throw new Error('GIG session store unavailable');
 return Boolean(await env.PAYMENT_DB.prepare('SELECT 1 FROM gig_reader_sessions WHERE token_hash = ? AND expires_at > ?').bind(await digest(token),now).first());
}
export async function revokeReader(request,env){
 const token=(request.headers.get('authorization')||'').replace(/^Bearer /,'');
 if(!/^gigr_[A-Za-z0-9_-]{43}$/.test(token))return;
 await env.PAYMENT_DB.prepare('DELETE FROM gig_reader_sessions WHERE token_hash = ?').bind(await digest(token)).run();
}
