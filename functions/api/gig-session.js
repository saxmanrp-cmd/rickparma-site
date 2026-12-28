import {exchangeReaderCode,revokeReader,json,sameOrigin} from '../../lib/gig-reader-session.js';
export async function onRequestPost({request,env}){
 if(!sameOrigin(request))return json({error:'Invalid connection origin.'},403);
 try{const body=await request.json();const result=await exchangeReaderCode(env.PAYMENT_DB,body.code,body.verifier);return result?json(result):json({error:'Connection expired. Sign in again.'},401)}
 catch{return json({error:'Connection unavailable. Please sign in again.'},503)}
}
export async function onRequestDelete({request,env}){
 if(!sameOrigin(request))return json({error:'Invalid connection origin.'},403);
 try{await revokeReader(request,env);return json({ok:true})}catch{return json({error:'Could not revoke connection.'},503)}
}
