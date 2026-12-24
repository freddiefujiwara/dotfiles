// A durable outbox for existing history edits. The live board is independent.
export function createHistoryQueue({load,save,write,notify,hash,retry=1000,schedule=setTimeout}){
 let jobs=load(), running=false, timer=null;
 const pending=id=>jobs.filter(job=>job.entry.id===id).at(-1)?.entry;
 const entries=()=>[...new Map(jobs.map(job=>[job.entry.id,job.entry])).values()];
 const commit=next=>{save(next);jobs=next;};
 function accept(entry,expected,board){
  const current=pending(entry.id)??entry;
  const contentId=hash(board), previous=current.contentId??current.id;
  if(contentId===previous)return {ok:true,entry:current,pending:Boolean(pending(entry.id))};
  if(expected!==previous)return {ok:false,error:'history conflict'};
  const next={...current,contentId,board};
  // Keep the currently attempted write immutable; coalesce later frames
  // for the same history id, retaining their original compare-and-swap base.
  const index=jobs.findLastIndex((job,i)=>job.entry.id===entry.id&&i>0);
  if(index>=0){
   const buffered=jobs.slice();
   buffered[index]={...buffered[index],entry:next};
   commit(buffered);
  }else{
   if(jobs.length>=100)return {ok:false,error:'busy'};
   commit([...jobs,{expected:previous,entry:next}]);
  }
  notify(next.id,next,true);
  kick();
  return {ok:true,entry:next,pending:true};
 }
 function kick(){
  if(running||timer!==null||!jobs.length)return;
  timer=schedule(()=>{timer=null;void drain();},0);
 }
 async function drain(){
  if(running||!jobs.length)return;
  running=true;
  try{
   const job=jobs[0];
   const result=await write(job);
   if(result?.ok===true&&(result.entry?.id===job.entry.id)&&
      (result.entry.contentId??result.entry.id)===job.entry.contentId){
    commit(jobs.slice(1));
    if(!pending(job.entry.id))notify(job.entry.id,null,false);
   }else if(['history conflict','not found','forbidden','history update disabled'].includes(result?.error)){
    // Do not overwrite external edits or resurrect deleted records. Drop dependent
    // writes for this id and invalidate viewers so they fetch the authoritative copy.
    commit(jobs.filter(j=>j.entry.id!==job.entry.id));
    notify(job.entry.id,null,false,result.error);
   }else throw Error('history write unconfirmed');
  }catch{
   timer=schedule(()=>{timer=null;kick();},retry);
  }finally{running=false;kick();}
 }
 return {accept,pending,entries,kick};
}
