const bytes=await fetch(new URL("./core.wasm",import.meta.url),{cache:"force-cache"});
if (!bytes.ok) throw Error("无法读取作品的空间计算核心");
const kernel=(await WebAssembly.instantiate(await bytes.arrayBuffer(),{})).instance.exports;
const scratch=new Int32Array(kernel.memory.buffer);
export const floor=kernel.bounds(0),ceiling=kernel.bounds(1),size=32,margin=14;
export const part=16;
const pageSize=kernel.pageSize();
export const clamp=(n,a,b)=>Math.max(a,Math.min(n,b));
export const mod=(x,n)=>(x%n+n)%n;
export const origin=(n,step=1)=>Math.floor(n/(size*step))*size*step;
export const chunkID=(x,z,step=1)=>step+"/"+origin(x,step)+"/"+origin(z,step);
export const air=0,water=7,bedrock=14;
export const radians=Math.PI/180;

export function toCell(longitude,latitude,width) {
  return {x:mod(Math.floor((longitude+180)*width/360),width),
          z:clamp(Math.floor((90-latitude)*width/360),0,width/2-1)};
}
export function toGeo(x,z,width) {
  const t=mod(z,width),flip=t>width/2;
  return {longitude:mod(x+(flip?width/2:0),width)*360/width-180,
    latitude:90-(flip?width-t:t)*360/width};
}

export function decode(value,x,z,changes) {
  const p=kernel.column(value)>>>2;
  return {value,x,z,changes,top:scratch[p],depth:scratch[p+1],surface:scratch[p+2],plant:scratch[p+3],
    high:scratch[p+4],low:scratch[p+5],biome:scratch[p+6],structure:scratch[p+7],deck:scratch[p+8],
    clearance:scratch[p+9],wall:scratch[p+10],lid:scratch[p+11],paving:scratch[p+12]};
}
export const natural=(column,y)=>kernel.material(column.value,column.x,y,column.z);
export const solid=id=>id!=null && !!kernel.solid(id);
export function at(c,y,cap=ceiling,dry=false) {
  if (!c || y>cap || y>ceiling) return air;
  const id=c.changes?.get(y)??natural(c,y);
  return dry && id===water ? air : id;
}

// Only unpinned entries enter an eviction list. Keys can be objects or ids.
export class Residency {
  constructor() {this.clear();}
  clear() {
    this.nodes=new Map();
    this.first=null;
    this.last=null;
  }
  get size() {return this.nodes.size;}
  touch(key) {
    let item=this.nodes.get(key);
    if (item && item===this.last) return;
    if (item) this.unlink(item);
    else {
      item={key};
      this.nodes.set(key,item);
    }
    item.prev=this.last;item.next=null;
    if (this.last) this.last.next=item;
    else this.first=item;
    this.last=item;
  }
  unlink(item) {
    if (item.prev) item.prev.next=item.next;
    else this.first=item.next;
    if (item.next) item.next.prev=item.prev;
    else this.last=item.prev;
  }
  delete(key) {
    const item=this.nodes.get(key);
    if (!item) return;
    this.unlink(item);
    this.nodes.delete(key);
  }
  take() {
    const key=this.first.key;
    this.delete(key);
    return key;
  }
}

export const provenance=value=>kernel.provenance(value);
const planeSize=2**31;
const bandSize=kernel.bandFloor(1)-kernel.bandFloor(0);
const bandStride=pageSize*pageSize*bandSize;

// The local chart can cross either pole. Reflect the cell centre and
// turn half a revolution so that a physical cell always has one address.
export function physical(x,z,width) {
  const t=mod(z,width);
  return t<width/2?{x:mod(x,width),z:t}:{x:mod(x+width/2,width),z:width-1-t};
}

export function* strips(top,rows,step,width) {
  const h=width/2;
  for (let row=0;row<rows;) {
    const start=top+row*step;
    const zone=Math.floor(start/h);
    const count=Math.min(rows-row,((zone+1)*h-start)/step);
    const reverse=!!(zone&1);
    const north=reverse?(zone+1)*h-start-count*step:start-zone*h;
    yield {row,count,reverse,north,shift:reverse?h:0};
    row+=count;
  }
}

// A sparse block stores (10-bit offset, 6-bit material). A dense block
// stores material+1, leaving zero for an absent override, including air.
export class PackedColumn {
  constructor() {this.blocks=new Map();this.size=0;this.bytes=144;}
  static revive(raw) {return Object.setPrototypeOf(raw,PackedColumn.prototype);}
  locate(b,i) {
    let lo=0,hi=b.n;
    if (hi && (b.data[hi-1]>>>6)<i) return hi;
    while (lo<hi) {
      const mid=(lo+hi)>>>1;
      if ((b.data[mid]>>>6)<i) lo=mid+1;
      else hi=mid;
    }
    return lo;
  }
  get(y) {
    const b=this.blocks.get((y-floor)>>>10),i=(y-floor)&1023;
    if (!b) return;
    if (b.data.BYTES_PER_ELEMENT===1) return b.data[i]?b.data[i]-1:undefined;
    const p=this.locate(b,i);
    if (p<b.n && (b.data[p]>>>6)===i) return b.data[p]&63;
  }
  has(y) {return this.get(y)!==undefined;}
  put(y,value) {
    const k=(y-floor)>>>10,i=(y-floor)&1023;
    let b=this.blocks.get(k);
    if (!b) {
      if (value==null) return;
      b={data:new Uint16Array(4),n:0};
      this.blocks.set(k,b);
      this.bytes+=160+b.data.byteLength;
    }
    if (b.data.BYTES_PER_ELEMENT===1) {
      const diff=Number(value!=null)-Number(b.data[i]!==0);
      this.size+=diff;b.n+=diff;
      b.data[i]=value==null?0:value+1;
      if (b.n && b.n<=192) {
        const a=new Uint16Array(256);
        for (let j=0,p=0;j<1024;j++) if (b.data[j]) a[p++]=(j<<6)|(b.data[j]-1);
        this.bytes+=a.byteLength-b.data.byteLength;b.data=a;
      }
    } else {
      const p=this.locate(b,i),found=p<b.n && (b.data[p]>>>6)===i;
      if (value==null) {
        if (!found) return;
        b.data.copyWithin(p,p+1,b.n);
        --b.n;--this.size;
      } else if (found) b.data[p]=(i<<6)|value;
      else {
        if (b.n===512) {
          const a=new Uint8Array(1024);
          for (const packed of b.data) a[packed>>>6]=(packed&63)+1;
          a[i]=value+1;
          b.data=a;
        } else {
          if (b.n===b.data.length) {
            const a=new Uint16Array(b.n*2);
            a.set(b.data);this.bytes+=b.data.byteLength;b.data=a;
          }
          b.data.copyWithin(p+1,p,b.n);
          b.data[p]=(i<<6)|value;
        }
        ++b.n;++this.size;
      }
    }
    if (!b.n) {this.bytes-=160+b.data.byteLength;this.blocks.delete(k);}
  }
  *[Symbol.iterator]() {
    for (const k of [...this.blocks.keys()].sort((a,b)=>a-b)) {
      const b=this.blocks.get(k),start=floor+k*1024;
      if (b.data.BYTES_PER_ELEMENT===1) {
        for (let i=0;i<1024;i++) if (b.data[i]) yield [start+i,b.data[i]-1];
      } else for (let i=0;i<b.n;i++) yield [start+(b.data[i]>>>6),b.data[i]&63];
    }
  }
}

// Group repeated contributions by level and material. A lone contribution
// occupies only the packed result. Counts are needed only on collisions.
class Ballot {
  constructor() {this.column=new PackedColumn();this.counts=new Map();}
  vote(y,value) {
    const original=this.column.get(y);
    if (original===undefined) {this.column.put(y,value);return;}
    const band=(y-floor)>>>7,index=(y-floor)&127;
    let block=this.counts.get(band);
    if (!block) this.counts.set(band,block=new Map());
    const counter=id=>{
      let a=block.get(id);
      if (!a) block.set(id,a=new Float64Array(128));
      return a;
    };
    const best=counter(original);
    if (!best[index]) best[index]=1;
    const count=++counter(value)[index];
    if (count>best[index] || count===best[index] && value>original) this.column.put(y,value);
  }
}

const inside=(x,z)=>mod(z,size)*size+mod(x,size);
function update(slice,index,y,value) {
  let c=slice.items.get(index);
  if (!c) {
    if (value==null) return 0;
    slice.items.set(index,c=new PackedColumn());
  }
  const old=slice.bytes;
  if (c.size) slice.bytes-=c.bytes;
  c.put(y,value);
  if (!c.size) slice.items.delete(index);
  else slice.bytes+=c.bytes;
  return slice.bytes-old;
}

export class Changes {
  constructor(data) {
    this.data=data;
    this.width=data.config.width;
    this.base=new Map();
    this.writes=new Map();
    this.parked=true;
    this.delta=new Map();
    this.changed=0;
    this.weight=0;
    this.storage=data.config.storage;
    this.keep=new Set();
    this.idle=new Residency();
    this.reads=new Map();
    this.limit=data.config.memory.pages;
  }
  get bytes() {return this.weight+this.changed*144+this.delta.size*208;}
  slice(x,z) {
    const p=physical(x,z,this.width);
    return Math.floor(p.z/size)*(this.width/size)+Math.floor(p.x/size);
  }
  address(page,slot) {
    const n=page%planeSize,stride=this.width/pageSize;
    return {x:n%stride*pageSize+kernel.localX(slot),
      z:Math.floor(n/stride)*pageSize+kernel.localZ(slot),y:kernel.level(page,slot)};
  }
  async pin(id,signal) {
    this.writes.set(id,(this.writes.get(id)||0)+1);
    this.idle.delete(id);
    try {
      if (!this.base.has(id)) await this.populate([id],this.data.transactions,signal);
      signal.throwIfAborted();
      return this.base.get(id);
    } catch (error) {
      this.unpin(id);
      throw error;
    }
  }
  unpin(id) {
    const n=this.writes.get(id);
    if (n>1) this.writes.set(id,n-1);
    else this.writes.delete(id);
    if (!this.writes.size) this.data.transactions.release();
    this.release(id);
    this.trim(this.parked?0:this.limit);
  }
  async *records(channel,query,signal,priority) {
    const {owner:entity,field}=this.storage;
    for (const high of [0,planeSize]) {
      const range={entity,field,...query,first:query.first+high,last:query.last+high};
      for await (const view of channel.scan(range,signal,priority)) {
        signal.throwIfAborted();
        yield view;
      }
    }
  }
  async populate(indices,channel,signal) {
    const groups=new Map(),stride=this.width/size;
    for (const id of indices) {
      const x=id%stride*size,z=Math.floor(id/stride)*size;
      const page=kernel.page(x,z,this.width,0)>>>0;
      let group=groups.get(page);
      if (!group) groups.set(page,group={slices:new Map(),ranges:[]});
      group.slices.set(id,{items:new Map(),bytes:256});
      for (let j=0;j<size;j++) {
        const first=kernel.slot(x,kernel.bandFloor(0),z+j)>>>0;
        group.ranges.push({first,last:first+size*bandSize-1});
      }
    }
    for (const [page,{slices,ranges}] of groups) {
      const runs=[];
      for (const r of ranges.sort((a,b)=>a.first-b.first)) {
        const last=runs.at(-1);
        if (last && last.last+1===r.first) last.last=r.last;
        else runs.push(r);
      }
      const windows=[];
      for (let n=0;n<4;n++) for (const r of runs)
        windows.push({first:r.first+n*bandStride,last:r.last+n*bandStride});
      const put=(pid,key,value)=>{
        const {x,y,z}=this.address(pid,key);
        const slice=slices.get(this.slice(x,z));
        if (slice) update(slice,inside(x,z),y,value);
      };
      for (let offset=0;offset<windows.length;offset+=512) {
        const query={first:page,last:page,slots:windows.slice(offset,offset+512)};
        for await (const view of this.records(channel,query,signal,"interactive")) {
          for (let i=0;i<view.byteLength;i+=16)
            put(view.getUint32(i,true),view.getUint32(i+4,true),Number(view.getBigInt64(i+8,true)));
        }
      }
      signal.throwIfAborted();
      for (const pid of [page,page+planeSize])
        for (const [key,entry] of this.delta.get(pid)||[]) put(pid,key,entry.value);
      for (const [id,slice] of slices) {
        if (this.base.has(id)) continue;
        this.base.set(id,slice);
        this.weight+=slice.bytes;
        this.release(id);
      }
      slices.clear();
      this.trim();
    }
  }
  async projection(work,signal,priority) {
    const {left,top,columns,rows,items}=work;
    const {step,stepX}=items[0];
    const stride=this.width/pageSize,extent=columns*stepX;
    const bins=new Map();
    for (const block of strips(top,rows,step,this.width)) {
      const {row,count,reverse,north,shift}=block;
      const x0=mod(left+shift,this.width),bottom=north+count*step;
      const firstRow=Math.floor(north/pageSize),lastRow=Math.floor((bottom-1)/pageSize);
      const add=(page,slot,value)=>{
        if (value==null) return;
        const {x,y,z}=this.address(page,slot);
        if (z<north || z>=bottom) return;
        const v=row+Math.floor((reverse?bottom-1-z:z-north)/step);
        for (let dx=mod(x-x0,this.width);dx<extent;dx+=this.width) {
          const index=v*columns+Math.floor(dx/stepX);
          let votes=bins.get(index);
          if (!votes) bins.set(index,votes=new Ballot());
          votes.vote(y,value);
        }
      };
      const scan=async(begin,end)=>{
        if (end<=begin) return;
        const a=Math.floor(begin/pageSize),b=Math.floor((end-1)/pageSize);
        const first=firstRow*stride+a,last=lastRow*stride+b;
        for await (const view of this.records(this.data.workload,{first,last,stride,run:b-a+1},signal,priority)) {
          for (let off=0;off<view.byteLength;off+=16) {
            const page=view.getUint32(off,true),slot=view.getUint32(off+4,true);
            if (!this.delta.get(page)?.has(slot)) add(page,slot,Number(view.getBigInt64(off+8,true)));
          }
        }
      };
      if (extent>=this.width || Math.ceil((x0+extent-this.width)/pageSize)>Math.floor(x0/pageSize))
        await scan(0,this.width);
      else {
        await scan(x0,Math.min(this.width,x0+extent));
        if (x0+extent>this.width) await scan(0,x0+extent-this.width);
      }
      for (const [page,entries] of this.delta) {
        const low=page%planeSize;
        if (low<firstRow*stride || low>=(lastRow+1)*stride) continue;
        for (const [slot,edit] of entries) add(page,slot,edit.value);
      }
    }
    const result=new Map();
    for (const desc of items) {
      const edge=size+2*desc.pad;
      const startRow=(desc.north-top)/step-desc.pad,startCol=(desc.west-left)/stepX-desc.pad;
      const changes=new Map();
      let bytes=128;
      for (const [index,{column}] of bins) {
        const x=index%columns-startCol,z=Math.floor(index/columns)-startRow;
        if (x<0 || z<0 || x>=edge || z>=edge) continue;
        changes.set(z*edge+x,column);
        bytes+=column.bytes+48;
      }
      result.set(desc.id,{changes,bytes});
    }
    return result;
  }

  reset() {
    this.stop();
    this.keep.clear();
    this.idle.clear();
    for (const [id,slice] of this.base) if (!this.writes.has(id)) {
      this.base.delete(id);
      this.weight-=slice.bytes;
    }
  }
  select(x,z,w,h) {
    const ids=new Set();
    for (let row=origin(z);row<z+h;row+=size)
      for (let col=origin(x);col<x+w;col+=size) ids.add(this.slice(col,row));
    return ids;
  }
  release(id) {
    if (this.keep.has(id) || this.writes.has(id) || !this.base.has(id)) this.idle.delete(id);
    else this.idle.touch(id);
  }
  hold(bounds) {
    this.parked=false;
    const before=this.keep;
    this.keep=bounds;
    for (const id of before) if (!bounds.has(id)) this.release(id);
    for (const id of bounds) this.idle.delete(id);
    this.trim();
  }
  trim(limit=this.limit) {
    while (this.idle.size && (this.bytes>limit || this.idle.size>Math.floor(limit/4096))) {
      const key=this.idle.take();
      this.weight-=this.base.get(key).bytes;
      this.base.delete(key);
    }
  }
  resize(bytes) {
    this.limit=bytes;
    this.trim();
  }
  stop() {
    for (const group of new Set(this.reads.values())) group.controller.abort();
    this.reads.clear();
  }
  park() {
    this.stop();
    this.hold(new Set());
    this.parked=true;
    this.trim(0);
  }
  begin(missing) {
    const group={controller:new AbortController(),users:0};
    for (const id of missing) this.reads.set(id,group);
    group.done=this.populate(missing,this.data.workload,group.controller.signal).finally(()=>{
      for (const id of missing) if (this.reads.get(id)===group) this.reads.delete(id);
    });
    return group;
  }
  async load(indices,signal) {
    signal.throwIfAborted();
    const missing=[],groups=new Set();
    for (const id of indices) {
      if (this.base.has(id)) {
        if (!this.keep.has(id)) this.release(id);
        continue;
      }
      const group=this.reads.get(id);
      if (!group || group.controller.signal.aborted) missing.push(id);
      else groups.add(group);
    }
    if (missing.length) groups.add(this.begin(missing));
    if (!groups.size) return;
    for (const group of groups) ++group.users;
    const release=()=>{
      for (const group of groups) if (--group.users===0) group.controller.abort();
      groups.clear();
    };
    signal.addEventListener("abort",release,{once:true});
    try {await Promise.all([...groups].map(group=>group.done));}
    finally {
      signal.removeEventListener("abort",release);
      release();
    }
  }
  get(x,y,z) {return this.column(x,z)?.get(y)??-1;}
  apply(x,y,z,material,base) {
    const cell=physical(x,z,this.width);
    const id=this.slice(cell.x,cell.z),index=inside(cell.x,cell.z);
    if (!base || this.base.get(id)!==base) throw Error("当前区块尚未载入");
    const value=material===-1?null:material;
    if (!this.data.play) {
      const page=kernel.page(cell.x,cell.z,this.width,y)>>>0;
      const slot=kernel.slot(cell.x,y,cell.z)>>>0;
      let changes=this.delta.get(page);
      if (!changes) this.delta.set(page,changes=new Map());
      const pending=changes.get(slot);
      const before=pending?pending.before:(base.items.get(index)?.get(y)??null);
      if (before===value) {
        if (changes.delete(slot)) this.changed--;
        if (!changes.size) this.delta.delete(page);
      } else {
        if (!pending) this.changed++;
        changes.set(slot,{page,slot,before,value});
      }
    }
    this.weight+=update(base,index,y,value);
    this.release(id);
  }
  column(x,z) {
    const p=physical(x,z,this.width);
    return this.base.get(this.slice(p.x,p.z))?.items.get(inside(p.x,p.z));
  }
  entries(x,z,w,h) {
    const result=[];
    for (let oz=origin(z);oz<z+h;oz+=size) for (let ox=origin(x);ox<x+w;ox+=size) {
      const slice=this.base.get(this.slice(ox,oz));
      if (!slice?.items.size) continue;
      const reverse=mod(oz,this.width)>=this.width/2;
      for (const [index,column] of slice.items) {
        const v=Math.floor(index/size);
        const col=ox+index%size-x,row=oz+(reverse?size-1-v:v)-z;
        if (col>=0 && col<w && row>=0 && row<h) result.push([row*w+col,column]);
      }
    }
    return result;
  }
  changes() {
    const result=[];
    for (const set of this.delta.values()) for (const row of set.values()) result.push(row);
    return result;
  }
  accept(rows) {
    for (const row of rows) {
      const bucket=this.delta.get(row.page);
      if (bucket?.get(row.slot)!==row) continue;
      bucket.delete(row.slot);
      --this.changed;
      if (!bucket.size) this.delta.delete(row.page);
    }
    this.trim();
  }
}

// Runs describe occupancy, including very deep water. Material is evaluated
// only where the run touches an exposed face or a sliced surface.
export function runs(c,cap=ceiling,dry=false) {
  const list=[];
  function range(lo,hi,id) {
    hi=Math.min(cap,hi);
    if (lo>hi || !id || (dry && id===water)) return;
    const last=list.at(-1),liquid=id===water;
    if (last && last.hi+1===lo && last.liquid===liquid) last.hi=hi;
    else list.push({lo,hi,liquid});
  }
  range(floor,Math.max(floor+1,c.low-1),1);
  range(Math.max(floor+2,c.high+1),c.top,1);
  if (c.structure) {
    const first=c.clearance && natural(c,c.top+1)===air ? c.clearance+1 : 1;
    range(c.top+first,c.top+c.structure,1);
  } else if (c.deck) {
    const pier=natural(c,c.top+1)===36;
    const start=pier?1:Math.max(1,c.deck-Number(c.deck>2));
    range(c.top+1,c.top+Math.min(c.depth,start-1),water);
    range(c.top+start,c.top+c.deck,1);
  } else if (c.depth) {
    const ice=c.biome===4;
    range(c.top+1,c.top+c.depth-Number(ice),water);
    if (ice) range(c.top+c.depth,c.top+c.depth,6);
  } else if (c.plant) {
    for (let d=1;d<=Math.max(3,c.plant>>4) && c.top+d<=cap;d++)
      range(c.top+d,c.top+d,natural(c,c.top+d));
  }
  if (!c.changes?.size) return list;
  const original=list.splice(0);
  let i=0,next=floor;
  function copyUntil(end) {
    while (i<original.length) {
      const span=original[i];
      if (span.lo>end) break;
      range(Math.max(next,span.lo),Math.min(end,span.hi),span.liquid?water:1);
      if (span.hi>end) break;
      i++;
    }
  }
  for (const [y,id] of c.changes) {
    if (y>cap) break;
    copyUntil(y-1);
    range(y,y,id);
    next=y+1;
  }
  copyUntil(cap);
  return list;
}

export function topOf(c,cap=ceiling,dry=false,groundOnly=false) {
  if (!c) return null;
  const list=runs(c,cap,dry);
  for (let i=list.length-1;i>=0;--i) {
    const span=list[i];
    if (groundOnly && span.liquid) continue;
    if (!groundOnly) return span.hi;
    for (let y=span.hi;y>=Math.max(span.lo,span.hi-13);--y) {
      const id=at(c,y,cap,dry);
      if (solid(id) && (id<18 || id>21)) return y;
    }
    if (span.lo<=c.top && span.hi>=c.top && solid(at(c,c.top,cap,dry))) return c.top;
  }
  return floor;
}
