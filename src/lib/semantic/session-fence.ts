/** Browser module only; no token, content, or owner history retained.
 * Session observation owns this fence, not delayed React index effects. */
let owner:string|null=null;
let epoch=0;
let marker:string|null|undefined;
/** Parse only a local session discriminator from an already observed SDK
 * session. This is NOT JWT verification or an authorization decision. Never
 * retain the token, and a normal refresh of the same session is stable. */
export function semanticSessionMarker(uid:string,token:string):string|null{
  if(typeof token!=='string'||token.length>32768)return null;
  const parts=token.split('.');if(parts.length!==3||!parts[1]||!/^[A-Za-z0-9_-]+$/.test(parts[1]))return null;
  try{
    const payload=JSON.parse(atob(parts[1].replace(/-/g,'+').replace(/_/g,'/')));
    const id=payload?.session_id;
    return payload?.sub===uid&&typeof id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)?id.toLowerCase():null;
  }catch{return null;}
}
export function setSemanticSessionOwner(next:string|null,nextMarker?:string|null){
  // Explicit unknown marker is not proof of continuity. Legacy callers that
  // supply only the owner keep their existing owner-only behavior.
  if(owner!==next||marker!==nextMarker||(next!==null&&nextMarker===null)){owner=next;marker=nextMarker;epoch++;}
}
export function semanticSessionEpoch(uid:string):number|null{
  return owner===uid?epoch:null;
}
export function semanticSessionCurrent(uid:string,expected:number):boolean{
  return owner===uid&&epoch===expected;
}

/** Journal persistence requires an actual session discriminator in browser
 * auth observation. Undefined is reserved for owner-only fixture callers. */
export function semanticJournalSessionEpoch(uid:string):number|null{
  return owner===uid&&marker!==null?epoch:null;
}
