// New transport discovery is explicit and authenticated by the caller. Scope
// is owner-provisioned, not a hash of a refreshable token or session.
const ID=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
export const validTransportScope=ID;
export function transportMode(mode,scope,generation=null){
 if(!ID(scope))return {ok:false,error:'transport scope unavailable'};
 if(!['legacy','frozen','unified'].includes(mode)||(mode==='unified'?!ID(generation):generation!==null))return {ok:false,error:'transport mode unavailable'};
 return {ok:true,mode,generation,scope};
}

// The old service never creates/removes the operator fence. Any observed
// fence (including a malformed/unreadable marker) latches until process exit.
// A missing marker is legacy only if no explicit freeze was requested.
export function createLegacyWriteFence({configured,marker,lstat}){
 let latched=configured!==undefined;
 return ()=>{
  if(latched)return true;
  try{lstat(marker);latched=true;}
  catch(e){if(e?.code!=='ENOENT')latched=true;}
  return latched;
 };
}
