import {useSyncExternalStore} from 'react';
import type {SpotlightOrder} from '@/lib/semantic/spotlight-order';
const EVENT='atlas-spotlight-order';
const key=(owner:string)=>'atlas-spotlight-order:'+owner;
function read(owner:string|undefined):SpotlightOrder{
  if(!owner)return 'default';
  try{const v=localStorage.getItem(key(owner));return v==='recent'||v==='diverse'?v:'default';}catch{return 'default';}
}
function subscribe(l:()=>void){window.addEventListener(EVENT,l);window.addEventListener('storage',l);return()=>{window.removeEventListener(EVENT,l);window.removeEventListener('storage',l);};}
export function useSpotlightOrder(owner:string|undefined){
  const order=useSyncExternalStore(subscribe,()=>read(owner),()=>'default' as SpotlightOrder);
  const setOrder=(v:SpotlightOrder)=>{
    if(!owner||!['default','recent','diverse'].includes(v))return;
    try{if(v==='default')localStorage.removeItem(key(owner));else localStorage.setItem(key(owner),v);}catch{return;}
    window.dispatchEvent(new Event(EVENT));
  };
  return {order,setOrder};
}
