import {isPayHubAdmin} from './passkey.js';
import {issueReaderCode,json,sameOrigin} from '../../../lib/gig-reader-session.js';
export async function onRequestPost({request,env}){
 if(!sameOrigin(request,true))return json({error:'Open this sign-in from GIG Personal.'},403);
 if(!await isPayHubAdmin(request,env))return json({error:'Sign in to Pay Hub first.'},401);
 try{const body=await request.json();return json(await issueReaderCode(env.PAYMENT_DB,body.challenge))}
 catch{return json({error:'Could not authorize this GIG connection. Please try again.'},400)}
}
