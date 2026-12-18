import {explore} from "./explorer.js";

function fromProjection(session) {
  const source=session.projection();
  const config=session.options;
  const {owner,level}=config.storage;
  const name=source.fields.find(item=>Number(item.field_id)===level)?.name;
  const object=source.entities.find(entry=>String(entry.id)===String(owner));
  return {config,projection:source,fields:source.fields,entities:source.entities,
    links:source.links||source.relations,layers:source.layers,application:source.application,
    revision:session.revision(),level:object?.fields?.[name]??config.initialPlane};
}

export async function mount(session) {
  const data=fromProjection(session);
  const play=session.mode==="play";
  const storage=data.config.storage;
  const allowedModes=session.options.controls;
  const workload=session.workload(),transactions=session.workload();
  let app;
  const origin=()=>String(session.revision());
  Object.assign(data,{
    play,exit:session.close,roles:session.roles,
    workload,transactions,
    sample:(query,signal)=>workload.sample(query,signal,"interactive"),
    async act(values) {
      const revision=await session.act(storage.rule,values);
      Object.assign(data,fromProjection(session));
      return revision;
    },
    async save(entries,level,id) {
      const properties=level===data.level?[]:[{entity:storage.owner,field:storage.level,before:data.level,value:level}];
      const receipt=await session.save({entity:storage.owner,field:storage.field,entries,properties},id);
      data.level=level;
      return receipt;
    }
  });
  try {
    app=await explore(session.root,data,session.signal);
    session.signal.throwIfAborted();
    if (allowedModes) app.applyControls(allowedModes);
  } catch (error) {
    app?.close();
    workload.release();transactions.release();
    throw error;
  }
  session.events.addEventListener("change",()=>{
    if (String(data.revision)===origin() || app.saving) return;
    Object.assign(data,fromProjection(session));
    app.synchronize();
  },{signal:session.signal});
  return {
    busy:()=>app.saving,
    canLeave:()=>!app.dirty || window.confirm("还有未保存的改动，确定放弃并返回工作台？"),
    dispose:()=>app.close()
  };
}
