import {BufferPool} from "./buffers.js";
import {part,size,margin,physical,PackedColumn,decode,at,runs,water,floor,solid} from "./cells.js";

const axes=[
  [[0,1,0],[0,0,1],[1,0,0]], [[0,-1,0],[1,0,0],[0,0,1]],
  [[1,0,0],[0,1,0],[0,0,1]], [[-1,0,0],[0,0,1],[0,1,0]],
  [[0,0,1],[1,0,0],[0,1,0]], [[0,0,-1],[0,1,0],[1,0,0]]
];
const u=[0,1,1,0],v=[0,0,1,1];
const edge=size+2*margin;

const pool=new BufferPool(0);
const empty=()=>new Uint32Array(0);

class Buffer {
  constructor(count) {
    this.size=count*16;
    this.data=null;
    this.next=0;
  }
  face(points,lighting,face,material,detail) {
    if (!this.data) this.data=new Uint32Array(pool.take(this.size));
    if (this.next===this.data.length) {
      const larger=new Uint32Array(pool.take(this.data.byteLength*2));
      larger.set(this.data);
      pool.give(this.data.buffer);
      this.data=larger;
    }
    const p=points[0],a=face<6?axis(axes[face][1]):0,b=face<6?axis(axes[face][2]):1;
    const width=points[1][a]-p[a],height=points[3][b]-p[b];
    const flip=lighting[0]+lighting[2]>lighting[1]+lighting[3];
    this.data[this.next++]=(p[0]&63)|((p[2]&63)<<6)|((p[1]-floor)<<12);
    const horizontal=a===1?height:width,other=a===1?width:height;
    this.data[this.next++]=(horizontal&255)|(other<<8);
    this.data[this.next++]=material|(detail<<8)|(face<<16)|(Number(flip)<<24);
    this.data[this.next++]=lighting[0]|(lighting[1]<<8)|(lighting[2]<<16)|(lighting[3]<<24);
  }
  finish() {return this.data?this.data.subarray(0,this.next):empty();}
}

// Rectangles are coalesced only within a patch and a face plane with
// identical material and shading. Corner gradients keep their original quad.
const strides=[1,64,64*262144];
const address=(x,y,z)=>x+(y-floor)*strides[1]+z*strides[2];
const axis=dir=>dir[0]?0:dir[1]?1:2;
class Rectangles {
  constructor() {
    this.opaque=new Buffer(128);
    this.liquid=new Buffer(32);
    this.maps=Array.from({length:6},()=>new Map());
    this.low=Infinity;this.high=-Infinity;
  }
  add(points,light,dir,id,detail) {
    const target=id===water?this.liquid:this.opaque;
    this.low=Math.min(this.low,points[0][1]);
    this.high=Math.max(this.high,points[2][1]);
    if (dir>5 || Math.max(...light)-Math.min(...light)>20) {
      target.face(points,light,dir,id,detail);
      return;
    }
    const intensity=Math.min(255,Math.round((light[0]+light[1]+light[2]+light[3])/32)*8);
    const key=address(...points[0]);
    this.maps[dir].set(key,id|(detail<<8)|(intensity<<16));
  }
  finish(index) {
    const points=Array.from({length:4},()=>[0,0,0]),light=[0,0,0,0];
    for (let dir=0;dir<6;dir++) {
      const map=this.maps[dir],uIndex=axis(axes[dir][1]),vIndex=axis(axes[dir][2]);
      const du=strides[uIndex],dv=strides[vIndex];
      for (const [key,value] of map) {
        let w=1,h=1;
        while (map.get(key+w*du)===value) w++;
        scan:for (;;h++) {
          const row=key+h*dv;
          for (let i=0;i<w;i++) if (map.get(row+i*du)!==value) break scan;
        }
        for (let j=0;j<h;j++) for (let i=0;i<w;i++) map.delete(key+i*du+j*dv);
        const base=[key%64,Math.floor(key/64)%262144+floor,Math.floor(key/strides[2])];
        for (let t=0;t<4;t++) {
          const p=points[t];
          p[0]=base[0];p[1]=base[1];p[2]=base[2];
          p[uIndex]+=u[t]*w;p[vIndex]+=v[t]*h;
          light[t]=value>>>16;
        }
        const id=value&255;
        (id===water?this.liquid:this.opaque).face(points,light,dir,id,(value>>8)&255);
      }
    }
    return {index,opaque:this.opaque.finish(),transparent:this.liquid.finish(),low:this.low,high:this.high};
  }
}

function coarse(job) {
  const {grid,cap,dry,step,stepX,pad,width,north}=job;
  const edge=size+2*pad;
  const tile=new Rectangles();
  const columns=Array.from(grid,(n,i)=>{
    if (!Number.isFinite(n)) return null;
    const half=Math.floor(step/2);
    const p=physical(job.west+(i%edge-pad)*stepX+Math.floor(stepX/2),north+(Math.floor(i/edge)-pad)*step+half,width);
    const c=decode(n,p.x,p.z);
    c.level=Math.min(cap,c.top);
    c.sea=dry?c.level:Math.min(cap,c.top+c.depth);
    c.highest=Math.min(cap,c.top+Math.max(c.structure,c.deck));
    c.base=c.top+(c.deck?Math.max(1,c.deck-1):c.clearance+1);
    c.opaque=c.structure && !c.clearance?c.highest:c.level;
    return c;
  });
  const points=Array.from({length:4},()=>[0,0,0]),light=[0,0,0,0];
  function emit(x,y,z,dir,id,detail,shade,height=1) {
    if (height<=0 || !id) return;
    const [n,a,b]=axes[dir];
    for (let t=0;t<4;t++) {
      const p=points[t];
      p[0]=x+(n[0]===1)+a[0]*u[t]+b[0]*v[t];
      p[1]=y+(n[1]===1)+(a[1]*u[t]+b[1]*v[t])*height;
      p[2]=z+(n[2]===1)+a[2]*u[t]+b[2]*v[t];
      light[t]=shade;
    }
    if (height===1) tile.add(points,light,dir,id,detail);
    else {
      tile.low=Math.min(tile.low,y);
      tile.high=Math.max(tile.high,y+height);
      (id===water?tile.liquid:tile.opaque).face(points,light,dir,id,detail);
    }
  }
  for (let z=0;z<size;z++) for (let x=0;x<size;x++) {
    const k=(z+pad)*edge+x+pad,c=columns[k];
    if (!c) continue;
    const adjacent=[columns[k+1],columns[k-1],columns[k+edge],columns[k-edge]];
    const slope=((adjacent[0]?.level??c.level)-(adjacent[1]?.level??c.level))*.68+
                ((adjacent[2]?.level??c.level)-(adjacent[3]?.level??c.level))*.38;
    const shade=Math.round(Math.max(144,Math.min(255,230+slope*24/step)));
    const id=at(c,c.level,cap,true)||c.surface;
    const leaves=c.plant>=16 && c.level===c.top;
    const bulk=c.highest>=c.base;
    const waterDepth=Math.max(0,c.sea-c.level);
    if ((!bulk || c.base>c.level+1) && (waterDepth<10 || dry))
      emit(x,c.level,z,0,leaves?(c.biome===6?20:c.biome===9?21:19):id,c.biome,shade);
    if (waterDepth) emit(x,c.sea,z,0,c.biome===4 && cap>=c.top+c.depth?6:water,
      c.biome===4?4:Math.min(255,waterDepth),237);
    if (bulk) {
      const lid=at(c,c.highest,cap,dry);
      emit(x,c.highest,z,0,lid,c.biome,246);
      if (c.base>c.level+1) emit(x,c.base,z,1,c.deck?43:36,c.biome,178);
    }
    for (let i=0;i<4;i++) {
      const other=adjacent[i];
      if (!other) continue;
      const border=i===0?x===size-1:i===1?x===0:i===2?z===size-1:z===0;
      const low=border?Math.max(floor-1,Math.min(c.level-Math.min(48,step*2),other.level)):other.opaque;
      if (waterDepth<10 || other.sea-other.level<10) {
        if (c.level>low) {
          emit(x,c.level,z,i+2,id,c.biome,shade);
          emit(x,low+1,z,i+2,c.structure || c.biome===27?36:3,c.biome,shade,c.level-low-1);
        }
      }
      if (bulk) {
        const wall=(lo,hi)=>{
          if (hi<lo) return;
          emit(x,lo,z,i+2,c.deck?43:c.wall,c.biome,227,hi-lo+1);
        };
        const lo=Math.max(c.base,other.level+1);
        if (other.highest>=other.base) {
          wall(lo,Math.min(c.highest,other.base-1));
          wall(Math.max(lo,other.highest+1),c.highest);
        } else wall(lo,c.highest);
      }
      const floorY=Math.max(other.sea,c.level);
      emit(x,floorY+1,z,i+2,water,Math.min(255,waterDepth),213,c.sea-floorY);
    }
  }
  return [tile.finish(0)];
}

const cells=new Array(edge*edge);
const heights=new Int32Array(edge*edge);
const shade=new Int32Array(edge*edge);
function terrain(job) {
  const edits=job.changes instanceof Map?job.changes:new Map(job.changes);
  if (job.step!==1 && !edits.size) return coarse(job);
  for (const column of edits.values()) PackedColumn.revive(column);
  const {cap,dry,grid,west,north,width,step,stepX,pad}=job;
  const edge=size+2*pad,half=Math.floor(step/2),halfX=Math.floor(stepX/2);
  const offset=(x,z)=>(z+pad)*edge+x+pad;


  const pieces=new Map(job.parts.map(i=>[i,new Rectangles()]));
  let output;
  for (let k=0;k<grid.length;++k) {
    const row=north+(Math.floor(k/edge)-pad)*step+half;
    heights[k]=floor;
    if (!Number.isFinite(grid[k])) continue;
    const p=physical(west+(k%edge-pad)*stepX+halfX,row,width);
    const c=cells[k]=decode(grid[k],p.x,p.z,edits.get(k));
    const occupied=runs(c,cap,dry);
    const plants=c.plants=[],spans=c.spans=[];
    const trim=y=>{
      const id=at(c,y,cap,dry);
      if (id && !solid(id) && id!==water) plants.push([y,id]);
    };
    let naturalPlant=c.plant>0 && c.plant<5 && !c.changes?.has(c.top+1);
    for (const [y,id] of c.changes||[]) {
      if (y>cap) break;
      if (naturalPlant && y>c.top+1) {trim(c.top+1);naturalPlant=false;}
      if (id && !solid(id) && id!==water) plants.push([y,id]);
    }
    if (naturalPlant) trim(c.top+1);
    let next=0;
    for (const span of occupied) {
      let lo=span.lo;
      while (next<plants.length && plants[next][0]<=span.hi) {
        const y=plants[next++][0];
        if (lo<y) spans.push({lo,hi:y-1,liquid:span.liquid});
        lo=y+1;
      }
      if (lo<=span.hi) spans.push(lo===span.lo?span:{...span,lo});
    }
    for (const r of spans) if (!r.liquid) heights[k]=r.hi;
  }


  const occludes=(x,y,z)=>{
    const k=offset(x,z);
    return heights[k]>=y && solid(at(cells[k],y,cap,dry));
  };
  const points=[[0,0,0],[0,0,0],[0,0,0],[0,0,0]],light=[0,0,0,0];
  function face(c,x,y,z,dir,id){
    const [n,a,b]=axes[dir], liquid=id===water;
    const baseX=x+(n[0]===1),baseY=y+(n[1]===1),baseZ=z+(n[2]===1);
    const k=offset(x,z);
    const depth=Math.max(0,c.top-y);
    const direct=Math.min(1,Math.max(0,(shade[k]-y)*.41));
    const brightness=(1-.36*direct)*Math.max(.31,1-.052*depth);
    for (let i=0;i<4;++i) {
      const p=points[i];
      p[0]=baseX+u[i]*a[0]+v[i]*b[0];
      p[1]=baseY+u[i]*a[1]+v[i]*b[1];
      p[2]=baseZ+u[i]*a[2]+v[i]*b[2];
      const sx=2*u[i]-1,sy=2*v[i]-1;
      const nx=x+n[0],ny=y+n[1],nz=z+n[2];
      const ax=a[0]*sx,ay=a[1]*sx,az=a[2]*sx;
      const bx=b[0]*sy,by=b[1]*sy,bz=b[2]*sy;
      const first=occludes(nx+ax,ny+ay,nz+az);
      const second=occludes(nx+bx,ny+by,nz+bz);
      const blocked=first && second ? 3 : +first+(+second)+(+occludes(nx+ax+bx,ny+ay+by,nz+az+bz));
      light[i]=Math.round(255*brightness*(1-.13*blocked));
    }
    const detail=liquid?Math.min(255,Math.max(0,y-c.top)):c.biome;
    output.add(points,light,dir,id,detail);
  }
  function blades(c,x,y,z,id) {
    const lit=shade[offset(x,z)]>y?172:247;
    for (let f=0;f<2;++f) {
      for (let i=0;i<4;++i) {
        points[i][0]=x+u[i];points[i][1]=y+v[i];points[i][2]=z+(f?u[i]:1-u[i]);
        light[i]=v[i]?lit:Math.round(lit*.67);
      }
      output.add(points,light,6+f,id,c.biome);
      output.add([points[1],points[0],points[3],points[2]],light,6+f,id,c.biome);
    }
  }
  function wall(c,x,z,dir,lo,hi) {
    // An exposed shaft, cliff or ocean edge can be thousands of levels deep.
    // Consecutive identical spans share one face including its end lighting.
    let change=c.changes?.[Symbol.iterator](),next=change?.next();
    while (lo<=hi) {
      while (next && !next.done && next.value[0]<lo) next=change.next();
      const edited=next && !next.done?next.value[0]:Infinity;
      const id=at(c,lo,cap,dry);
      let end=lo;
      if (id && hi-lo>=4 && lo<edited) {
        if (c.structure && lo>=c.top+c.clearance+2 && lo<c.top+c.structure)
          end=Math.min(hi,c.top+c.structure-1);
        else if (id===water && !c.deck) end=hi;
        else if (lo<c.top-190 && lo>floor+1) end=Math.min(hi,c.top-190);
      }
      end=Math.min(end,edited-1);
      if (end-lo<3) {
        face(c,x,lo++,z,dir,id);
        continue;
      }
      const [n,a,b]=axes[dir];
      for (let j=0;j<4;j++) {
        const t=a[1]*u[j]+b[1]*v[j];
        points[j][0]=x+(n[0]===1)+a[0]*u[j]+b[0]*v[j];
        points[j][1]=t?end+1:lo;
        points[j][2]=z+(n[2]===1)+a[2]*u[j]+b[2]*v[j];
        const below=Math.max(0,c.top-(t?end:lo));
        light[j]=id===water?212:Math.round((t?246:198)*Math.max(.35,1.-below*.055));
      }
      output.low=Math.min(output.low,lo);
      output.high=Math.max(output.high,end+1);
      (id===water?output.liquid:output.opaque).face(points,light,dir,id,
        id===water?Math.min(255,c.depth):c.biome);
      lo=end+1;
    }
  }
  for (let z=0;z<size;++z) for (let x=0;x<size;++x) {
    output=pieces.get(step===1?Math.floor(z/part)*(size/part)+Math.floor(x/part):0);
    if (!output) continue;
    const k=offset(x,z),c=cells[k];
    if (!c) continue;
    let horizon=floor;
    for (let j=1;j<=pad;++j)
      horizon=Math.max(horizon,heights[offset(x-j,z-Math.round(j*.57))]-j*.88);
    shade[k]=Math.round(horizon);
    for (const [y,id] of c.plants) blades(c,x,y,z,id);
    const cursor=[0,0,0,0,0,0];
    for (const r of c.spans) {
      const above=at(c,r.hi+1,cap,dry),below=at(c,r.lo-1,cap,dry);
      if (!solid(above) && (!r.liquid || above!==water))
        face(c,x,r.hi,z,0,at(c,r.hi,cap,dry));
      if (r.lo>floor && !solid(below) && (!r.liquid || below!==water))
        face(c,x,r.lo,z,1,at(c,r.lo,cap,dry));
      for (let dir=2;dir<=5;++dir) {
        const normal=axes[dir][0];
        const neighbor=cells[offset(x+normal[0],z+normal[2])];
        if (!neighbor) continue;
        let y=r.lo;
        while (cursor[dir]<neighbor.spans.length && neighbor.spans[cursor[dir]].hi<y) cursor[dir]++;
        for (let j=cursor[dir];j<neighbor.spans.length;j++) {
          const s=neighbor.spans[j];
          if (s.hi<y || (s.liquid && !r.liquid)) continue;
          if (s.lo>r.hi) break;
          if (s.lo>y) wall(c,x,z,dir,y,s.lo-1);
          y=s.hi+1;
          if (y>r.hi) break;
        }
        if (y<=r.hi) wall(c,x,z,dir,y,r.hi);
      }
    }
  }
  return Array.from(pieces,([id,piece])=>piece.finish(id));
}

self.onmessage=event=>{
  const {id,ticket,grid,recycle}=event.data;
  if (!grid) {pool.trim();return;}
  pool.limit=event.data.poolLimit;
  pool.trim(pool.limit);
  try {
    for (const buffer of recycle) pool.give(buffer);
    const patches=terrain(event.data);
    const send=[grid.buffer];
    for (const patch of patches) {
      if (patch.opaque.length) send.push(patch.opaque.buffer);
      if (patch.transparent.length) send.push(patch.transparent.buffer);
    }
    self.postMessage({id,ticket,patches,grid},send);
  } catch (error) {
    self.postMessage({id,ticket,grid,error:error.message},[grid.buffer]);
  } finally {
    cells.fill(null);
  }
};
