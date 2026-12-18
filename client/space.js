import {mod,origin,chunkID,size,margin} from "./cells.js";
import {level} from "./budget.js";

export const sight=300;

// Use the double cover of the sphere for a continuous local view. At
// the singularity the chart must fit one circumference across its diameter.
export function eastScale(width,z,step) {
  const latitudeScale=Math.abs(Math.sin(2*Math.PI*mod(z,width)/width));
  return Math.max(latitudeScale,2*sight*step/width);
}
export function metricAt(config,z,distance) {
  const pitch=2*Math.PI*config.radius/config.width;
  return [eastScale(config.width,z,level(config.width,distance)),config.rise/pitch,1];
}

export const span=t=>size*t.step;
export const extentX=t=>size*t.stepX;
export const key=(x,z,step,stepX=step)=>stepX===step?chunkID(x,z,step):
  step+"x"+stepX+"/"+origin(x,stepX)+"/"+origin(z,step);

export function footprint(width,x,z,base,pose) {
  const cx=origin(x,base)+size*base/2;
  const cz=origin(z,base)+size*base/2;
  const snap=n=>origin(n,base)+size*base/2;
  const eyeX=snap(pose?.eyeX??x),eyeZ=snap(pose?.eyeZ??z);
  const pivotX=snap(pose?.pivotX??x),pivotZ=snap(pose?.pivotZ??z);
  const east=pose?.east??eastScale(width,z,base);
  const ring=base*4,unit=ring*size,range=base*(sight+size);
  const col=n=>Math.floor(n/unit);
  const radius=range/east;
  const minX=Math.min(col(cx)-2,col(eyeX-radius),col(pivotX)-1);
  const maxX=Math.max(col(cx)+2,col(eyeX+radius),col(pivotX)+1);
  const minZ=Math.min(col(cz)-2,col(eyeZ-range),col(pivotZ)-1);
  const maxZ=Math.max(col(cz)+2,col(eyeZ+range),col(pivotZ)+1);
  const maxScale=2**Math.max(0,Math.floor(Math.log2(Math.min(1/east,width/(4*unit)))));
  const id=[base,cx,cz,eyeX,eyeZ,pivotX,pivotZ,minX,maxX,minZ,maxZ,maxScale,
    Math.floor(east*128)].join("/");
  return {cx,cz,eyeX,eyeZ,pivotX,pivotZ,east,base,unit,ring,minX,maxX,minZ,maxZ,maxScale,id};
}

export function pyramid(f) {
  const {cx,cz,eyeX,eyeZ,pivotX,pivotZ,east,base,unit,ring,minX,maxX,minZ,maxZ,maxScale}=f;
  const tiles=[];
  const divide=(west,north,step,stretch)=>{
    const stepX=step*stretch,w=stepX*size,h=step*size,mx=west+w/2,mz=north+h/2;
    const gap=(x,z)=>Math.max(0,(Math.abs(mx-x)-w/2)*east,Math.abs(mz-z)-h/2);
    const near=Math.min(gap(cx,cz),gap(pivotX,pivotZ),gap(eyeX,eyeZ));
    if (step>base && near<h*.82) {
      for (const x of [west,mx]) for (const z of [north,mz]) divide(x,z,step/2,stretch);
      return;
    }
    const priority=Math.min(Math.hypot((mx-cx)*east,mz-cz),
       Math.hypot((mx-pivotX)*east,mz-pivotZ),Math.hypot((mx-eyeX)*east,mz-eyeZ)+base*size);
    tiles.push({west,north,step,stepX,pad:step===1?margin:1,id:key(west,north,step,stepX),
      priority:priority+h*.2});
  };

  // Keep every original root plus the exact eye and target neighbourhoods.
  // New side bands may span more longitude samples only while the resulting
  // physical pitch is no larger than the north/south pitch.
  const focus=[Math.floor(cx/unit),Math.floor(eyeX/unit),Math.floor(pivotX/unit)];
  for (let i=minX;i<=maxX;) {
    let stretch=maxScale;
    while (stretch>1 && (i%stretch || i+stretch>maxX+1 ||
        focus.some(c=>i<=c+2 && i+stretch>c-2))) stretch/=2;
    for (let j=minZ;j<=maxZ;j++) divide(i*unit,j*unit,ring,stretch);
    i+=stretch;
  }
  return tiles.sort((a,b)=>a.priority-b.priority);
}

// Each row is a disjoint set of half-open intervals. The longitude used
// for drawing stays unwrapped even when its data page is across the seam.
export class Coverage {
  constructor() {this.rows=new Map();}
  reset(tiles,base=1) {
    this.base=base;
    this.rows.clear();
    for (const t of tiles) {
      const height=span(t);
      for (let z=t.north;z<t.north+height;z+=size*this.base) {
        if (!this.rows.has(z)) this.rows.set(z,[]);
        this.rows.get(z).push(t);
      }
    }
    for (const row of this.rows.values()) row.sort((a,b)=>a.west-b.west);
  }
  find(x,z) {
    const row=this.rows.get(origin(z,this.base));
    if (!row) return;
    let lo=0,hi=row.length;
    while (lo<hi) {
      const mid=(lo+hi)>>>1;
      if (row[mid].west<=x) lo=mid+1;
      else hi=mid;
    }
    const tile=row[lo-1];
    return tile && x<tile.west+extentX(tile)?tile:undefined;
  }
}
