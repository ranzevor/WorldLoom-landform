import {Coverage,footprint,pyramid,span,extentX,key} from "./space.js";
import {BufferPool} from "./buffers.js";
import {Budget,Motion,level,CostQueue} from "./budget.js";
import {physical,strips,Residency,size,part,margin,origin,clamp,mod,decode,at,ceiling,runs} from "./cells.js";

const allParts=Array.from({length:(size/part)**2},(_,i)=>i);
export class Terrain {
  constructor(config,changes,workload,scene,onChange,onFailure) {
    this.width=config.width;
    this.limits=new Budget(config.memory);
    this.motion=new Motion();
    this.coverage=new Coverage();
    this.east=1;this.edition=0;
    this.changes=changes;
    this.layers=config.columns;
    this.workload=workload;
    this.scene=scene;
    this.onChange=onChange;
    this.onFailure=onFailure;
    this.cap=ceiling;
    this.dry=false;
    this.tiles=new Map();
    this.grids=new BufferPool(512*1024);
    this.cpuIdle=new CostQueue();
    this.gpuIdle=new CostQueue();
    this.speculative=new Residency();
    this.cpu=this.staged=this.sequence=this.previewBytes=this.reserved=0;
    this.slots=[];
    this.active=[];
    this.wanted=new Set();
    this.drawing=new Set();
    this.transition=new Set();
    this.waiting=new Map();
    this.coveredBy=new Map();
    this.pending=new Map();
    this.requests=new Map();
    this.uploads=new Map();
    this.predicted=new Map();
    this.tried=new Set();
    this.unavailable=new Set();
    this.step=1;
    this.distance=this.rest=0;
    this.failed=this.closed=this.running=false;
    scene.suspend=()=>this.pause(true);
    scene.failed=error=>this.fail(error);
    scene.gpuLimit=this.limits.gpu;
    scene.transferWindow=this.limits.uploadBytes;
    this.historyBytes=0;
    scene.rebuild=()=>this.resume();
  }

  activity() {
    clearTimeout(this.idleTimer);
    this.rest=0;
    if (this.running) this.idleTimer=setTimeout(()=>this.settle(1),1700);
  }

  settle(stage) {
    if (!this.running || this.closed) return;
    if (this.uploads.size || this.slots.some(s=>s.busy) ||
        [...this.pending.values()].some(w=>!w.prefetch)) return this.activity();
    this.rest=stage;
    this.forecast(null);
    this.compactDue=true;
    this.onChange();
    if (stage===1) {
      this.workload.idle();
      this.idleTimer=setTimeout(()=>this.settle(2),6400);
    } else this.workload.compact();
    this.workers();
    for (const slot of this.slots) if (!slot.busy) {
      slot.worker.postMessage({trim:true});
      slot.retained=0;
    }
    this.trim();
  }

  workers() {
    const count=this.rest===2?1:this.rest===1?Math.min(2,this.limits.workers):this.limits.workers;
    for (let i=this.slots.length-1;i>=0 && this.slots.length>count;--i)
      if (!this.slots[i].busy) this.retire(i);
    while (this.slots.length<count) this.addWorker();
  }

  retire(i) {
    const slot=this.slots[i];
    const tile=this.tiles.get(slot.id);
    if (tile && tile.inFlight===slot.ticket) tile.inFlight=null;
    slot.worker.onmessage=slot.worker.onerror=null;
    slot.worker.terminate();
    this.slots.splice(i,1);
  }

  addWorker() {
    const slot={worker:new Worker(new URL("./mesh.js",import.meta.url),{type:"module"}),busy:false,temporary:0,retained:0};
    slot.worker.onmessage=event=>{
      slot.busy=false;
      slot.temporary=0;
      const {id,ticket,error,patches,grid}=event.data;
      this.grids.give(grid.buffer);
      const tile=this.tiles.get(id);
      if (tile?.inFlight===ticket) tile.inFlight=null;
      if (tile?.ticket===ticket && this.wanted.has(id)) {
        if (error) return this.fail(Error(error));
        const elapsed=performance.now()-slot.started;
        tile.cost=tile.readCost+(tile.meshCost=tile.meshCost?tile.meshCost*.6+elapsed*.4:elapsed);
        let bytes=0;
        for (const patch of patches) {
          bytes+=patch.opaque.buffer.byteLength+patch.transparent.buffer.byteLength;
        }
        tile.geometryBytes=bytes;
        this.staged+=bytes;
        this.uploads.set(id,{patches,bytes,ticket});
        this.trim();
        this.onChange();
      } else this.recycle(patches);
      this.dispatch();
    };
    slot.worker.onerror=e=>{
      const i=this.slots.indexOf(slot);
      if (i<0) return;
      this.retire(i);
      this.fail(Error(e.message||"无法生成网格"));
    };
    this.slots.push(slot);
  }

  recycle(patches) {
    for (const p of patches||[]) {
      this.scene.pool.give(p.opaque.buffer);
      this.scene.pool.give(p.transparent.buffer);
    }
  }
  discard(id,unused=true) {
    const work=this.uploads.get(id);
    if (!work) return;
    this.staged-=work.bytes;
    this.uploads.delete(id);
    if (unused) {
      if (work.transaction && this.scene.ready) this.scene.store.cancel(work.transaction);
      this.recycle(work.patches);
    }
  }

  drain(now,frameMs) {
    if (!this.running || !this.scene.ready) return;
    const budget=this.limits,behind=this.scene.congested();
    this.scene.viewport();
    budget.observe(frameMs,behind);
    if (behind!==this.behind) {
      this.behind=behind;
      if (behind) this.forecast(null);
    }
    if (budget.update(now)) {
      this.scene.gpuLimit=budget.gpu;
      this.scene.transferWindow=budget.uploadBytes;
      this.workers();
      if (!budget.lookahead) this.forecast(null);
      this.sweep();
      this.trim();
      this.load();
    }
    // Texture commitments are admitted by Geometry before allocation.
    // Upload pacing is independent of the unavoidable drawing surface.
    const frame={remaining:behind?0:Math.floor(budget.uploadBytes),
      deadline:performance.now()+budget.uploadMs};
    if (this.uploads.size) this.trim(budget.uploadBytes);
    let changed=false;
    if (this.uploads.size) for (const {id} of this.active) {
      if (frame.remaining<16 || performance.now()>=frame.deadline) break;
      const work=this.uploads.get(id);
      if (!work) continue;
      const tile=this.tiles.get(id);
      if (!tile || tile.ticket!==work.ticket) {this.discard(id);continue;}
      if (!this.scene.upload(tile,work,frame)) break;
      this.discard(id,false);
      tile.built=work.ticket;
      tile.parts.clear();
      this.draw(id);
      changed=true;
    }
    if ((this.compactDue || (this.scene.store.streamBytes && this.scene.used+budget.uploadBytes<budget.gpu)) && frame.remaining>=16 && !this.uploads.size) {
      this.compactDue=false;
      changed=this.scene.compact(frame)||changed;
    }
    if (changed || this.scene.used>budget.gpu) this.trim();
    if (changed) this.onChange();
    if (!changed && this.scene.deferred) this.scene.seal();
    this.dispatch();
    if (!behind && !this.pending.size && this.active.some(t=>this.needed(t))) this.load();
  }

  draw(id) {
    if (this.drawing.has(id)) return;
    this.drawing.add(id);
    for (const previous of this.coveredBy.get(id)||[]) {
      const n=this.waiting.get(previous)-1;
      if (n) this.waiting.set(previous,n);
      else {
        this.waiting.delete(previous);
        this.transition.delete(previous);
        this.release(previous);
      }
    }
    this.coveredBy.delete(id);
  }

  // Maintain dependencies only when the visible footprint changes.
  bridge(previous) {
    this.waiting.clear();
    this.coveredBy.clear();
    this.transition.clear();
    for (const id of previous) {
      if (this.wanted.has(id)) continue;
      const old=this.tiles.get(id);
      if (!old || !this.scene.meshes.has(id)) continue;
      let n=0;
      for (const t of this.active) {
        if (this.drawing.has(t.id) || t.west>=old.west+extentX(old) || old.west>=t.west+extentX(t) ||
            t.north>=old.north+span(old) || old.north>=t.north+span(t)) continue;
        if (!this.coveredBy.has(t.id)) this.coveredBy.set(t.id,[]);
        this.coveredBy.get(t.id).push(id);
        ++n;
      }
      if (n) {
        this.waiting.set(id,n);
        this.transition.add(id);
      }
    }
  }

  release(id) {
    const tile=this.tiles.get(id);
    if (this.wanted.has(id) || this.transition.has(id) || !tile || tile.preview) return;
    this.cpuIdle.touch(tile,tile.slab.bytes/tile.slab.refs);
    const mesh=this.scene.meshes.get(id);
    if (mesh) this.gpuIdle.touch(tile,mesh.bytes);
  }

  claim(tile) {
    const {id,slab}=tile;
    this.cpuIdle.delete(id);
    this.gpuIdle.delete(id);
    if (tile.preview) {
      tile.preview=false;
      this.speculative.delete(id);
      if (!--slab.previews) this.previewBytes-=slab.bytes;
    }
  }

  forget(id) {
    const tile=this.tiles.get(id);
    if (!tile) return;
    this.discard(id);
    this.claim(tile);
    this.scene.drop(id);
    this.cpu-=tile.overlay?.bytes||0;
    if (!--tile.slab.refs) this.cpu-=tile.slab.bytes;
    this.tiles.delete(id);
  }

  occupancy(pools=true) {
    const pageExcess=Math.max(0,this.changes.bytes-this.limits.pages);
    let bytes=this.cpu+this.staged+this.reserved+this.scene.hostBytes+this.historyBytes+pageExcess;
    bytes+=this.tiles.size*768+this.active.length*256;
    for (const slot of this.slots) bytes+=slot.temporary+slot.retained+128*1024;
    if (pools) bytes+=this.grids.bytes+this.scene.pool.bytes+this.scene.shadowBytes;
    return bytes;
  }

  trim(extra=0) {
    const scale=this.rest===2 ? .23 :this.rest===1 ? .58 :1;
    const cap=this.limits.cpu*scale;
    const prediction=this.rest?0:this.limits.prediction;
    this.changes.resize(Math.floor(this.limits.pages*scale));
    const pending=this.scene.pendingBytes+this.scene.deferred+extra;
    const target=Math.max(0,this.limits.gpu-this.scene.frameBytes-pending)*scale;
    while (this.scene.demand-this.scene.frameBytes>target && this.gpuIdle.size) {
      const id=this.gpuIdle.take(),tile=this.tiles.get(id);
      this.scene.drop(id);
      tile.built=0;
      this.invalidate(tile);
    }
    while (this.speculative.size && (this.previewBytes>prediction || this.occupancy(false)>cap))
      this.forget(this.speculative.take());
    while (this.occupancy(false)>cap && this.cpuIdle.size) this.forget(this.cpuIdle.take());
    const spare=Math.max(0,cap-this.occupancy(false));
    this.grids.trim(this.rest?0:spare*.12);
    this.scene.pool.limit=this.rest?0:Math.min(this.limits.reuse,spare*.22);
    this.scene.trim(Math.max(0,Math.min(cap*.42,spare-this.grids.bytes)));
  }

  forecast(future) {
    const limit=this.behind || this.rest?0:this.limits.lookahead;
    let ahead=null;
    if (future && limit) {
      const dx=future.cx-this.x,dz=future.cz-this.z;
      const view=this.view;
      ahead=footprint(this.width,future.cx,future.cz,future.step,{
        eyeX:view.eyeX+dx,eyeZ:view.eyeZ+dz,pivotX:view.pivotX+dx,pivotZ:view.pivotZ+dz
      });
    }
    const id=ahead?ahead.id+"/"+limit:null;
    if (this.preview===id) return;
    this.preview=id;
    this.predicted.clear();
    this.tried.clear();
    if (ahead) {
      for (const item of pyramid(ahead)) {
        if (this.wanted.has(item.id)) continue;
        this.predicted.set(item.id,item);
        if (this.predicted.size>=limit) break;
      }
    }
    this.sweep();
    this.load();
  }

  focus(x,z,distance=this.distance,reset=false,pose=null) {
    if (this.closed) return;
    this.location={x,z,distance,pose};
    this.distance=distance;
    const base=level(this.width,distance);
    const view=footprint(this.width,x,z,base,pose);
    const {cx,cz,east}=view;
    this.east=east;
    const now=performance.now();
    if (!this.running) {
      try {this.scene.activate();}
      catch (error) {this.fail(error);return;}
      if (!this.scene.ready) return;
      this.running=true;
      this.limits.update(now,true);
      reset=true;
    }
    const last=this.lastInput;
    if (!last || reset || Math.abs(x-last.x)*east+Math.abs(z-last.z)+Math.abs(distance-last.distance)>base*.01) {
      const sleeping=this.rest;
      this.lastInput=this.location;
      this.activity();
      if (sleeping || reset) this.workers();
    }
    const far=Math.max(Math.abs(this.x-cx)*east,Math.abs(this.z-cz))>base*size*6;
    if (far || reset) this.motion.reset();
    const prediction=this.motion.predict(this.width,x,z,distance,base,now,east);
    if (!reset && view.id===this.view?.id) {
      if (prediction!==undefined) this.forecast(prediction);
      return;
    }
    const previous=new Set([...this.wanted,...this.transition]);
    this.x=cx;this.z=cz;this.step=base;this.view=view;
    this.active=pyramid(view);
    this.coverage.reset(this.active,base);
    this.wanted=new Set(this.active.map(t=>t.id));
    if (far || reset) {
      this.unavailable.clear();
      for (let i=this.slots.length-1;i>=0;i--) {
        const slot=this.slots[i];
        if (slot.busy && !this.wanted.has(slot.id)) this.retire(i);
      }
      this.workers();
    } else {
      for (const id of this.unavailable) if (!this.wanted.has(id)) this.unavailable.delete(id);
    }
    const held=new Set();
    this.drawing.clear();
    for (const desc of this.active) {
      const {id,west,north,stepX,pad}=desc;
      if (stepX===1) {
        desc.pages=this.changes.select(west-pad,north-pad,size+pad*2,size+pad*2);
        for (const page of desc.pages) held.add(page);
      }
      const tile=this.tiles.get(id);
      if (!tile) continue;
      this.claim(tile);
      if (!previous.has(id)) ++tile.visits;
      tile.awaitPages=stepX===1?[...desc.pages].some(page=>!this.changes.base.has(page)):!tile.overlay;
      if (!tile.awaitPages && tile.built && this.scene.meshes.has(id)) this.drawing.add(id);
      else if (!tile.parts.size && !tile.built) this.invalidate(tile);
    }
    this.changes.hold(held);
    this.bridge(far || reset?[]:previous);
    for (const id of previous) if (!this.wanted.has(id)) {
      this.discard(id);
      this.release(id);
    }
    this.preview=undefined;
    this.forecast(prediction);
    this.trim();
    this.dispatch();
    this.onChange();
  }

  sweep() {
    const missing=this.active.some(t=>this.needed(t));
    for (const [id,work] of this.pending) {
      if (work.items.some(t=>this.wanted.has(t.id))) {
        if (work.prefetch) this.workload.promote(work.controller.signal);
        work.prefetch=false;
        continue;
      }
      if (work.prefetch && !missing && work.items.some(t=>this.predicted.has(t.id))) continue;
      this.abort(id,work);
    }
  }

  unreserve(work) {
    this.reserved-=work.bytes;
    work.bytes=0;
  }

  finish(id,work) {
    this.unreserve(work);
    this.pending.delete(id);
    for (const item of work.items) if (this.requests.get(item.id)===id) this.requests.delete(item.id);
  }

  abort(id,work) {
    work.controller.abort();
    this.finish(id,work);
  }

  cancel() {
    for (const [id,work] of this.pending) this.abort(id,work);
  }

  pause(lost=false) {
    this.running=false;
    clearTimeout(this.idleTimer);
    this.workload.release();
    this.cancel();
    while (this.slots.length) this.retire(this.slots.length-1);
    this.uploads.clear();
    this.tiles.clear();
    this.cpuIdle.clear();
    this.gpuIdle.clear();
    this.speculative.clear();
    this.grids.trim();
    this.cpu=this.staged=this.reserved=this.previewBytes=0;
    this.behind=this.compactDue=false;
    this.changes.park();
    this.x=this.z=this.lastInput=this.view=undefined;
    this.coverage.reset([]);
    this.active=[];
    this.wanted.clear();
    this.drawing.clear();
    this.transition.clear();
    this.waiting.clear();
    this.coveredBy.clear();
    this.unavailable.clear();
    this.predicted.clear();
    this.tried.clear();
    this.motion.reset();
    if (!lost) this.scene.park();
  }

  resume() {
    if (!this.location || this.closed || this.running) return;
    const {x,z,distance}=this.location;
    this.failed=false;
    this.focus(x,z,distance,true,this.location.pose);
  }

  park() {
    this.pause();
    this.location=null;
  }

  reload(redraw=true) {
    const active=this.running;
    this.pause();
    this.changes.reset();
    if (!redraw) this.location=null;
    else if (active) this.resume();
  }

  fail(error) {
    this.failed=true;
    this.onFailure(error);
  }

  retry() {
    if (!this.location || this.closed) return;
    this.failed=false;
    this.unavailable.clear();
    if (!this.running) return this.resume();
    this.workers();
    const {x,z,distance}=this.location;
    this.focus(x,z,distance,true,this.location.pose);
  }

  needed(desc) {
    if (this.requests.has(desc.id) || this.unavailable.has(desc.id)) return false;
    const tile=this.tiles.get(desc.id);
    return !tile || tile.awaitPages;
  }

  // A rectangle can grow only through pending holes of the same resolution.
  // Already resident interior tiles never turn into fresh sampling requests.
  batch(first,candidates,prefetch) {
    const {step,stepX,pad}=first,side=step*size,wide=stepX*size;
    const pagesOnly=this.tiles.has(first.id);
    const maxWidth=Math.max(1,Math.floor((this.width/stepX-2*pad+1)/size));
    const cap=Math.min(maxWidth,prefetch || (!this.drawing.size && !this.pending.size)?2:step===1?6:7);
    const missing=new Map();
    for (const item of candidates) if (item.step===step && item.stepX===stepX &&
      this.tiles.has(item.id)===pagesOnly && this.needed(item) && (!prefetch || !this.tried.has(item.id))) {
      missing.set(item.id,item);
    }
    const lookup=(x,z)=>missing.get(key(first.west+x*wide,first.north+z*side,step,stepX));
    const items=[];
    let lo=0,hi=0,a=0,b=0,best=1;
    const rows=new Map();
    for (let z=1-cap;z<cap;z++) {
      if (!lookup(0,z)) continue;
      let l=0,r=0;
      while (l>1-cap && lookup(l-1,z)) l--;
      while (r<cap-1 && lookup(r+1,z)) r++;
      rows.set(z,[l,r]);
    }
    for (let top=0;top> -cap && rows.has(top);top--) {
      let l=1-cap,r=cap-1;
      for (let bottom=top;bottom<top+cap && rows.has(bottom);bottom++) {
        l=Math.max(l,rows.get(bottom)[0]);
        r=Math.min(r,rows.get(bottom)[1]);
        if (bottom<0) continue;
        const w=Math.min(cap,r-l+1),h=bottom-top+1;
        if (w*h<=best) continue;
        best=w*h;
        lo=clamp(-Math.floor((w-1)/2),l,r-w+1);hi=lo+w-1;
        a=top;b=bottom;
      }
    }
    for (let j=a;j<=b;j++) for (let i=lo;i<=hi;i++) items.push(lookup(i,j));
    const left=first.west+lo*wide-pad*stepX,top=first.north+a*side-pad*step;
    const columns=(hi-lo+1)*size+pad*2;
    const rowsCount=(b-a+1)*size+pad*2;
    const reflected=top<0 || top+rowsCount*step>this.width/2;
    const bytes=(pagesOnly?0:columns*rowsCount*8*(reflected?3:2))+(prefetch?0:65536+items.length*512);
    return {items,left,top,columns,rows:rowsCount,prefetch,pagesOnly,bytes,
      controller:new AbortController(),started:performance.now()};
  }

  load() {
    if (!this.running || this.failed || this.closed) return;
    while (this.pending.size<this.limits.requests) {
      let candidates=this.active,first=candidates.find(t=>this.needed(t));
      const prefetch=!first;
      if (prefetch) {
        if (this.behind || this.rest || this.pending.size || !this.limits.lookahead || !this.predicted.size ||
            this.occupancy()>this.limits.cpu*.9 || this.scene.used>this.limits.gpu ||
            this.staged>this.limits.staging*.6) return;
        candidates=[...this.predicted.values()];
        first=candidates.find(t=>!this.tried.has(t.id) && !this.tiles.has(t.id) && this.needed(t));
        if (!first) return;
      }
      const work=this.batch(first,candidates,prefetch);
      if (!prefetch && this.occupancy()+work.bytes>this.limits.cpu) {
        this.trim();
        if (this.pending.size && this.occupancy()+work.bytes>this.limits.cpu) return;
      }
      if (prefetch) {
        const reserve=this.limits.prediction-work.bytes;
        if (reserve<0 || this.occupancy()+work.bytes>this.limits.cpu) return;
        while (this.previewBytes>reserve && this.speculative.size) this.forget(this.speculative.take());
      }
      const id=++this.sequence;
      this.pending.set(id,work);
      this.reserved+=work.bytes;
      for (const t of work.items) {
        this.requests.set(t.id,id);
        if (prefetch) this.tried.add(t.id);
      }
      this.fetchTiles(work).then(()=>{
        if (work.controller.signal.aborted) return;
        this.dispatch();
        if (work.items.some(t=>this.wanted.has(t.id))) this.onChange();
      }).catch(error=>{
        if (work.controller.signal.aborted || !this.running) return;
        let visible=false;
        for (const item of work.items) if (this.wanted.has(item.id)) {
          visible=true;
          this.unavailable.add(item.id);
        }
        if (visible) this.onFailure(error);
        work.controller.abort();
      }).finally(()=>{
        if (this.pending.get(id)!==work) return;
        this.finish(id,work);
        this.load();
      });
    }
  }

  async readGrid(work,layer,priority) {
    const {left,top,columns,rows,items,controller:{signal}}=work;
    const {step,stepX}=items[0];
    const width=this.width,height=width/2;
    let values;
    for (const {north,row,count,shift,reverse} of strips(top,rows,step,width)) {
      const x=mod(left+shift,width)+stepX*.5;
      const z=north+step*.5;
      // Single-row pole margins share a two-row request with a neighbour.
      const start=count===1 && z+step>=height?1:0;
      const n=Math.max(2,count);
      const region={left:x/width,right:(x+(columns-1)*stepX)/width,
        top:(z-start*step)/height,bottom:(z+(n-1-start)*step)/height,columns,rows:n};
      const grid=await this.workload.grid({layer,region},signal,priority);
      signal.throwIfAborted();
      if (!reverse && count===rows && count>1) return grid;
      values??=new Float64Array(columns*rows);
      for (let j=0;j<count;j++) {
        const offset=(start+(reverse?count-1-j:j))*columns;
        values.set(grid.values.subarray(offset,offset+columns),(row+j)*columns);
      }
    }
    return {values};
  }

  async fetchTiles(work) {
    const {items,left,top,columns,rows,pagesOnly}=work;
    const {signal}=work.controller;
    const {pad,step,stepX}=items[0];
    const pages=new Set();
    if (stepX===1) for (const desc of items) {
      desc.pages??=this.changes.select(desc.west-pad,desc.north-pad,size+2*pad,size+2*pad);
      if (!work.prefetch) for (const page of desc.pages) pages.add(page);
    }
    const layer=this.layers.find(level=>step<=level.step)?.id;
    if (!layer) throw Error("缺少当前采样间隔对应的地表约束");
    const priority=work.prefetch?"background":!this.drawing.size || step===this.step?"interactive":"normal";
    const edition=this.edition;
    const [grid,projections]=await Promise.all([
      pagesOnly?null:this.readGrid(work,layer,priority),
      work.prefetch?null:stepX===1?this.changes.load(pages,signal):this.changes.projection(work,signal,priority)
    ]);
    if (signal.aborted || !this.running) return;
    this.unreserve(work);
    const slab=grid?{values:grid.values,columns,bytes:grid.values.byteLength,refs:0,previews:0}:null;
    const readCost=(performance.now()-work.started)/items.length;
    for (const desc of items) {
      const {id,west,north}=desc;
      const visible=this.wanted.has(id);
      if (!visible && !this.predicted.has(id)) continue;
      const overlay=edition===this.edition?projections?.get(id):null;
      const awaitPages=stepX===1?[...desc.pages].some(page=>!this.changes.base.has(page)):!overlay;
      const cached=this.tiles.get(id);
      if (cached) {
        if (overlay) {
          this.cpu+=overlay.bytes-(cached.overlay?.bytes||0);
          cached.overlay=overlay;
        }
        cached.awaitPages=awaitPages;
        if (visible && !awaitPages && cached.built && this.scene.meshes.has(id)) this.draw(id);
        continue;
      }
      if (!slab) continue;
      const start=((north-top)/step-pad)*columns+(west-left)/stepX-pad;
      const tile={...desc,slab,start,built:0,parts:new Set(),awaitPages,overlay,
        preview:!visible,visits:visible?1:0,readCost,cost:readCost};
      this.tiles.set(id,tile);
      if (slab.refs++===0) this.cpu+=slab.bytes;
      this.cpu+=overlay?.bytes||0;
      this.invalidate(tile);
      if (!visible) {
        this.speculative.touch(id);
        if (slab.previews++===0) this.previewBytes+=slab.bytes;
      }
    }
    this.trim();
  }

  invalidate(tile,indices=tile.step===1?allParts:[0]) {
    this.discard(tile.id);
    tile.ticket=++this.sequence;
    for (const index of indices) tile.parts.add(index);
  }

  dispatch() {
    if (!this.running || this.failed || this.closed || this.staged>=this.limits.staging ||
        this.uploads.size>=this.limits.workers*2) return;
    let count=this.limits.workers-this.slots.filter(s=>s.busy).length;
    if (count<=0) return;
    const jobs=this.active[Symbol.iterator]();
    for (const slot of this.slots) {
      if (count<=0) return;
      if (slot.busy) continue;
      let tile;
      for (;;) {
        const {value,done}=jobs.next();
        if (done) return;
        tile=this.tiles.get(value.id);
        if (tile && !tile.awaitPages && tile.parts.size && !tile.inFlight && !this.uploads.has(tile.id)) break;
      }
      const {id,west,north,pad,step,stepX,ticket,slab,start}=tile,edge=size+2*pad;
      const changes=stepX===1?this.changes.entries(west-pad,north-pad,edge,edge):tile.overlay.changes;
      let inputBytes=0;
      for (const [,column] of changes) inputBytes+=column.bytes+48;
      const output=Math.max(tile.geometryBytes||0,edge*edge*48);
      const footprint=inputBytes+edge*edge*(8+384)+output;
      if (this.occupancy()+footprint>this.limits.cpu || this.staged+output>this.limits.staging) {
        this.trim();
        if (this.uploads.size || this.slots.some(s=>s.busy)) return;
      }
      const grid=new Float64Array(this.grids.take(edge*edge*8));
      for (let j=0;j<edge;++j) {
        const k=start+j*slab.columns;
        grid.set(slab.values.subarray(k,k+edge),j*edge);
      }
      const poolLimit=this.rest?0:this.limits.workerPool;
      const recycle=this.scene.pool.recycle(Math.min(256*1024,poolLimit),8);
      slot.retained=poolLimit;
      slot.temporary=footprint+recycle.reduce((n,b)=>n+b.byteLength,0);
      slot.busy=true;
      slot.id=id;
      slot.ticket=tile.inFlight=ticket;
      slot.started=performance.now();
      --count;
      slot.worker.postMessage({id,ticket,grid,recycle,poolLimit,changes,west,north,width:this.width,step,stepX,pad,
          cap:this.cap,dry:this.dry,parts:[...tile.parts]},[grid.buffer,...recycle]);
    }
  }

  slice(cap,dry) {
    if (this.cap===cap && this.dry===dry) return;
    this.cap=cap;this.dry=dry;
    this.activity();
    if (this.running) this.workers();
    for (const tile of this.tiles.values()) this.invalidate(tile);
    this.dispatch();
    this.onChange();
  }

  revisionChanged() {
    this.edition++;
    this.cancel();
    this.unavailable.clear();
    this.load();
  }

  modified(x,z,authoritative=false) {
    this.edition++;
    if (authoritative) this.cancel();
    this.activity();
    if (this.running) this.workers();
    const cell=physical(x,z,this.width);
    for (const tile of this.tiles.values()) {
      if (tile.preview) continue;
      const {west,north,step,stepX,pad}=tile;
      const edge=size+2*pad;
      const left=west-pad*stepX;
      let affected=false;
      const patches=new Set();
      for (const strip of strips(north-pad*step,edge,step,this.width)) {
        const d=cell.z-strip.north;
        if (d<0 || d>=strip.count*step) continue;
        const u=mod(cell.x-left-strip.shift,this.width);
        if (u>=edge*stepX) continue;
        affected=true;
        if (stepX!==1) break;
        const dx=u-pad,dz=strip.row+(strip.reverse?strip.count-1-d:d)-pad;
        for (const index of allParts) {
          const ax=index%(size/part)*part,az=Math.floor(index/(size/part))*part;
          if (dx+margin>=ax && dx-1<ax+part && dz+Math.ceil(margin*.57)>=az && dz-1<az+part)
            patches.add(index);
        }
      }
      if (!affected) continue;
      if (stepX===1) {
        if (patches.size) this.invalidate(tile,patches);
        continue;
      }
      this.cpu-=tile.overlay?.bytes||0;
      tile.overlay=null;tile.awaitPages=true;
      this.unavailable.delete(tile.id);
      this.invalidate(tile);
    }
    this.load();
    this.dispatch();
    this.onChange();
  }

  progress() {
    let n=0;
    for (const {id} of this.active) {
      const t=this.tiles.get(id);
      if (t && t.built===t.ticket) ++n;
    }
    return [n,this.active.length];
  }

  column(x,z) {
    const desc=this.coverage.find(x,z);
    const tile=desc && this.tiles.get(desc.id);
    if (!tile || tile.awaitPages) return null;
    const {slab,start,west,north,step,stepX,pad}=tile;
    const row=Math.floor((z-north)/step),col=Math.floor((x-west)/stepX);
    const value=slab.values[start+(row+pad)*slab.columns+col+pad];
    if (!Number.isFinite(value)) return null;
    const local=(row+pad)*(size+2*pad)+col+pad;
    const bx=west+col*stepX,bz=north+row*step;
    const changes=stepX===1?this.changes.column(x,z):tile.overlay.changes.get(local);
    const p=physical(bx+Math.floor(stepX/2),bz+Math.floor(step/2),this.width);
    const c=decode(value,p.x,p.z,changes);
    c.step=step;c.stepX=stepX;
    return c;
  }

  block(x,y,z) {
    const c=this.column(x,z);
    return c ? at(c,y,this.cap,this.dry) : undefined;
  }

  // Ray parameters are physical distances. Each interval ends at the
  // next boundary in the actual anisotropic grid represented on screen.
  pick(eye,dir,ignoreWater=false,reach=126) {
    const limit=this.step>1?Math.max(this.distance*3.5,reach):reach;
    const [vx,vy,vz]=dir;
    let t=0,side=-1;
    const epsilon=1e-5/Math.max(1,Math.abs(vx),Math.abs(vz));
    const exit=(origin,v,cell,step)=>v===0?Infinity:
      ((Math.floor(cell/step)+(v>0?1:0))*step-origin)/v;
    while (t<=limit) {
      const x=Math.floor(eye[0]+vx*(t+epsilon)),z=Math.floor(eye[2]+vz*(t+epsilon));
      const desc=this.coverage.find(x,z);
      if (!desc) break;
      const col=this.column(x,z);
      if (!col) return;
      const tx=exit(eye[0],vx,x,col.stepX),tz=exit(eye[2],vz,z,col.step);
      const end=Math.min(tx,tz,limit);
      let best=Infinity,y=0,face=side,block=0;
      for (const span of runs(col,this.cap,this.dry)) {
        if (span.liquid && ignoreWater) continue;
        let enter=t;
        if (vy===0) {
          if (eye[1]<span.lo || eye[1]>=span.hi+1) continue;
        } else {
          const a=(span.lo-eye[1])/vy,b=(span.hi+1-eye[1])/vy;
          enter=Math.max(t,Math.min(a,b));
          if (enter>=Math.max(a,b)) continue;
        }
        if (enter>end || enter>=best) continue;
        const level=clamp(Math.floor(eye[1]+vy*(enter+epsilon)),span.lo,span.hi);
        const value=at(col,level,this.cap,this.dry);
        if (!value || ignoreWater && value===7) continue;
        best=enter;y=level;face=enter>t?1:side;block=value;
      }
      if (Number.isFinite(best)) {
        const normal=[0,0,0];
        if (face>=0) normal[face]=-Math.sign(dir[face]);
        const point=eye.map((p,k)=>p+dir[k]*best);
        const px=clamp(Math.floor(point[0]+vx*epsilon),Math.floor(x/col.stepX)*col.stepX,
                       (Math.floor(x/col.stepX)+1)*col.stepX-1);
        const pz=clamp(Math.floor(point[2]+vz*epsilon),Math.floor(z/col.step)*col.step,
                       (Math.floor(z/col.step)+1)*col.step-1);
        return {x:px,y,z:pz,block,normal,t:best,point,step:col.step,stepX:col.stepX};
      }
      if (end>=limit) break;
      t=end>t?end:t+epsilon;
      side=tx<tz?0:2;
    }
  }

  close() {
    this.closed=true;
    this.park();
    this.scene.close();
  }
}
