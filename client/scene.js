import {sight} from "./space.js";
import {BufferPool} from "./buffers.js";
import {Geometry,Commands} from "./batches.js";
import {size,floor,ceiling,Residency} from "./cells.js";

const landVertex=`#version 300 es
precision highp float;
precision highp int;
layout(location=0) in vec2 aCorner;
uniform mat3 basis;
uniform vec2 lens;
uniform vec2 clipZ;
uniform highp usampler2D faces;
uniform highp sampler2D commands;
uniform int indirectCount;
uniform float originY;
out vec3 relative;
out vec3 position;
out float shade;
out vec2 faceUV;
flat out int face;
flat out int material;
flat out int detail;
const vec3 X=vec3(1,0,0),Y=vec3(0,1,0),Z=vec3(0,0,1);
const vec3 U[8]=vec3[8](Z,X,Y,Z,X,Y,X-Z,X+Z);
const vec3 V[8]=vec3[8](X,Z,Z,Y,Y,X,Y,Y);
int commandIndex() {
    if (indirectCount==0) return gl_VertexID/6;
    int first=0,last=indirectCount-1;
    for (int i=0;i<10 && first<last;i++) {
        int middle=(first+last)>>1;
        int end=int(texelFetch(commands,ivec2(1,middle),0).w);
        if (end<=gl_InstanceID) first=middle+1;
        else last=middle;
    }
    return first;
}
void main() {
    int callIndex=commandIndex();
    vec4 transform=texelFetch(commands,ivec2(0,callIndex),0);
    vec4 address=texelFetch(commands,ivec2(1,callIndex),0);
    int index=int(address.z)+gl_InstanceID;
    uvec4 code=texelFetch(faces,ivec2(index&511,index>>9),0);
    int k=int((code.z>>24u)==0u?aCorner.x:aCorner.y);
    int side=int((code.z>>16u)&7u);
    faceUV=vec2(float(k==1||k==2),float(k>=2));
    vec2 extent=vec2(int(code.y<<24u)>>24,int(code.y)>>8);
    if (side==2 || side==5) extent=extent.yx;
    vec3 origin=vec3(int(code.x&63u),int(code.x>>12u)+(${floor}),int((code.x>>6u)&63u));
    vec2 d=extent*faceUV;
    vec3 p=(origin+U[side]*d.x+V[side]*d.y)*vec3(transform.y,1.,transform.w);
    relative=p+vec3(transform.x,originY,transform.z);
    vec3 q=relative*basis;
    gl_Position=vec4(q.xy/lens,q.z*clipZ.x-clipZ.y,q.z);
    position=p+vec3(address.x,0.,address.y);
    face=side;
    material=int(code.z&255u);
    shade=float((code.w>>uint(k*8))&255u)/255.;
    detail=int((code.z>>8u)&255u);
}`;

const atmosphere=`
precision highp float;
precision highp int;
uniform vec3 sun;
uniform float time;
uniform float warmth;
uniform float immersed;
out vec4 colour;
float hash(vec3 q) {
    q=fract(q*vec3(.1031,.103,.0973));
    q+=dot(q,q.yxz+33.33);
    return fract((q.x+q.y)*q.z);
}
vec3 horizon(){
    return mix(vec3(.811,.897,.903),vec3(1.,.789,.601),warmth);
}
vec3 skyColour(vec3 v) {
    float s=max(0.,dot(v,sun));
    float elevation=sqrt(clamp(v.y,0.,1.));
    vec3 zenith=mix(vec3(.186,.498,.794),vec3(.215,.287,.482),warmth);
    vec3 tint=mix(horizon(),zenith,elevation);
    tint+=vec3(.2,.138,.063)*pow(s,9.)+vec3(.29,.24,.19)*pow(s,140.);
    return tint;
}
vec3 waterMist(vec3 v) {
    return mix(vec3(.017,.111,.185),vec3(.125,.588,.627),clamp(v.y*.54+.46,0.,1.));
}
`;

const landFragment=`
in vec3 relative;
in vec3 position;
in float shade;
in vec2 faceUV;
flat in int face;
flat in int material;
flat in int detail;
uniform vec3 palette[64];
uniform vec3 sides[64];
uniform vec3 metric;
uniform vec3 pitch;
uniform float cut;
uniform float lamp;
uniform float rangeScale;
const vec3 normals[8]=vec3[8](vec3(0,1,0),vec3(0,-1,0),vec3(1,0,0),vec3(-1,0,0),
                               vec3(0,0,1),vec3(0,0,-1),vec3(0,1,0),vec3(0,1,0));
vec3 flora(vec3 albedo) {
    vec2 p=floor(faceUV*12.);
    float sway=floor(.5+sin(time*1.5+position.z)*.7*faceUV.y);
    float x=abs(p.x-5.-sway);
    vec3 tint=albedo;
    if (material==23 || material==24) {
        if (p.y>8. || (p.y>5. && x>1.) || (p.y<=5. && x>.25 && !(p.y==3. && x<=1.))) discard;
        if (p.y<6.) tint=palette[22];
        else if (p.y==7. && x<.5) tint=vec3(1.,.72,.19);
    } else {
        float height=3.+4.*hash(vec3(p.x,position.y,3.));
        if (material==31) height+=2.;
        if (x>4. || p.y>height-x*.46 || (p.y>2. && mod(p.x,3.)==1.)) discard;
        tint*=.8+.3*faceUV.y;
    }
    return tint;
}
// Repeated features use local metres. Pixel derivatives fade individual
// mullions before they become smaller than one fragment.
vec3 elevationColour(vec3 wall,vec2 uv,vec3 ray) {
    vec2 metres=uv*vec2(face<=3?pitch.y:pitch.x,pitch.z);
    bool curtain=material>=40 && material<=42;
    bool hangar=material==47 || material==43;
    vec2 bay=metres/(curtain?vec2(1.74,3.45):vec2(2.55,3.1));
    vec2 f=fract(bay);
    vec2 px=clamp(fwidth(bay),vec2(.001),vec2(.49));
    vec2 edge=min(f,1.-f);
    vec2 frame=curtain?vec2(.034,.073):vec2(.16,.205);
    vec2 fade=smoothstep(frame-px*.52,frame+px*.52,edge);
    float detailLevel=1.-smoothstep(.35,1.05,max(fwidth(bay.x),fwidth(bay.y)));
    float window=mix(curtain?.72:.31,fade.x*fade.y,detailLevel);
    float band=.5+.5*cos(bay.y*6.2831853);
    float row=hash(vec3(floor(bay),float(material)));
    vec3 reflected=skyColour(reflect(ray,normals[face]));
    vec3 glass=mix(vec3(.152,.25,.294),curtain?wall:vec3(.44,.564,.585),.48);
    glass=mix(glass,reflected,.21+.23*max(0.,-ray.y));
    glass*=.93+detailLevel*(row-.5)*.19;
    if (warmth>.5 && row>.78)
        glass=mix(glass,vec3(1.,.808,.502),detailLevel*.89);
    if (hangar) return wall*(.94+.06*detailLevel*cos(metres.x*6.2831853));
    vec3 pier=curtain?mix(wall,vec3(.23,.28,.31),.55):wall;
    return mix(pier*(1.-.1*detailLevel*band),glass,window);
}
vec3 paving(vec3 col,vec2 uv,float closeUp) {
    vec2 m=uv*pitch.xy;
    if (material==35 || material==36 || material==50 || material==60) {
        vec2 joints=abs(fract(m*(material==35?vec2(.67,.94):vec2(.29,.33)))-.5);
        col*=1.-smoothstep(.46,.495,max(joints.x,joints.y))*.085*closeUp;
    }
    if (material==44 || material==47 || material==63)
        col*=.95+.05*closeUp*cos(19.*m.x);
    if (material==45 || material==46) {
        vec2 cell=fract(m/vec2(4.,6.));
        float vent=step(.62,cell.x)*step(.69,cell.y)*step(.5,hash(vec3(floor(m/vec2(4.,6.)),5.)));
        col=mix(col,vec3(.72,.758,.752),vent*closeUp*.65);
    }
    if (material==48 || material==49)
        col*=.86+.14*closeUp*step(.38,fract(m.y*1.5));
    if (material==53 || material==54)
        col*=.91+.09*closeUp*sin((m.x+m.y*.333)*4.2);
    if (material==62) {
        vec2 ft=fract(m*vec2(.8,.55));
        col=mix(col,vec3(.46,.52,.58),step(.97,max(ft.x,ft.y))*.65*closeUp);
    }
    return col;
}
void main() {
    vec3 n=normals[face];
    vec3 ray=normalize(relative*metric);
    float distanceToEye=length(relative*metric);
    vec3 cell=floor(position-n*.02);
    vec2 plane=face<=1?position.xz:face<=3?position.zy:position.xy;
    vec2 tex=fract(plane);
    vec2 edge=min(tex,1.-tex);
    vec2 pixel=floor(tex*12.);
    vec2 deriv=max(fwidth(plane),vec2(.0001));
    float grain=hash(cell+vec3(pixel.x*3.,pixel.y*5.,0.));
    float variant=hash(cell);
    float nearDetail=1.-smoothstep(.025,.24,max(deriv.x,deriv.y));
    float illumination=max(0.,dot(n,sun));
    float ao=shade;
    float alpha=1.;
    vec3 base=face==0?palette[material]:sides[material];
    vec3 tint;
    if (material==7) {
        vec2 p=position.xz*mix(.58,1.,nearDetail);
        float t=time*.68;
        float phase=sin(p.x*1.63+p.y*.83+t)+sin(p.x*.36-p.y*2.38-t*1.19)*.68;
        float glint=sin(p.x*4.8+p.y*1.57-t*2.)*sin(p.y*6.23-t*.57);
        float swell=sin(p.x*.43-p.y*.29+t*.71);
        vec3 wave=normalize(n+vec3(.032*phase+.014*swell,0.,.046*glint+.025*swell));
        float fresnel=pow(1.-max(.0,dot(-ray,wave)),3.);
        float gloss=pow(max(.0,dot(reflect(ray,wave),sun)),68.);
        float depth=smoothstep(.5,13.,float(detail));
        vec3 water=mix(base*vec3(1.12,1.24,1.11),base*vec3(.49,.77,.91),depth);
        tint=mix(water*(.98+.021*phase+.024*glint),skyColour(reflect(ray,wave)),.15+.56*fresnel);
        tint+=vec3(.85,.87,.74)*gloss*.95;
        if (detail<=1 && face==0) tint+=.22*smoothstep(1.18,1.66,phase+glint*.23);
        tint*=.74+ao*.26;
        alpha=clamp(.52+.33*depth+.4*fresnel+.08*gloss,.45,.98);
    } else {
        if (face>=6) base=flora(palette[material]);
        if (face>=2 && face<6 && (material==1 || material==11 || material==29) &&
            tex.y>.72+floor(grain*3.)*.055) base=palette[material]*.92;
        if (material==1 || material==22) {
            if (detail==6) base*=vec3(.79,.94,1.05);
            if (detail==9 || detail==14) base*=vec3(.81,1.01,.83);
            if (detail==7) base*=vec3(1.06,1.04,.92);
        }
        if (material==18 || material==26) {
            float wood=face<=1?length(floor(tex*12.)-5.5):pixel.x*.31;
            base*=.92+.135*sin(wood*3.1);
            if (material==26 && mod(pixel.y,4.)==0.) base*=.79;
        }
        if (material>=15 && material<=17 && grain<.59) base=palette[3];
        if (material==13 || material==9 || material==30)
            base*=1.+.08*sin(floor(plane.y*7.)*4.2);
        if (material==19 || material==20 || material==21)
            base*=.87+.21*hash(floor(position*4.));
        bool facade=face>=2 && face<=5 && ((material>=37 && material<=43) || material==47);
        if (facade) base=elevationColour(base,plane,ray);
        if (face==0 && material>=32) base=paving(base,plane,nearDetail);
        float scatter=facade?.026:material>=32?.048:.079;
        base*=1.+(variant-.5)*scatter+(grain-.5)*scatter*nearDetail;
        float rim=min(edge.x/deriv.x,edge.y/deriv.y);
        float soft=1.-smoothstep(0.,1.3,rim);
        float bevel=1.-smoothstep(.004,.058,min(edge.x,edge.y));
        if (!facade) base*=1.+nearDetail*(.055*bevel-.094*soft);
        if (face==0 && position.y==cut) base*=1.-.21*soft;
        vec3 ambient=mix(vec3(.66,.72,.78),vec3(.52,.51,.65),warmth);
        if (face==1) ambient*=.68;
        if (face==2 || face==3) ambient*=.89;
        vec3 light=mix(vec3(.56,.50,.367),vec3(.89,.46,.18),warmth);
        tint=base*(ambient+light*illumination)*ao;
        tint+=vec3(1.,.833,.575)*lamp*base*min(1.,12./(1.+distanceToEye*distanceToEye));
        if (material==27) tint=base*1.3+vec3(.12,.13,.07);
        if (material==17) tint+=base*.18;
    }
    float span=length(relative.xz*metric.xz);
    float mist=smoothstep(16.,101.,span*rangeScale);
    vec3 air=mix(horizon(),skyColour(ray),.68);
    tint=mix(tint,air,mist*.94);
    tint=mix(tint,waterMist(ray),immersed*(1.-exp(-distanceToEye*.105)));
    colour=vec4(tint,alpha);
}`;

const skyVertex=`#version 300 es
precision highp float;
uniform vec2 lens;
uniform mat3 basis;
out vec3 direction;
void main() {
    vec2 pos=gl_VertexID==0?vec2(-1.,-1.):gl_VertexID==1?vec2(3.,-1.):vec2(-1.,3.);
    gl_Position=vec4(pos,1.,1.);
    direction=basis*vec3(pos*lens,1.);
}`;

const skyFragment=`
in vec3 direction;
float noise(vec2 p) {
    vec2 ij=floor(p),s=fract(p);
    s=s*s*(3.-2.*s);
    return mix(mix(hash(vec3(ij,.5)),hash(vec3(ij+vec2(1,0),.5)),s.x),
               mix(hash(vec3(ij+vec2(0,1),.5)),hash(vec3(ij+1.,.5)),s.x),s.y);
}
void main() {
    vec3 ray=normalize(direction);
    vec3 tint=skyColour(ray);
    if (ray.y>.028) {
        vec2 p=ray.xz/(ray.y+.052)+vec2(time*.0038,0.);
        p=floor(p*42.)/42.;
        float f=.6*noise(p*1.3)+.29*noise(p*3.)+.11*noise(p*8.);
        float mask=smoothstep(.55,.655,f)*smoothstep(.035,.25,ray.y);
        tint=mix(tint,mix(vec3(.845,.895,.94),vec3(1.,.85,.73),warmth)+.1*smoothstep(.56,.7,f),mask*.83);
    }
    tint+=vec3(1.,.96,.72)*smoothstep(.99903,.99934,dot(ray,sun));
    colour=vec4(mix(tint,waterMist(ray),immersed),1.);
}`;

const outlineVertex=`#version 300 es
precision highp float;
uniform vec3 box;
uniform vec2 clipZ;
uniform vec2 lens;
uniform mat3 basis;
void main() {
    int edge=gl_VertexID/2;
    float a=float(gl_VertexID%2),b=float(edge%2),c=float((edge/2)%2);
    vec3 corner=edge<4?vec3(a,b,c):edge<8?vec3(b,a,c):vec3(b,c,a);
    vec3 q=(box+corner*1.012-.006)*basis;
    gl_Position=vec4(q.xy/lens,q.z*clipZ.x-clipZ.y*1.012,q.z);
}`;
const outlineFragment=`#version 300 es
precision highp float;
out vec4 colour;
uniform vec3 line;
void main() {colour=vec4(line,1.);}`;

function pipeline(gl,vs,fs) {
  const result=gl.createProgram();
  if (!result) throw Error("无法创建地表渲染程序");
  try {
    for (const [type,source] of [[gl.VERTEX_SHADER,vs],[gl.FRAGMENT_SHADER,fs]]) {
      const shader=gl.createShader(type);
      if (!shader) throw Error("无法创建地表着色器");
      try {
        gl.shaderSource(shader,source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader,gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
        gl.attachShader(result,shader);
      } finally {gl.deleteShader(shader);}
    }
    gl.linkProgram(result);
    if (!gl.getProgramParameter(result,gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(result));
  } catch (error) {
    gl.deleteProgram(result);
    throw error;
  }
  const names=new Map();
  const uniform=name=>{
    if (!names.has(name)) names.set(name,gl.getUniformLocation(result,name));
    return names.get(name);
  };
  return {result,uniform};
}

function rgb(color) {
  const n=parseInt(color.slice(1),16);
  return [((n>>16)&255)/255,((n>>8)&255)/255,(n&255)/255];
}

const boxVertex=`#version 300 es
precision highp float;
uniform mat3 basis;
uniform vec2 lens;
uniform vec2 clipZ;
uniform vec3 corner;
uniform vec3 extent;
const int cornerID[36]=int[36](
    0,2,3,0,3,1,4,5,7,4,7,6,
    0,1,5,0,5,4,2,6,7,2,7,3,
    0,4,6,0,6,2,1,3,7,1,7,5);
void main() {
    int k=cornerID[gl_VertexID];
    vec3 p=corner+vec3(float(k&1),float((k>>1)&1),float(k>>2))*extent;
    vec3 q=p*basis;
    gl_Position=vec4(q.xy/lens,q.z*clipZ.x-clipZ.y,q.z);
}`;
const boxFragment=`#version 300 es
precision mediump float;
out vec4 colour;
void main(){colour=vec4(0.);}`;

const unit=v=>{
  const length=Math.hypot(...v);
  return v.map(x=>x/length);
};

export function direction(frame,x,y,width,height) {
  const {forward,right,up,tan,metric}=frame;
  if (width<=0 || height<=0) return frame.ray;
  const horizontal=(2*x-width)*tan/height,vertical=(height-2*y)*tan/height;
  const ray=unit(forward.map((d,i)=>d+right[i]*horizontal+up[i]*vertical));
  return ray.map((d,i)=>d/metric[i]);
}

function frustum({forward,right,up,metric},lens) {
  const planes=[];
  for (let i=0;i<2;i++) {
    const basis=i===0?right:up;
    for (const sign of [-1,1])
      planes.push(forward.map((d,j)=>(d*lens[i]+sign*basis[j])*metric[j]));
  }
  return planes;
}

function visible(planes,mesh,eye) {
  const x=mesh.x-eye[0],z=mesh.z-eye[2];
  for (const [a,b,c] of planes) {
    const dx=x+(a>0?mesh.extentX:0),dz=z+(c>0?mesh.extent:0);
    const dy=(b>0?mesh.high:mesh.low)-eye[1];
    if (a*dx+b*dy+c*dz< -1e-4) return false;
  }
  return true;
}

export class Scene {
  constructor(canvas,config) {
    this.canvas=canvas;
    this.config=config;
    this.meshes=new Map();
    this.shadows=new Residency();
    this.pool=new BufferPool(2*1024*1024);
    this.epoch=0;this.dpr=1.6;
    this.gpuLimit=config.memory.gpu;
    this.transferWindow=0;
    this.sunset=this.light=this.active=this.ready=this.lost=false;
    this.events=new AbortController();
    this.reset();
    const signal=this.events.signal;
    canvas.addEventListener("webglcontextlost",event=>{
      event.preventDefault();
      this.lost=true;
      this.ready=false;
      this.reset();
      this.suspend?.();
    },{signal});
    canvas.addEventListener("webglcontextrestored",()=>{
      this.lost=false;
      if (this.active) {
        try {this.activate();this.rebuild?.();}
        catch (error) {this.failed?.(error);}
      }
    },{signal});
  }

  activate() {
    this.active=true;
    if (this.ready || this.lost) return;
    try {
      this.gl??=this.canvas.getContext("webgl2",{alpha:false,antialias:true,depth:true,powerPreference:"high-performance"});
      if (!this.gl) throw Error("此窗口未启用 WebGL 2，无法打开三维地表。");
      this.setup();
      this.ready=true;
    } catch (error) {
      this.park();
      throw error;
    }
  }

  get hostBytes() {
    return (this.store?.streamBytes||0)+(this.commands?.stream.byteLength||0)+
      (this.commands?.queue.byteLength||0)+(this.commands?.indices.byteLength||0)*3;
  }
  get used() {
    return this.frameBytes+this.deferred+this.pendingBytes+(this.store?.used||0)+(this.commands?.used||0);
  }
  get demand() {
    return this.frameBytes+(this.store?.used||0)+(this.commands?.used||0);
  }

  viewport() {
    const {canvas}=this;
    const ratio=Math.min(this.dpr,window.devicePixelRatio||1,Math.sqrt(3200000/Math.max(1,canvas.clientWidth*canvas.clientHeight)));
    const w=Math.max(1,Math.round(canvas.clientWidth*ratio)),h=Math.max(1,Math.round(canvas.clientHeight*ratio));
    // Reserve multisample colour/depth plus the resolved and presentation surfaces.
    const next=w*h*(this.samples*8+8);
    if (canvas.width!==w || canvas.height!==h) {
      this.deferred+=this.frameBytes;
      canvas.width=w;canvas.height=h;
      this.lastKey=null;
    }
    this.frameBytes=next;
    this.store?.fit();
  }

  remember(s,data) {
    this.forget(s);
    if (!data.length) return;
    this.shadows.touch(s);
    this.shadowBytes+=data.buffer.byteLength;
    s.shadow=data;
  }
  forget(s) {
    if (!s.shadow) return;
    this.shadows.delete(s);
    this.shadowBytes-=s.shadow.buffer.byteLength;
    this.pool.give(s.shadow.buffer);
    s.shadow=null;
  }
  trim(bytes) {
    while (this.shadows.size && this.shadowBytes>bytes) this.forget(this.shadows.take());
    this.pool.trim(Math.min(this.pool.limit,Math.max(0,bytes-this.shadowBytes)));
  }

  reset() {
    this.meshes.clear();
    this.fences=[];
    this.shadows.clear();
    this.pool.trim();
    this.frameBytes=this.deferred=this.pendingBytes=this.shadowBytes=0;
    this.sky=this.fill=this.line=this.box=this.commands=this.store=null;
    this.queries=this.hasWater=false;
    this.lastKey=null;
    this.epoch++;
  }

  park() {
    this.active=false;
    const gl=this.gl;
    try {
      if (!gl || this.lost) return;
      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ARRAY_BUFFER,null);
      gl.bindFramebuffer(gl.FRAMEBUFFER,null);
      gl.useProgram(null);
      for (const mesh of this.meshes.values()) if (mesh.query) gl.deleteQuery(mesh.query);
      for (const p of [this.sky,this.fill,this.line,this.box]) if (p) gl.deleteProgram(p.result);
      for (const item of this.fences) gl.deleteSync(item.sync);
      this.commands?.close();
      this.store?.close();
    } finally {
      if (this.canvas.width!==1 || this.canvas.height!==1) this.canvas.width=this.canvas.height=1;
      this.ready=false;
      this.reset();
    }
  }

  setup() {
    const gl=this.gl;
    this.samples=Math.max(1,gl.getParameter(gl.SAMPLES));
    this.viewport();
    gl.activeTexture(gl.TEXTURE0);
    this.store=new Geometry(this);
    this.commands=new Commands(this);
    const prefix="#version 300 es\n"+atmosphere;
    this.sky=pipeline(gl,skyVertex,prefix+skyFragment);
    this.fill=pipeline(gl,landVertex,prefix+landFragment);
    this.line=pipeline(gl,outlineVertex,outlineFragment);
    this.box=pipeline(gl,boxVertex,boxFragment);
    gl.useProgram(this.fill.result);
    gl.uniform1i(this.fill.uniform("faces"),0);
    gl.uniform1i(this.fill.uniform("commands"),1);
    gl.uniform3fv(this.fill.uniform("palette[0]"),this.config.materials.flatMap(m=>rgb(m.color)));
    gl.uniform3fv(this.fill.uniform("sides[0]"),this.config.materials.flatMap(m=>rgb(m.side||m.color)));
    gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
    gl.depthFunc(gl.LEQUAL);
    gl.cullFace(gl.BACK);
  }

  drop(id) {
    const mesh=this.meshes.get(id);
    if (!mesh) return;
    for (const pass of [mesh.opaque,mesh.transparent])
      for (const piece of pass.values()) this.store.release(piece);
    this.store.purge();
    if (mesh.query) this.gl.deleteQuery(mesh.query);
    this.meshes.delete(id);
    this.epoch++;
  }

  upload(tile,work,frame) {
    if (!this.ready) return false;
    if (!work.transaction) {
      const mesh=this.meshes.get(tile.id)??{
        x:tile.west,z:tile.north,step:tile.step,stepX:tile.stepX,extentX:size*tile.stepX,
        extent:size*tile.step,heights:new Map(),opaque:new Map(),transparent:new Map()
      };
      work.transaction=this.store.prepare(mesh,work.patches,tile.step===1);
    }
    const tx=work.transaction;
    if (!this.store.advance(tx,frame)) return false;
    this.store.commit(tx);
    const mesh=tx.mesh;
    this.meshes.set(tile.id,mesh);
    for (const patch of tx.patches) mesh.heights.set(patch.index,[patch.low,patch.high]);
    work.transaction=null;
    mesh.bytes=0;
    for (const pass of [mesh.opaque,mesh.transparent])
      for (const piece of pass.values()) mesh.bytes+=piece.size*16;
    mesh.low=Infinity;mesh.high=-Infinity;
    for (const [low,high] of mesh.heights.values()) {
      mesh.low=Math.min(mesh.low,low);
      mesh.high=Math.max(mesh.high,high);
    }
    this.epoch++;
    return true;
  }

  seal() {
    const gl=this.gl;
    if (this.fences.length>=3 || !this.deferred) return;
    const sync=gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0);
    if (!sync) {
      if (!gl.isContextLost()) gl.finish();
      this.deferred=0;
      return;
    }
    this.pendingBytes+=this.deferred;
    this.fences.push({sync,bytes:this.deferred});
    this.deferred=0;
    gl.flush();
  }

  compact(frame) {
    if (!this.ready) return false;
    const moved=this.store.compact(this.meshes,frame);
    if (!this.store.promote(this.meshes,frame) && !moved) return false;
    this.epoch++;
    return true;
  }

  congested() {
    const gl=this.gl;
    while (this.fences.length) {
      const first=this.fences[0];
      if (gl.clientWaitSync(first.sync,0,0)===gl.TIMEOUT_EXPIRED) break;
      gl.deleteSync(first.sync);
      this.pendingBytes-=first.bytes;
      this.fences.shift();
    }
    return this.fences.length>=3;
  }

  render(view,terrain,cursor,time) {
    if (!this.ready || this.congested()) return false;
    const gl=this.gl,w=this.canvas.width,h=this.canvas.height;
    const {eye,forward,right,up,tan,metric}=view;
    const lens=[tan*w/h,tan],basis=[...right,...up,...forward];
    const physical=basis.map((d,i)=>d*metric[i%3]);
    const wet=terrain.block(Math.floor(eye[0]),Math.floor(eye[1]),Math.floor(eye[2]))===7;
    const cursorKey=cursor?[cursor.x,cursor.y,cursor.z,...(cursor.tint||[])].join("/"):"";
    const pose=[this.epoch,w,h,...eye,...basis,...metric,tan,terrain.step,terrain.cap,terrain.x,terrain.z].join(",");
    const key=[pose,wet,this.sunset,this.light,cursorKey].join(";");
    const stationary=this.lastKey===key;
    if (stationary && (!this.hasWater || !time || time-this.lastTime<1/24) && !this.queries) return false;
    this.lastTime=time;
    this.lastKey=key;
    gl.viewport(0,0,w,h);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    const sun=unit(this.sunset?[-1,.24,-.57]:[-1,.88,-.57]);
    const far=terrain.step*1024,near=terrain.step*.035;
    const bind=program=>{
      const u=program.uniform;
      gl.useProgram(program.result);
      gl.uniformMatrix3fv(u("basis"),false,program===this.sky?basis:physical);
      gl.uniform2fv(u("lens"),lens);
      gl.uniform2f(u("clipZ"),(far+near)/(far-near),2*near*far/(far-near));
      gl.uniform3fv(u("sun"),sun);
      gl.uniform1f(u("time"),time%10000);
      gl.uniform1f(u("warmth"),this.sunset?1:0);
      gl.uniform1f(u("immersed"),wet?1:0);
    };
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.DEPTH_TEST);
    bind(this.sky);
    gl.drawArrays(gl.TRIANGLES,0,3);
    gl.enable(gl.CULL_FACE);
    gl.enable(gl.DEPTH_TEST);
    bind(this.fill);
    const u=this.fill.uniform;
    gl.uniform1f(u("originY"),-eye[1]);
    gl.uniform1f(u("lamp"),this.light?1:0);
    gl.uniform1f(u("cut"),terrain.cap<ceiling?terrain.cap+1:ceiling+2);
    gl.uniform3fv(u("metric"),metric);
    const metres=2*Math.PI*this.config.radius/this.config.width;
    gl.uniform3f(u("pitch"),metres*metric[0],metres,this.config.rise);
    gl.uniform1f(u("rangeScale"),.39/terrain.step);
    const planes=frustum(view,lens),batch=[];
    for (const id of [...terrain.drawing,...terrain.transition]) {
      const mesh=this.meshes.get(id);
      if (!mesh || mesh.high<mesh.low || !visible(planes,mesh,eye)) continue;
      const dx=(mesh.x+mesh.extentX/2-eye[0])*metric[0],dz=mesh.z+mesh.extent/2-eye[2];
      const radius=Math.max(.71*mesh.extent,.5*Math.hypot(mesh.extentX*metric[0],mesh.extent));
      if (Math.hypot(dx,dz)-radius>terrain.step*sight) continue;
      if (mesh.query && gl.getQueryParameter(mesh.query,gl.QUERY_RESULT_AVAILABLE)) {
        mesh.hidden=gl.getQueryParameter(mesh.query,gl.QUERY_RESULT)?null:mesh.queryAt;
        mesh.measured=mesh.queryAt;
        gl.deleteQuery(mesh.query);mesh.query=null;
      }
      if (mesh.hidden===pose) continue;
      batch.push({mesh,d:dx*dx+dz*dz});
    }
    batch.sort((a,b)=>a.d-b.d);
    let queries=0;
    for (const {mesh,d} of batch) {
      if (stationary && !mesh.query && mesh.measured!==pose && queries<12 && d>(terrain.step*48)**2) {
        this.commands.flush();
        mesh.query=gl.createQuery();mesh.queryAt=pose;
        gl.bindVertexArray(null);
        gl.colorMask(false,false,false,false);
        gl.depthMask(false);
        gl.disable(gl.CULL_FACE);
        bind(this.box);
        gl.uniform3f(this.box.uniform("corner"),mesh.x-eye[0],mesh.low-eye[1],mesh.z-eye[2]);
        gl.uniform3f(this.box.uniform("extent"),mesh.extentX,mesh.high-mesh.low,mesh.extent);
        gl.beginQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE,mesh.query);
        gl.drawArrays(gl.TRIANGLES,0,36);
        gl.endQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE);
        gl.colorMask(true,true,true,true);
        gl.depthMask(true);
        gl.enable(gl.CULL_FACE);
        gl.useProgram(this.fill.result);
        queries++;
      }
      this.commands.submit(mesh,mesh.opaque,eye);
    }
    this.commands.flush();
    gl.enable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.depthMask(false);
    this.hasWater=false;
    for (const {mesh} of batch.reverse()) {
      if (mesh.transparent.size) this.hasWater=true;
      this.commands.submit(mesh,mesh.transparent,eye);
    }
    this.commands.flush();
    gl.bindVertexArray(null);
    if (cursor && terrain.step===1) {
      bind(this.line);
      gl.uniform3f(this.line.uniform("box"),cursor.x-eye[0],cursor.y-eye[1],cursor.z-eye[2]);
      gl.uniform3fv(this.line.uniform("line"),cursor.tint||[1.,.967,.75]);
      gl.drawArrays(gl.LINES,0,24);
    }
    gl.depthMask(true);
    this.seal();
    this.queries=queries>0;
    return !stationary;
  }

  close() {
    this.events.abort();
    this.park();
    this.gl?.getExtension("WEBGL_lose_context")?.loseContext();
    this.gl=this.suspend=this.rebuild=this.failed=null;
  }
}
