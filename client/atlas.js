import {at,clamp,mod,physical,topOf} from "./cells.js";

export function coordinates({longitude,latitude},digits=4) {
  return Math.abs(latitude).toFixed(digits)+"°"+(latitude<0?"S":"N")+"  "+
    Math.abs(longitude).toFixed(digits)+"°"+(longitude<0?"W":"E");
}

export function catalog(data) {
  const {config,fields,entities}=data;
  const lookup=new Map(fields.map(f=>[Number(f.field_id),f.name]));
  const {longitude,latitude,scale}=config.channels;
  const result=config.places.slice();
  for (const entity of entities) {
    const lon=entity.fields?.[lookup.get(longitude)],lat=entity.fields?.[lookup.get(latitude)];
    if (typeof lon!=="number" || typeof lat!=="number") continue;
    const x=lon/scale,y=lat/scale;
    if (Math.abs(x)>180 || Math.abs(y)>90) continue;
    result.push({name:entity.name,longitude:x,latitude:y});
  }
  return result;
}

export class LocalMap {
  constructor(canvas,terrain,config) {
    this.canvas=canvas;
    this.terrain=terrain;
    this.width=config.width;
    this.palette=config.materials.map(m=>parseInt(m.color.slice(1),16));
    this.cache=document.createElement("canvas");
    this.cache.width=canvas.width;this.cache.height=canvas.height;
    this.background=this.cache.getContext("2d");
    this.ctx=canvas.getContext("2d");
    this.bitmap=this.ctx.createImageData(canvas.width,canvas.height);
    this.scanline=new Int32Array(canvas.width);
  }
  target(event) {
    const rect=this.canvas.getBoundingClientRect();
    return {x:Math.floor(this.x+Math.floor((event.clientX-rect.left)*this.canvas.width/rect.width)*this.stepX),
      z:this.z+Math.floor((event.clientY-rect.top)*this.canvas.height/rect.height)*this.step};
  }
  update(point,yaw,changed) {
    const {width:w,height:h}=this.canvas;
    const step=this.terrain.step;
    const stepX=step/this.terrain.east;
    const x=Math.floor(point[0])-stepX*w/2,z=Math.floor(point[2])-step*h/2;
    if (x!==this.x || z!==this.z || step!==this.step || stepX!==this.stepX || changed) {
      this.step=step;this.stepX=stepX;
      this.x=x;this.z=z;
      const {cap,dry}=this.terrain;
      const buffer=this.bitmap.data;
      const row=this.scanline;
      row.fill(0);
      for (let j=0,k=0;j<h;j++) {
        let prev=0;
        for (let i=0;i<w;i++,k+=4) {
          const c=this.terrain.column(Math.floor(x+i*stepX),z+j*step);
          if (!c) {
            buffer[k]=15;buffer[k+1]=47;buffer[k+2]=58;buffer[k+3]=255;
            continue;
          }
          let y=Math.min(cap,c.top+Math.max(c.structure,c.deck,dry?0:c.depth));
          if (c.changes || c.clearance || c.deck || c.low<=y && y<=c.high) y=topOf(c,cap,dry);
          const id=at(c,y,cap,dry);
          const color=this.palette[id];
          const delta=(i?y-prev:0)+(j?y-row[i]:0);
          const light=id===7?clamp(1.28-(y-c.top)*.049,.59,1.24):clamp(.97+delta*.095,.58,1.25);
          buffer[k]=(color>>>16)*light;
          buffer[k+1]=((color>>>8)&255)*light;
          buffer[k+2]=(color&255)*light;
          buffer[k+3]=255;
          row[i]=prev=y;
        }
      }
      this.background.putImageData(this.bitmap,0,0);
    }
    const ctx=this.ctx;
    ctx.drawImage(this.cache,0,0);
    ctx.save();
    ctx.translate(w/2,h/2);ctx.rotate(yaw);
    ctx.fillStyle="rgba(251,255,234,.24)";
    ctx.beginPath();ctx.moveTo(0,0);ctx.arc(0,0,39,-2.18,-.96);ctx.closePath();ctx.fill();
    ctx.fillStyle="#fffde8";ctx.strokeStyle="#0b333a";ctx.lineWidth=2.5;
    ctx.beginPath();ctx.moveTo(0,-12);ctx.lineTo(8,9);ctx.lineTo(0,5);ctx.lineTo(-8,9);ctx.closePath();
    ctx.stroke();ctx.fill();
    ctx.restore();
  }
}

export function adjacent(hit,terrain,tool) {
  if (!hit) return null;
  const {x,y,z,normal}=hit;
  if (tool==="put") {
    return {x:x+normal[0],y:y+normal[1],z:z+normal[2],tint:[.62,1,.72]};
  }
  if (tool==="restore") {
    const a=x+normal[0],b=y+normal[1],c=z+normal[2];
    if (terrain.changes.get(a,b,c)===0)
      return {x:a,y:b,z:c,tint:[.42,.88,1]};
    return {x,y,z,tint:[.42,.88,1]};
  }
  return {x,y,z,tint:tool==="dig"?[1,.46,.22]:[1,.97,.77]};
}

export async function readings(request,config,hit,signal) {
  const [, ...channels]=config.sources;
  const primary=config.columns.find(item=>(hit.step||1)<=item.step).reference;
  const step=hit.step||1,stepX=hit.stepX||step;
  const centerX=Math.floor(hit.x/stepX)*stepX+stepX*.5;
  const centerZ=Math.floor(hit.z/step)*step+step*.5;
  const p=physical(centerX-.5,centerZ-.5,config.width);
  const isLast=p.z+.5>=config.width/2-1;
  const left=(p.x+.5)/config.width,top=(p.z+.5-Number(isLast))/(config.width/2);
  const grid=await request({layer:primary,channels,region:{left,top,right:left+1/config.width,
    bottom:top+2/config.width,columns:2,rows:2}},signal);
  return config.sources.map((key,i)=>{
    const series=i?grid.channels[key]:grid;
    return [key,series.values[isLast?2:0]];
  });
}
