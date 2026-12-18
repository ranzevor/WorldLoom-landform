import {camera,spatialViews,lookAt,zoomCamera,dragPointer,drawSpace,sphereMap,surfaceLayers,SurfaceTexture} from "/play/sdk/v1/geography.js";
import {mod,clamp,radians} from "./cells.js";

export class Globe {
  constructor(canvas,controls,data,request,signal,picked) {
    this.canvas=canvas;
    this.context=canvas.getContext("2d");
    this.data=data;
    this.frame=spatialViews(data.fields,data.layers,data.application).find(v=>v.id===data.config.orbit);
    if (!this.frame) throw Error("作品未绑定轨道视角");
    this.texture=new SurfaceTexture(controls,()=>this.paint(),signal);
    this.view=camera(this.frame);
    this.pick=picked;
    this.request=request;
    this.hits=[];
    this.visible=false;
    this.threshold=data.config.camera.into;
  }
  configure(key) {
    if (this.paused || !this.visible) return;
    const {projection,config,application,layers}=this.data;
    this.texture.configure(this.frame,surfaceLayers(layers,application),key??projection,this.request,config.mapLayer);
  }
  show(geo,key) {
    this.visible=true;
    this.paused=document.hidden;
    this.configure(key);
    this.view=camera(this.frame);
    if (geo) this.locate(geo);
    else {
      this.texture.clearSelection();
      this.paint();
    }
  }
  hide() {
    this.visible=false;
    this.pause();
  }
  resume(key) {
    if (!this.visible || !this.paused) return;
    this.paused=false;
    this.configure(key);
    this.paint();
  }
  pause() {
    this.paused=true;
    this.texture.clear();
    this.data.workload.release();
    this.hits.length=0;
    this.canvas.width=this.canvas.height=1;
  }
  locate(geo) {
    const {longitude,latitude}=geo;
    lookAt(this.frame,this.view,null,[longitude*radians,latitude*radians]);
    this.pin(geo);
    this.paint();
  }
  pin({longitude,latitude}) {
    this.texture.clearSelection();
    this.texture.pin={u:mod(longitude+180,360)/360,v:clamp((90-latitude)/180,0,1)};
    this.texture.report();
  }
  centre() {
    const w=this.canvas.clientWidth,h=this.canvas.clientHeight;
    const q=sphereMap(this.frame,this.view,w,h).unproject(w/2,h/2);
    return q && {longitude:mod(q[0]/radians+180,360)-180,latitude:q[1]/radians};
  }
  selected() {
    const {location}=this.texture;
    if (location) {
      const w=this.canvas.clientWidth,h=this.canvas.clientHeight;
      const [x,y,z]=sphereMap(this.frame,this.view,w,h).project(location);
      if (z>=0 && x>=0 && y>=0 && x<=w && y<=h)
        return {longitude:location[0]/radians,latitude:location[1]/radians};
    }
    return this.centre();
  }
  click(x,y) {
    const w=this.canvas.clientWidth,h=this.canvas.clientHeight;
    this.texture.pick(x,y,this.frame,this.view,w,h);
    if (!this.texture.location) return;
    const [lon,lat]=this.texture.location;
    this.pick({longitude:lon/radians,latitude:lat/radians});
  }
  drag(from,to,device,base) {
    const {clientWidth:w,clientHeight:h}=this.canvas;
    dragPointer(this.frame,this.view,base,from,to,device,w,h);
    this.paint();
  }
  zoom(factor,point) {
    const {clientWidth:w,clientHeight:h}=this.canvas;
    const old={...this.view},next=clamp(old.scale*factor,1,this.threshold);
    if (factor>1 && old.scale>=this.threshold-.001) return this.selected();
    zoomCamera(this.frame,this.view,old,next,w,h,{location:this.texture.location,entities:this.data.entities},point,point);
    this.paint();
  }
  paint() {
    if (!this.visible || this.paused || document.hidden) return;
    const el=this.canvas,ctx=this.context,w=el.clientWidth,h=el.clientHeight;
    if (!w || !h) return;
    const d=Math.min(2,window.devicePixelRatio||1);
    if (el.width!==Math.round(w*d) || el.height!==Math.round(h*d)) {
      el.width=Math.round(w*d);el.height=Math.round(h*d);
    }
    this.hits.length=0;
    ctx.setTransform(el.width/w,0,0,el.height/h,0,0);
    const {entities,links}=this.data;
    drawSpace(ctx,{frame:this.frame,view:this.view,w,h,entities,links:links||[],hits:this.hits,texture:this.texture});
  }
}
