import {panel,cube} from "./panel.js";
import {Changes,provenance,physical,ceiling,clamp,floor,mod,natural,radians,solid,toCell,toGeo,topOf} from "./cells.js";
import {Terrain} from "./stream.js";
import {Scene,direction} from "./scene.js";
import {Observer} from "./observer.js";
import {catalog,coordinates,readings,adjacent,LocalMap} from "./atlas.js";
import {Globe} from "./globe.js";
import {controls} from "./input.js";

const compact=n=>Number(n.toFixed(2)).toLocaleString("zh-CN",{maximumFractionDigits:2});
const tools=["inspect","dig","put","restore"];
const modes=["globe","ground","section","walk"];
const panels=["materials","searchPanel","guide"];
const setText=(node,text)=>{if (node.textContent!==text) node.textContent=text;};

class Explorer {
  constructor(element,data,signal) {
    this.host=element;
    this.data=data;
    this.config=data.config;
    this.session=new AbortController();
    this.signal=this.session.signal;
    signal.throwIfAborted();
    signal.addEventListener("abort",()=>this.close(),{once:true,signal:this.signal});
  }

  async start() {
    const {host:element,data}=this;
    const {root,view,byID,styleReady}=panel(element,this.signal);
    this.root=root;this.$=byID;this.view=view;
    await styleReady;
    this.signal.throwIfAborted();
    this.places=catalog(data);
    this.edits=new Changes(data);
    this.history=[];this.future=[];
    this.level=data.level;
    this.savedLevel=data.level;
    this.remote=false;
    this.stamp=0;
    this.material=this.config.material;
    this.selected=null;
    this.tool="inspect";
    this.cut=this.orbit=this.saving=false;
    this.dry=false;
    this.suspended=false;
    this.dirty=false;
    this.first=true;
    this.lastMap=0;
    this.lastPaint=0;
    this.changed=true;
    this.motion=matchMedia("(prefers-reduced-motion:reduce)");
    const $=this.$;
    this.scene=new Scene($("land"),this.config);
    this.terrain=new Terrain(this.config,this.edits,data.workload,this.scene,()=>{
      this.changed=true;
      this.observer?.arrive();
      this.wake();
    },error=>this.failure(error,true));
    this.observer=new Observer(this.terrain,this.config);
    this.globe=new Globe($("planet"),$("mapControls"),data,data.sample,this.signal,p=>this.pickPlanet(p));
    this.map=new LocalMap($("map"),this.terrain,this.config);
    this.bind();
    controls(this,this.signal);
    this.view.hidden=false;
    if (this.config.entry==="globe") {
      this.orbit=true;
      this.name=this.config.title;
      this.sync();
      this.globe.show(null,++this.stamp);
      this.orbitalPosition=this.globe.centre();
      this.trackPlanet();
      this.$("planet").focus({preventScroll:true});
    } else this.visit(this.config.start);
    const refresh=()=>this.wake();
    for (const name of ["pointermove","pointerdown","pointerup","pointerleave","wheel","input","change","click"])
      this.root.addEventListener(name,refresh,{capture:true,passive:true,signal:this.signal});
    for (const name of ["keydown","keyup","resize","focus"])
      window.addEventListener(name,refresh,{capture:true,signal:this.signal});
    const visibility=()=>{
      if (this.signal.aborted) return;
      this.suspended=document.hidden;
      if (this.suspended) {
        cancelAnimationFrame(this.frameID);
        this.frameID=null;
        clearTimeout(this.nextPaint);
        this.repeating=false;
        this.stopReading();
        if (this.orbit) this.globe.pause();
        else this.terrain.pause();
        return;
      }
      if (this.orbit) this.globe.resume(++this.stamp);
      else this.terrain.resume();
      this.wake();
    };
    document.addEventListener("visibilitychange",visibility,{signal:this.signal});
    window.addEventListener("pageshow",visibility,{signal:this.signal});
    if (document.hidden) visibility();
    else this.wake();
  }

  wake(delay=0) {
    if (this.signal.aborted || this.suspended || document.hidden || this.frameID || this.view.hidden) return;
    clearTimeout(this.nextPaint);
    if (delay) {
      this.nextPaint=setTimeout(()=>this.wake(),delay);
      return;
    }
    this.frameID=requestAnimationFrame(t=>this.tick(t));
  }

  close() {
    if (this.signal.aborted) return;
    this.session.abort();
    this.stopReading();
    cancelAnimationFrame(this.frameID);
    clearTimeout(this.nextPaint);
    clearTimeout(this.noticeTimer);
    clearTimeout(this.sliceTimer);
    try {
      this.globe?.hide();
      if (this.terrain) this.terrain.close();
      else this.scene?.close();
    } finally {
      this.data.transactions.release();
      this.data.workload.release();
      this.root?.replaceChildren();
      this.host.remove();
    }
  }

  applyControls(profile) {
    for (const id of modes) this.$(id).hidden=profile.modes?.includes(id)===false;
    for (const id of tools) this.$(id).hidden=profile.tools?.includes(id)===false;
    this.$("palette").hidden=this.$("put").hidden;
    this.$("lighting").hidden=this.orbit||profile.lighting===false;
  }

  synchronize() {
    this.history.length=0;
    this.future.length=0;
    this.edits.reset();
    this.unselect();
    this.level=this.data.level;
    this.savedLevel=this.level;
    this.updateState();
    this.places=catalog(this.data);
    this.terrain.reload(!this.orbit);
    this.wake();
    if (this.orbit) {
      this.globe.configure(++this.stamp);
      this.globe.paint();
    }
  }

  approach(hit) {
    if (!hit || !this.observer.ready) return;
    const eye=this.observer;
    this.unselect();
    const x=hit.x+.5,z=hit.z+.5;
    eye.pivot=[x,hit.y+1,z];
    eye.follow=true;
    eye.distance=eye.settings.detail;
    eye.pitch=eye.settings.pitch*radians;
    eye.ready=false;
    this.terrain.focus(x,z,eye.distance,true);
    eye.arrive();
    this.first=true;
    this.name=this.placeName(toGeo(x,z,this.config.width));
    this.sync();
  }

  updateScale() {
    const c=this.observer.target();
    const remote=this.terrain.step>1 || (c && this.terrain.coverage.find(c[0],c[2])?.stepX>1);
    if (this.remote!==remote) {
      this.remote=remote;
      if (remote) {
        this.tool="inspect";
        this.$("detail").hidden=true;
      } else this.observer.keepSight();
      this.sync();
    }
    const el=this.$("scale");
    el.hidden=!remote || this.orbit;
    if (remote) {
      const meters=this.terrain.step*2*Math.PI*this.config.radius/this.config.width;
      setText(el,"南北 "+(meters>=1000?compact(meters/1000)+" km":compact(meters)+" m")+" / 格 · 双击靠近");
      setText(this.$("hint"),"滚轮连续缩放 · 右键平移 · Home 地球全貌");
    }
  }

  failure(error,retry=false) {
    const node=this.$("alert");
    node.querySelector("span").textContent=error.message||String(error);
    node.hidden=false;
    this.$("retry").hidden=!retry;
    if (retry) this.$("loading").hidden=true;
  }

  notify(text) {
    const node=this.$("receipt");
    node.hidden=false;node.textContent=text;
    clearTimeout(this.noticeTimer);
    this.noticeTimer=setTimeout(()=>{node.hidden=true;},2700);
  }

  bind() {
    const {$,signal,config,data}=this;
    $("level").min=floor;
    $("level").max=ceiling;
    $("title").textContent=config.title;
    $("source").textContent=config.notes;
    for (const source of config.attribution||[]) {
      const notice=document.createElement("p");
      notice.textContent=source;
      $("attribution").append(notice);
    }
    for (const item of config.credits) {
      const label=document.createElement("span");
      label.textContent=item;
      $("origins").append(label);
    }
    $("return").onclick=()=>data.exit();
    if (data.play) {
      $("return").title="游玩菜单";
      $("return").setAttribute("aria-label","游玩菜单");
      $("save").title="选择考察员";
      $("save").setAttribute("aria-label","选择考察员");
      $("save").querySelector("span").textContent="角色";
    }
    $("retry").onclick=()=>{$("alert").hidden=true;this.terrain.retry();};
    $("save").onclick=()=>data.play?data.roles():this.save();
    $("openSearch").onclick=()=>{
      this.toggle("searchPanel");
      if (!$("searchPanel").hidden) {
        const pos=this.currentGeo();
        $("longitude").value=pos.longitude.toFixed(6);
        $("latitude").value=pos.latitude.toFixed(6);
        $("query").value="";
        this.listPlaces();
        $("query").focus();
      }
    };
    $("query").oninput=()=>this.listPlaces();
    $("query").onkeydown=e=>{if (e.key==="Enter") $("places").querySelector("button")?.click();};
    $("coordinate").onsubmit=e=>{
      e.preventDefault();
      this.jump({longitude:$("longitude").valueAsNumber,latitude:$("latitude").valueAsNumber});
    };
    for (const id of modes) $(id).onclick=()=>this.mode(id==="walk" && this.observer.walking?"ground":id);
    for (const id of tools) $(id).onclick=()=>this.setTool(id);
    $("north").onclick=()=>{
      if (this.orbit) this.globe.locate(this.currentGeo());
      else {this.observer.yaw=0;this.observer.keepSight();}
    };
    $("in").onclick=()=>this.zoom(1.35);
    $("out").onclick=()=>this.zoom(1/1.35);
    $("home").onclick=()=>{
      if (this.orbit) return this.mode("globe");
      if (this.observer.walking) this.mode("ground");
      if (this.selected) this.observer.centre(this.selected);
      else this.observer.follow=true;
      this.observer.reset();
      this.observer.keepSight();
    };
    $("sun").onclick=()=>{
      this.scene.sunset=!this.scene.sunset;
      $("sun").setAttribute("aria-pressed",String(this.scene.sunset));
    };
    $("lamp").onclick=()=>{
      this.scene.light=!this.scene.light;
      $("lamp").setAttribute("aria-pressed",String(this.scene.light));
    };
    $("help").onclick=()=>this.toggle("guide");
    $("full").hidden=!document.fullscreenEnabled;
    $("full").onclick=async()=>{
      try {if (document.fullscreenElement) await document.exitFullscreen();else await this.host.requestFullscreen();}
      catch (e) {this.failure(e);}
    };
    $("palette").onclick=()=>this.toggle("materials");
    $("undo").onclick=()=>this.undo(false);
    $("redo").onclick=()=>this.undo(true);
    $("overview").onclick=event=>{
      if (this.orbit || this.observer.walking) return;
      const {x,z}=this.map.target(event);
      const y=this.observer.level(x+.5,z+.5);
      if (y===null) return;
      this.unselect();
      this.observer.pivot=[x+.5,y,z+.5];
      this.observer.follow=true;
      this.observer.keepSight();
    };
    $("centerOn").onclick=()=>{
      if (!this.selected) return;
      this.observer.leave();
      this.observer.centre(this.selected);
      this.sync();
    };
    $("stepOn").onclick=()=>this.mode("walk");
    $("landHere").onclick=()=>this.mode("ground");
    $("level").onchange=()=>this.changeLevel($("level").valueAsNumber);
    $("slice").oninput=()=>this.changeLevel($("slice").valueAsNumber,true);
    $("slice").onchange=()=>this.applySlice();
    $("lower").onclick=()=>this.changeLevel(this.level-1);
    $("higher").onclick=()=>this.changeLevel(this.level+1);
    $("dry").onclick=()=>{this.dry=!this.dry;this.applySlice();};
    $("land").addEventListener("webglcontextlost",()=>this.notify("正在重新连接绘图设备"),{signal});
    this.root.querySelectorAll(".dismiss").forEach(button=>{
      button.onclick=()=>{
        const owner=button.closest("section,#alert");
        owner.hidden=true;
        if (owner.id==="detail") this.stopReading();
      };
    });
    for (const id of config.palette) {
      const material=config.materials[id];
      const item=document.createElement("button");
      item.dataset.id=id;
      item.title=material.name;
      item.append(cube(material),material.name);
      item.onclick=()=>this.choose(id);
      $("swatches").append(item);
    }
    this.drawPalette();
    window.addEventListener("resize",()=>this.globe.paint(),{signal});
    window.addEventListener("beforeunload",event=>{
      if (this.dirty || this.saving) {event.preventDefault();event.returnValue="";}
    },{signal});
  }

  toggle(id) {
    const opening=this.$(id).hidden;
    this.dismissPopups(true);
    this.$(id).hidden=!opening;
    this.observer.keys.clear();
  }
  dismissPopups(details=false) {
    let closed=false;
    for (const id of panels) {
      if (!this.$(id).hidden) {this.$(id).hidden=true;closed=true;}
    }
    if (details && !this.$("detail").hidden) {
      this.$("detail").hidden=true;this.stopReading();closed=true;
    }
    return closed;
  }
  stopReading() {
    this.probe?.abort();
    this.probe=null;
  }
  unselect() {
    this.stopReading();
    this.selected=null;
    this.observer.anchor=null;
    this.$("detail").hidden=true;
  }
  drawPalette() {
    const {$,config}=this;
    const mat=config.materials[this.material];
    $("palette").querySelector("span").replaceChildren(cube(mat));
    $("palette").querySelector("strong").textContent=mat.name;
    for (const node of $("swatches").children)
      node.setAttribute("aria-pressed",String(Number(node.dataset.id)===this.material));
  }
  choose(id) {
    if (!this.config.palette.includes(id)) return this.notify("此材质不在可放置列表内");
    this.material=id;this.drawPalette();this.setTool("put");
  }
  setTool(id) {
    this.dismissPopups(true);
    if (this.remote && id!=="inspect") return this.notify("请先双击进入地表");
    this.tool=id;
    this.sync();
  }
  listPlaces() {
    const $=this.$,text=$("query").value.trim().toLocaleLowerCase();
    $("places").replaceChildren();
    for (const place of this.places) {
      if (text && !place.name.toLocaleLowerCase().includes(text)) continue;
      const button=document.createElement("button"),name=document.createElement("span"),geo=document.createElement("small");
      name.textContent=place.name;geo.textContent=coordinates(place,2);
      button.append(name,geo);
      button.onclick=()=>this.jump(place);
      $("places").append(button);
    }
    if (!$("places").children.length) $("places").textContent="没有同名地点，可输入经纬度前往。";
    $("places").scrollTop=0;
  }

  jump(place) {
    this.dismissPopups(true);
    if (this.orbit) {
      this.globe.locate(place);
      this.pickPlanet(place);
    } else this.visit(place);
  }
  visit(place,descending=false) {
    const geo=toCell(place.longitude,place.latitude,this.config.width);
    this.dismissPopups(true);
    this.unselect();
    this.pointer=null;
    this.name=place.name||this.placeName(place);
    this.afterLoad=null;
    this.globe.hide();
    this.orbit=this.cut=this.dry=false;
    this.first=true;
    this.$("alert").hidden=true;
    clearTimeout(this.sliceTimer);
    this.terrain.cancel();
    this.terrain.failed=false;
    this.terrain.slice(ceiling,false);
    this.observer.travel(geo.x,geo.z,descending);
    this.terrain.load();
    this.lastPlace=place;
    this.$("scale").hidden=true;
    this.$("location").hidden=true;
    this.changed=true;
    this.sync();
    this.$("land").focus({preventScroll:true});
  }
  placeName(geo) {
    const match=this.places.find(entry=>Math.abs(entry.latitude-geo.latitude)<.001 &&
      Math.abs(mod(entry.longitude-geo.longitude+180,360)-180)<.001);
    return match?.name||"地图选点";
  }
  currentGeo() {
    if (this.orbit) return this.globe.selected()||this.orbitalPosition||this.globe.centre();
    const p=this.observer.target();
    return toGeo(p[0],p[2],this.config.width);
  }
  pickPlanet(geo) {
    this.orbitalPosition=geo;
    this.name=geo.name||this.placeName(geo);
    this.trackPlanet();
  }
  trackPlanet() {
    const geo=this.currentGeo(),$=this.$;
    if (!geo) return;
    $("geo").textContent=coordinates(geo);
    $("place").textContent=this.globe.texture.location?this.placeName(geo):this.config.title;
    $("habitat").textContent="轨道 · "+this.globe.view.scale.toFixed(1)+"×";
  }

  mode(next) {
    const {$,observer,terrain}=this;
    this.dismissPopups(true);
    this.pointer=null;
    clearTimeout(this.sliceTimer);
    if (next==="globe") {
      const pos=this.orbit?this.currentGeo():this.selected?
        toGeo(this.selected.x+.5,this.selected.z+.5,this.config.width):this.currentGeo();
      this.afterLoad=null;
      observer.leave();
      this.terrain.park();
      this.repeating=false;
      this.unselect();
      this.leaveAt=performance.now();
      this.orbitalPosition=pos;
      this.orbit=true;this.cut=false;
      this.$("scale").hidden=true;
      this.sync();
      this.globe.show(pos,++this.stamp);
      if (this.zoomingOut) {
        this.globe.zoom(this.config.camera.into);
        this.zoomingOut=false;
      }
      this.trackPlanet();
      $("planet").focus({preventScroll:true});
      return;
    }
    if (this.orbit) {
      this.visit(this.currentGeo());
      if (next!=="ground" && !observer.ready) {this.afterLoad=next;return;}
    }
    if (!observer.ready) {this.afterLoad=next;return;}
    if (this.terrain.step>1) {
      const [x,y,z]=observer.pivot;
      this.approach(this.selected||{x:Math.floor(x),y:Math.floor(y)-1,z:Math.floor(z)});
      this.afterLoad=next;
      return;
    }
    this.afterLoad=null;
    if (next==="walk") {
      const hit=this.selected;
      if (hit && solid(terrain.block(hit.x,hit.y+1,hit.z))) {
        this.notify("选中的方块上方没有站立空间");
        return;
      }
      const success=observer.walk(hit?[hit.x+.5,hit.y+1,hit.z+.5]:null);
      if (!success) return this.notify("这里没有足够的落脚空间");
      this.unselect();
      this.tool="inspect";
    } else {
      observer.leave();
      if (next==="section") {
        const p=observer.pivot;
        const c=terrain.column(Math.floor(p[0]),Math.floor(p[2]));
        if (!this.cut && c) {
          const base=this.selected?.y??c.top;
          this.sliceBase=base;
          this.cut=true;
          this.dry=true;
          this.changeLevel(this.level>=base-80 && this.level<=base+24?this.level:base-4);
        }
      } else {
        this.cut=this.dry=false;
        this.applySlice();
      }
    }
    this.sync();
    $("land").focus({preventScroll:true});
  }

  changeLevel(value,defer=false) {
    if (this.saving) return;
    this.requestID=null;
    if (!Number.isFinite(value)) {
      this.$("level").value=this.level;
      return;
    }
    const $=this.$;
    this.level=clamp(Math.round(value),floor,ceiling);
    const base=this.sliceBase??this.level;
    $("slice").min=Math.max(floor,Math.min(this.level,base-80));
    $("slice").max=Math.min(ceiling,Math.max(this.level,base+24));
    $("slice").value=$("level").value=this.level;
    $("altitude").textContent=compact(this.level*this.config.rise)+" m";
    $("lower").disabled=this.level<=floor;
    $("higher").disabled=this.level>=ceiling;
    this.updateState();
    clearTimeout(this.sliceTimer);
    if (defer) this.sliceTimer=setTimeout(()=>this.applySlice(),90);
    else this.applySlice();
  }
  applySlice() {
    clearTimeout(this.sliceTimer);
    this.unselect();
    this.terrain.slice(this.cut?this.level:ceiling,this.cut&&this.dry);
    this.$("dry").setAttribute("aria-pressed",String(!this.dry));
    this.observer.follow=true;
    const p=this.observer.pivot;
    p[1]=this.observer.level(p[0],p[2])??p[1];
    this.observer.keepSight();
    this.changed=true;
  }
  sync() {
    this.wake();
    const {$,orbit,cut,observer,tool,view}=this;
    const walk=observer.walking;
    view.classList.toggle("orbit",orbit);
    view.classList.toggle("remote",this.remote && !orbit);
    view.classList.toggle("cut",cut);
    $("land").hidden=orbit;
    $("planet").hidden=!orbit;
    $("lighting").hidden=orbit;
    $("mapControls").hidden=!orbit;
    $("sectionBar").hidden=!cut||orbit||walk;
    $("tools").hidden=orbit;
    $("landHere").hidden=!orbit;
    $("pad").hidden=!walk;
    $("cursor").hidden=!walk;
    $("overview").disabled=walk;
    if (orbit) $("location").hidden=false;
    $("in").disabled=$("out").disabled=walk;
    $("place").textContent=this.name;
    $("loading").hidden=orbit;
    $("hover").hidden=true;
    const current=orbit?"globe":walk?"walk":cut?"section":"ground";
    for (const id of modes) $(id).setAttribute("aria-pressed",String(current===id));
    for (const id of tools) $(id).setAttribute("aria-pressed",String(tool===id));
    const mobile=matchMedia("(pointer:coarse)").matches;
    $("hint").textContent=orbit?
      (mobile?"轻触选点 · 双指缩放 · 双击进入地表":"单击选点 · 滚轮缩放 · 双击进入地表"):
      walk?(mobile?"滑动转向 · 触碰方块操作":"WASD 移动 · 空格跳跃或上浮 · Esc 退出"):
      tool==="inspect"?(mobile?"单指转动 · 双指缩放 · 轻触勘察":"左键旋转 · 右键平移 · 滚轮缩放 · 单击勘察"):
      tool==="dig"?"点击挖掘 · 中键取样 · Ctrl Z 撤销":
      tool==="restore"?"点击已改动的方块或挖空处的邻面以还原":"点击方块表面放置 · 中键取样";
    this.updateState();
  }

  zoom(factor,point) {
    if (this.orbit) {
      if (factor<1 && performance.now()<this.leaveAt+240) return;
      const to=this.globe.zoom(factor,point);
      if (to) this.visit(to,true);
      else this.trackPlanet();
    } else if (this.observer.ready && this.observer.zoom(1/factor)) {
      this.zoomingOut=true;this.mode("globe");
    }
  }
  doubleTap(p) {
    if (this.orbit) {
      this.globe.click(p.x,p.y);
      if (this.globe.texture.pin) this.visit(this.currentGeo());
    } else if (!this.observer.walking) {
      const hit=this.hit(p);
      if (hit && (this.remote || hit.step>1 || hit.stepX>1)) {this.approach(hit);return;}
      if (hit) {
        this.observer.centre(hit);
        this.observer.zoom(.63);
        this.unselect();
      }
    }
  }
  hit(point) {
    if (!this.observer.ready) return null;
    const land=this.$("land"),w=land.clientWidth,h=land.clientHeight;
    const frame=this.observer.frame();
    const ray=point?direction(frame,point.x,point.y,w,h):frame.ray;
    return this.terrain.pick(frame.eye,ray,false,this.observer.walking?9:150);
  }

  click(point,button) {
    if (!this.observer.ready) return;
    const hit=this.hit(point);
    if (!hit) {if (!button) this.unselect();return;}
    if (button===1 && !this.remote) {this.choose(hit.block);return;}
    if (this.remote || hit.stepX>1) {
      if (!button) {
        this.selected=hit;this.observer.anchor=hit.point;
        this.inspect(hit);
      }
      return;
    }
    if (button===2) {
      if (this.observer.walking) this.build(hit,"put");
      else this.unselect();
      return;
    }
    if (this.tool==="inspect") {
      this.selected=hit;
      this.observer.anchor=hit.point;
      this.inspect(hit);
    } else this.build(hit,this.tool);
  }

  async inspect(hit) {
    const {$,config,terrain}=this;
    this.stopReading();
    const c=terrain.column(hit.x,hit.z),mat=config.materials[hit.block];
    const geo=toGeo(hit.x+.5,hit.z+.5,config.width);
    const name=c.changes?.has(hit.y)?mat.name+" · 已改造":mat.name;
    $("detail").hidden=false;
    $("blockName").replaceChildren(cube(mat),name);
    $("coordinates").textContent=coordinates(geo,5);
    $("measure").replaceChildren();
    const pair=(label,value)=>{
      const dt=document.createElement("dt"),dd=document.createElement("dd");
      dt.textContent=label;dd.textContent=value;
      $("measure").append(dt,dd);
      return dd;
    };
    const distance=2*Math.PI*config.radius/config.width*(c.step||1);
    pair("地表类型",config.biomes[c.biome].name);
    pair("显示间距",compact(distance*c.stepX/c.step*terrain.east)+" × "+compact(distance)+" m");
    if (c.step===1 && c.stepX===1) pair("体素坐标",[c.x,hit.y,c.z].join(" · "));
    pair("选中高度",compact(hit.y*config.rise)+" m");
    if (c.depth) {
      pair("水面高程",compact((c.top+c.depth)*config.rise)+" m");
      pair("水底拟合",compact(c.top*config.rise)+" m");
      pair("水深估算",compact(c.depth*config.rise)+" m");
    } else pair("地形高程",compact(c.top*config.rise)+" m");
    if (c.structure) pair("建筑高度估算",compact(c.structure*config.rise)+" m");
    if (c.deck) pair("桥面高程估算",compact((c.top+c.deck)*config.rise)+" m");
    if (c.low<=c.high) pair("地下空腔",c.low+" 至 "+c.high+" 层");
    $("gotoTarget").hidden=this.observer.walking;
    const status=pair("基础数据","读取中…");
    const work=this.probe=new AbortController();
    try {
      const entries=await readings(this.data.sample,config,{...hit,step:c.step,stepX:c.stepX},work.signal);
      if (work.signal.aborted) return;
      status.previousElementSibling.remove();
      status.remove();
      for (const [key,value] of entries) {
        const meta=this.data.layers.find(l=>l.id===key);
        if (key===config.reference) {
          const code=provenance(value);
          pair("地理依据",config.origins[code]||config.origins[0]);
          if (c.structure) pair("建筑轮廓","街区与地块拟合");
          if (c.deck) pair("桥梁位置","交通线与水域交会");
          pair("高程格网",config.elevationPitch);
          if (c.depth && (c.biome===13 || c.biome===30)) pair("水深依据","岸线与水域宽度拟合");
        } else {
          const text=meta.unit?compact(value)+" "+meta.unit:compact(value);
          pair(config.sourceNames[key]||meta.title,text);
        }
      }
    } catch (e) {
      if (!work.signal.aborted) status.textContent=e.message;
    }
  }

  async build(hit,tool) {
    if (this.saving) return;
    const {x,y,z}=adjacent(hit,this.terrain,tool);
    const col=this.terrain.column(x,z);
    if (col && (col.step>1 || col.stepX>1)) return this.notify("请先靠近此处，再编辑方块");
    if (!col || y<=floor+1 || y>ceiling) return this.notify("此处超出了可编辑的地表范围");
    if (y>this.terrain.cap) return this.notify("请向上调整剖面，露出要放置的层");
    if (tool==="put" && this.observer.intersects(x,y,z)) return this.notify("请先离开放置位置");
    const before=this.edits.get(x,y,z);
    let after=tool==="restore"?-1:tool==="dig"?0:this.material;
    if (after===natural(col,y)) after=-1;
    if (after===before) return this.notify(tool==="restore"?"该位置已是原貌":"方块没有变化");
    if (tool==="restore" && this.observer.intersects(x,y,z) && solid(natural(col,y)))
      return this.notify("请先离开还原位置");
    const action={x,y,z,after,before};
    if (!await this.commit(action,after)) return;
    this.future.length=0;
    this.history.push(action);
    this.updateState();
  }

  async commit(action,material) {
    const {x,y,z}=action;
    const index=this.edits.slice(x,z),signal=this.session.signal;
    let base,accepted=false;
    this.saving=true;
    this.updateState();
    try {
      base=await this.edits.pin(index,signal);
      if (this.data.play) {
        const revision=await this.data.act({...physical(x,z,this.config.width),level:y,material});
        this.data.revision=revision;
        accepted=true;
      }
      this.edits.apply(x,y,z,material,base);
      this.requestID=null;
      this.unselect();
      this.terrain.modified(x,z,this.data.play);
      this.changed=true;
      return true;
    } catch (error) {
      if (accepted) {
        // The host has committed. A presentation failure must never cause
        // another action or make undo lose the successful operation.
        this.terrain.reload(!this.orbit);
        this.notify("改动已生效，正在重新载入当前视图");
        return true;
      }
      if (!signal.aborted) this.failure(error);
      return false;
    } finally {
      if (base) this.edits.unpin(index);
      this.saving=false;
      this.updateState();
    }
  }

  async undo(redo) {
    if (this.saving) return;
    const source=redo?this.future:this.history,dest=redo?this.history:this.future;
    const action=source.at(-1);
    if (!action) return;
    const material=redo?action.after:action.before;
    if (this.observer.intersects(action.x,action.y,action.z) && material!==0)
      return this.notify("请先离开要恢复的方块");
    if (!await this.commit(action,material)) return;
    dest.push(source.pop());
    this.updateState();
  }

  updateState() {
    const {$,data,saving}=this;
    this.terrain.historyBytes=(this.history.length+this.future.length)*112;
    this.dirty=!data.play && (this.edits.changed>0 || this.level!==this.savedLevel);
    $("undo").disabled=saving||!this.history.length;
    $("redo").disabled=saving||!this.future.length;
    $("version").textContent="r"+data.revision+(this.dirty?" •":"");
    $("save").classList.toggle("pending",saving);
    $("save").disabled=saving||(!this.dirty && !data.play);
    if (!data.play) $("save").querySelector("span").textContent=saving?"保存中":"保存";
  }

  async save() {
    if (this.saving || !this.dirty) return;
    const delta=this.edits.changes(),plane=this.level;
    const request=this.requestID??=crypto.randomUUID();
    this.saving=true;
    this.updateState();
    try {
      const saved=await this.data.save(delta,plane,request);
      this.data.revision=saved.revision;
      this.edits.accept(delta);
      this.terrain.revisionChanged();
      this.savedLevel=plane;
      this.requestID=null;
      if (this.orbit) {this.globe.configure(++this.stamp);this.globe.paint();}
      this.$("alert").hidden=true;
      if (saved.merged) {
        this.synchronize();
        this.notify("已合并其他位置的改动 · 修订 "+this.data.revision);
      } else this.notify("作品已保存 · 修订 "+this.data.revision);
    } catch (e) {
      this.failure(e);
    } finally {
      this.saving=false;
      this.updateState();
    }
  }

  positionReadout() {
    const {$,observer,config}=this;
    const p=observer.target(),col=this.terrain.column(Math.floor(p[0]),Math.floor(p[2]));
    if (!col) return;
    $("location").hidden=false;
    const geo=toGeo(p[0],p[2],config.width);
    const biome=config.biomes[col.biome];
    setText($("geo"),coordinates(geo));
    setText($("habitat"),biome.name);
    let value=col.top,label="地表 ";
    if (observer.walking) {value=Math.floor(p[1]-observer.eyeHeight+.01);label="脚下 ";}
    else if (this.cut) {value=topOf(col,this.terrain.cap,this.terrain.dry,true);label="剖面 ";}
    else if (col.deck) {value+=col.deck;label="桥面约 ";}
    else if (col.depth) {value+=col.depth;label="水面 ";}
    else if (col.structure) {value=col.structure;label="楼高约 ";}
    else if (col.changes) value=topOf(col,this.terrain.cap,this.terrain.dry,true);
    setText($("elevation"),label+compact(value*config.rise)+" m");
    const span=360/config.width*radians*this.terrain.east*config.radius;
    setText($("gridScale"),"东西 "+compact(span*col.stepX)+" m/格");
    $("dial").style.transform="rotate("+(-observer.yaw)+"rad)";
    $("location").querySelector(".dot").style.background=biome.color;
    this.map.update(p,observer.yaw,this.changed);
    this.changed=false;
  }

  tick(now) {
    this.frameID=null;
    if (this.orbit || this.suspended || document.hidden || !this.scene.ready) return;
    const {$,observer,terrain}=this;
    const gap=now-this.lastPaint;
    const dt=Math.min(.075,Math.max(.001,gap/1000));
    terrain.drain(now,this.repeating || gap<28?gap:0);
    this.repeating=false;
    if (terrain.uploads.size) {
      this.repeating=true;
      this.wake();
    }
    this.lastPaint=now;
    observer.arrive();
    const [ready,total]=terrain.progress();
    if (ready===total && !terrain.unavailable.size && !$("retry").hidden) $("alert").hidden=true;
    const loading=$("loading");
    loading.classList.toggle("first",this.first && !ready);
    loading.hidden=(ready===total && ready>0) || !$("alert").hidden;
    if (!loading.hidden) {
      setText(loading.querySelector("span"),observer.ready?"地形区块  "+ready+" / "+total:"正在生成地表");
      loading.querySelector("progress").value=ready/Math.max(1,total);
    }
    if (!observer.ready || (!ready && !terrain.transition.size)) return;
    this.updateScale();
    if (this.afterLoad) {
      const next=this.afterLoad;this.afterLoad=null;
      this.mode(next);this.wake();return;
    }
    this.first=false;
    observer.step(dt);
    const frame=observer.frame();
    const over=this.pointer || observer.walking ? this.hit(this.pointer):null;
    const cursor=over?adjacent(over,terrain,this.tool):this.selected;
    if (over && $("detail").hidden) {
      const mat=this.config.materials[over.block].name;
      const target=cursor.y>terrain.cap?"高于剖面":this.tool==="put"?"放置 "+this.config.materials[this.material].name:mat;
      setText($("hover").firstElementChild,target+" · "+compact(cursor.y*this.config.rise)+" m");
      $("hover").hidden=false;
    } else $("hover").hidden=true;
    this.scene.render(frame,terrain,cursor,this.motion.matches?0:now*.001);
    if (now-this.lastMap>(this.changed?110:190)) {
      this.lastMap=now;
      this.positionReadout();
    }
    const moving=observer.walking || observer.keys.size>0;
    const drifting=observer.follow && !observer.walking &&
      Math.abs((observer.level(observer.pivot[0],observer.pivot[2])??observer.pivot[1])-observer.pivot[1])>.004;
    if (moving || drifting || this.afterLoad || terrain.behind || this.scene.queries || terrain.uploads.size) {
      this.repeating=true;
      this.wake();
    }
    else if (this.changed) this.wake(75);
    else if (this.scene.hasWater && !this.motion.matches) this.wake(42);
  }
}

export async function explore(element,data,signal) {
  const explorer=new Explorer(element,data,signal);
  try {
    await explorer.start();
    signal.throwIfAborted();
    return explorer;
  } catch (error) {
    explorer.close();
    throw error;
  }
}
