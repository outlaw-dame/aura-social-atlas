/** Browser module only; no token, content, or owner history retained.
 * Session observation owns this fence, not delayed React index effects. */
let owner:string|null=null;
let epoch=0;
export function setSemanticSessionOwner(next:string|null){
  if(owner!==next){owner=next;epoch++;}
}
export function semanticSessionEpoch(uid:string):number|null{
  return owner===uid?epoch:null;
}
export function semanticSessionCurrent(uid:string,expected:number):boolean{
  return owner===uid&&epoch===expected;
}
