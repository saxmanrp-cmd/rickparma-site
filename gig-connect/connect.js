(()=>{
 'use strict';
 const button=document.getElementById('connect'),status=document.getElementById('status');
 const params=new URL(location.href).searchParams,challenge=params.get('challenge')||'',state=params.get('state')||'';
 if(!/^[A-Za-z0-9_-]{43}$/.test(challenge)||!/^[A-Za-z0-9_-]{43}$/.test(state)){status.textContent='Start this connection from the Song Requests screen in GIG Personal.';return}
 if(!window.PublicKeyCredential||!navigator.credentials){status.textContent='Passkeys are unavailable in this browser. Open this connection in Safari.';return}
 button.disabled=false;status.textContent='Your passkey stays with Pay Hub. No admin key needs to be copied.';
 button.addEventListener('click',async()=>{
  button.disabled=true;status.textContent='Waiting for Pay Hub sign-in…';
  try{
   if(!await PayHubPasskeys.session())await PayHubPasskeys.login();
   const response=await fetch('/api/admin/gig-connect',{method:'POST',credentials:'same-origin',cache:'no-store',headers:{'content-type':'application/json'},body:JSON.stringify({challenge})});
   const result=await response.json();if(!response.ok||!/^[A-Za-z0-9_-]{43}$/.test(result.code||''))throw new Error('Could not connect this device. Try again.');
   status.textContent='Returning to GIG Personal…';
   const callback=new URL('gigpersonal-auth://payhub/connected');callback.searchParams.set('code',result.code);callback.searchParams.set('state',state);location.assign(callback.href);
  }catch(error){status.textContent=error.message||'Sign-in was cancelled. Try again.';button.disabled=false}
 });
})();
