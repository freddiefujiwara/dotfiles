// New transport discovery is explicit and authenticated by the caller. Scope
// is owner-provisioned, not a hash of a refreshable token or session.
const ID=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
export const validTransportScope=ID;
export function transportMode(mode,scope,generation=null){
 if(!ID(scope))return {ok:false,error:'transport scope unavailable'};
 if(!['frozen','unified'].includes(mode)||(mode==='unified'?!ID(generation):generation!==null))return {ok:false,error:'transport mode unavailable'};
 return {ok:true,mode,generation,scope};
}
