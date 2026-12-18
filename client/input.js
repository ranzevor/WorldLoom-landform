import {clamp} from "./cells.js";

const point=(ev,canvas)=>{
  const r=canvas.getBoundingClientRect();
  return {x:ev.clientX-r.left,y:ev.clientY-r.top};
};

export function controls(app,signal) {
  const {observer,globe,$,root}=app;
  const touch=matchMedia("(pointer:coarse)").matches;
  const pointers=new Map();
  let drag,lastTouch,pinch;
  function release() {
    drag=pinch=null;
    pointers.clear();
    observer.keys.clear();
    app.pointer=null;
  }
  const measure=()=>{
    const [a,b]=[...pointers.values()];
    return {x:(a.x+b.x)/2,y:(a.y+b.y)/2,distance:Math.max(1,Math.hypot(a.x-b.x,a.y-b.y))};
  };

  for (const canvas of [$("land"),$("planet")]) {
    canvas.addEventListener("contextmenu",e=>e.preventDefault(),{signal});
    canvas.addEventListener("wheel",e=>{
      e.preventDefault();
      if (Math.abs(e.deltaY)<.01) return;
      const delta=e.deltaY*(e.deltaMode===1?15:e.deltaMode===2?300:1);
      app.zoom(Math.exp(clamp(-delta*.00185,-.28,.28)),point(e,canvas));
    },{passive:false,signal});
    canvas.addEventListener("pointerdown",ev=>{
      if (ev.button>2) return;
      canvas.focus({preventScroll:true});
      canvas.setPointerCapture(ev.pointerId);
      const at=point(ev,canvas);
      pointers.set(ev.pointerId,at);
      if (pointers.size>=2) {
        pinch=measure();drag=null;app.pointer=null;return;
      }
      const dismissed=app.dismissPopups();
      drag={at,last:at,button:ev.button,view:{...globe.view},device:ev.pointerType,
        pan:ev.button===2 || ev.shiftKey,moved:false,dismissed};
    },{signal});
    canvas.addEventListener("pointermove",ev=>{
      const p=point(ev,canvas);
      if (!pointers.has(ev.pointerId)) {app.pointer=p;return;}
      pointers.set(ev.pointerId,p);
      if (pointers.size>1 && pinch) {
        const next=measure();
        app.zoom(next.distance/pinch.distance,next);
        pinch=next;return;
      }
      if (!drag) return;
      if (!drag.moved && Math.hypot(p.x-drag.at.x,p.y-drag.at.y)<(drag.device==="touch"?8:4)) return;
      drag.moved=true;
      app.pointer=null;
      if (app.orbit) {
        globe.drag(drag.at,p,drag.device,drag.view);
        app.trackPlanet();
      } else if (observer.ready) {
        const dx=p.x-drag.last.x,dy=p.y-drag.last.y;
        if (drag.pan && !observer.walking) {
          const scale=observer.distance*observer.tan*2/canvas.clientHeight;
          observer.pan(-dx*scale,dy*scale/Math.max(.34,Math.sin(observer.pitch)));
          app.unselect();
        } else {
          const sense=drag.device==="touch" && !observer.walking?-1:1;
          observer.orbit(dx*sense,dy*sense);
        }
      }
      drag.last=p;
    },{signal});
    canvas.addEventListener("pointerup",ev=>{
      pointers.delete(ev.pointerId);
      const source=drag;
      drag=pinch=null;
      if (!source || source.moved || source.dismissed || pointers.size) return;
      const p=point(ev,canvas),now=performance.now();
      if (source.device==="touch") {
        if (lastTouch && now-lastTouch.time<320 && Math.hypot(p.x-lastTouch.x,p.y-lastTouch.y)<18 &&
            (app.orbit || app.tool==="inspect")) {
          app.doubleTap(p);lastTouch=null;return;
        }
        lastTouch={...p,time:now};
      } else app.pointer=p;
      if (app.orbit) {
        if (!source.button) globe.click(p.x,p.y);
      } else app.click(p,source.button);
    },{signal});
    canvas.addEventListener("pointercancel",release,{signal});
    canvas.addEventListener("pointerleave",()=>{app.pointer=null;},{signal});
    canvas.addEventListener("dblclick",ev=>{
      if (!touch && ev.button===0 && (app.orbit || app.tool==="inspect")) app.doubleTap(point(ev,canvas));
    },{signal});
  }

  for (const key of root.querySelectorAll("[data-key]")) {
    key.addEventListener("pointerdown",e=>{
      e.preventDefault();
      key.setPointerCapture(e.pointerId);
      observer.keys.add(key.dataset.key);
    },{signal});
    const clear=()=>observer.keys.delete(key.dataset.key);
    for (const type of ["pointercancel","pointerup","lostpointercapture"]) key.addEventListener(type,clear,{signal});
  }

  const tools=["inspect","dig","put","restore"];
  const keys=new Set(["KeyW","KeyA","KeyS","KeyD","KeyC","ShiftLeft","ShiftRight","Space",
    "ArrowRight","ArrowLeft","ArrowDown","ArrowUp"]);
  window.addEventListener("keydown",ev=>{
    if (app.suspended || ev.altKey || ev.isComposing) return;
    const editing=root.activeElement?.matches("input,select,textarea");
    if (editing && ev.key!=="Escape") return;
    if (ev.ctrlKey || ev.metaKey) {
      const op=ev.code==="KeyZ"?(ev.shiftKey?"redo":"undo"):ev.code==="KeyY"?"redo":ev.code==="KeyS"?"save":null;
      if (op) {ev.preventDefault();if (!ev.repeat) $(op).click();}
      return;
    }
    if (ev.code==="Space" && root.activeElement?.matches("button") && !observer.walking) return;
    if (ev.key==="Escape") {
      ev.preventDefault();
      if (app.dismissPopups(true)) return;
      if (observer.walking) app.mode("ground");
      else if (app.cut) app.mode("ground");
      else app.unselect();
      return;
    }
    if (ev.code==="Home") {
      ev.preventDefault();if (!ev.repeat) app.mode("globe");return;
    }
    if (ev.code==="Minus" || ev.code==="Equal" || ev.code==="NumpadAdd" || ev.code==="NumpadSubtract") {
      ev.preventDefault();app.zoom(ev.key==="-" ? .81:1.24);return;
    }
    if (ev.code==="Slash") {ev.preventDefault();$(ev.shiftKey?"help":"openSearch").click();return;}
    if (app.orbit && ev.code==="Enter") {ev.preventDefault();$("landHere").click();return;}
    if (ev.code==="KeyG") {ev.preventDefault();if (!ev.repeat) $("ground").click();return;}
    if (ev.code==="KeyX") {ev.preventDefault();if (!ev.repeat) (app.cut?$("ground"):$("section")).click();return;}
    if (app.orbit) return;
    if (keys.has(ev.code)) {
      ev.preventDefault();
      if (["KeyW","KeyA","KeyS","KeyD"].includes(ev.code) && !observer.walking && !ev.repeat) app.unselect();
      observer.keys.add(ev.code);
      return;
    }
    if (app.cut && ["BracketLeft","BracketRight"].includes(ev.code)) {
      ev.preventDefault();$(ev.code==="BracketLeft"?"lower":"higher").click();return;
    }
    const commands={KeyB:"palette",KeyL:"lamp",KeyF:"walk",Digit1:tools[0],Digit2:tools[1],Digit3:tools[2],Digit4:tools[3]};
    if (commands[ev.code]) {ev.preventDefault();if (!ev.repeat) $(commands[ev.code]).click();}
  },{signal});
  window.addEventListener("keyup",event=>observer.keys.delete(event.code),{signal});
  window.addEventListener("blur",release,{signal});
  document.addEventListener("visibilitychange",release,{signal});
}
