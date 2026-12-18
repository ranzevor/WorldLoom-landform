import {clamp,origin,size,Residency} from "./cells.js";

const MiB=1024*1024;

// The surface definition owns the baseline. Memory ceilings apply to
// replaceable data only, never to camera resolution or the visible footprint.
export class Budget {
  constructor(reference) {
    this.reference=reference;
    const ram=navigator.deviceMemory,cores=navigator.hardwareConcurrency||4;
    this.memoryFactor=ram?(ram<=1? .36 :ram<=2? .54 :ram<=4? .82 :1.35):1;
    this.cores=clamp(cores-2,1,6);
    this.headroom=1;
    this.load=1;
    this.latency=16;
    this.update(0,true);
  }

  observe(ms,behind) {
    if (ms>0 && ms<180) this.latency+=.075*(ms-this.latency);
    if (behind) this.pressure=(this.pressure||0)+1;
    this.frames=(this.frames||0)+1;
  }

  update(now,force=false) {
    if (!force && now<this.next) return false;
    this.next=now+900;
    const heap=performance.memory;
    const ratio=heap?.jsHeapSizeLimit?heap.usedJSHeapSize/heap.jsHeapSizeLimit:0;
    const headroom=ratio>.84? .32 :ratio>.73? .57 :ratio>.62? .8 :1;
    this.headroom=Math.min(headroom,this.headroom+.08);
    if (this.frames>=5) {
      const late=(this.pressure||0)/this.frames;
      if (late>.25 || this.latency>27) this.load=Math.max(.32,this.load-.22);
      else if (late<.06 && this.latency<20) this.load=Math.min(1,this.load+.1);
      this.frames=this.pressure=0;
    }
    const memory=this.memoryFactor*this.headroom;
    const speed=Math.min(this.load,this.headroom);
    this.cpu=Math.round(this.reference.cpu*memory);
    this.gpu=Math.round(this.reference.gpu*Math.min(1,this.memoryFactor));
    this.pages=Math.round(this.reference.pages*memory);
    this.workers=clamp(Math.round(this.cores*speed*Math.min(1,this.memoryFactor)),1,this.cores);
    this.requests=this.workers>=5?3:this.workers>=2?2:1;
    this.workerPool=Math.floor(Math.min(768*1024,this.cpu*.08/this.workers));
    this.lookahead=speed<.55?0:Math.min(16,this.workers*2+2);
    this.staging=Math.max(MiB*.5,this.cpu*.18);
    this.prediction=this.lookahead?Math.min(2*MiB,Math.floor(this.cpu*.1)):0;
    this.reuse=Math.min(2*MiB,Math.floor(this.cpu*.08));
    this.uploadBytes=Math.max(.25,Math.min(3,this.gpu/MiB/54)*speed)*MiB;
    this.uploadMs=1+speed*2.5;
    return true;
  }
}

export const level=(width,distance)=>2**clamp(Math.floor(Math.log2(Math.max(1,distance/44))),
  0,Math.max(0,Math.floor(Math.log2(width/1024))));

export class Motion {
  reset() {
    this.last=null;
    this.vx=this.vz=this.zoom=0;
  }
  constructor() {this.reset();}
  predict(width,x,z,distance,base,now,east) {
    const previous=this.last;
    const range=Math.log2(Math.max(1,distance));
    const dt=previous?now-previous.now:Infinity;
    if (dt<6) return;
    this.last={x,z,range,now};
    const edge=base*size;
    if (dt>350 || Math.hypot((x-previous.x)*east,z-previous.z)>edge*6 || Math.abs(range-previous.range)>2) {
      this.vx=this.vz=this.zoom=0;
      return null;
    }
    const weight=1-Math.exp(-dt/75);
    const smooth=(v,delta)=>v+weight*(delta/dt-v);
    this.vx=smooth(this.vx,x-previous.x);
    this.vz=smooth(this.vz,z-previous.z);
    this.zoom=smooth(this.zoom,range-previous.range);
    const travel=Math.hypot(this.vx*east,this.vz);
    const lead=travel>0?clamp(travel*330,edge*.68,edge*2)/travel:0;
    const step=level(width,2**(range+clamp(this.zoom*260,-1,1)));
    if (travel*350<edge*.025 && step===base) return null;
    const dx=travel*350<edge*.025?0:this.vx*lead;
    const dz=travel*350<edge*.025?0:this.vz*lead;
    const cx=origin(x+dx,step)+size*step/2;
    const cz=origin(z+dz,step)+size*step/2;
    return {cx,cz,step};
  }
}

// Retain expensive or repeatedly revisited tiles without allowing one class
// to monopolise the cache. All entries in both lists are evictable.
export class CostQueue {
  constructor() {
    this.recent=new Residency();
    this.protected=new Residency();
  }
  get size() {return this.recent.size+this.protected.size;}
  clear() {this.recent.clear();this.protected.clear();}
  delete(id) {this.recent.delete(id);this.protected.delete(id);}
  take() {return (this.recent.size?this.recent:this.protected).take();}
  touch(tile,bytes) {
    this.delete(tile.id);
    const expensive=tile.cost>=Math.max(2,bytes/65536);
    if (tile.visits>1 || expensive) this.protected.touch(tile.id);
    else this.recent.touch(tile.id);
    if (this.protected.size>Math.max(4,this.size*.65)) this.recent.touch(this.protected.take());
  }
}
