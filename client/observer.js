import {metricAt} from "./space.js";
import {at,physical,mod,topOf,solid,ceiling,clamp,radians} from "./cells.js";

const plus=(a,b,k)=>a.map((v,i)=>v+k*b[i]);
const smooth=(x,y,rate,dt)=>x+(y-x)*(1-Math.exp(-rate*dt));

export class Observer {
  constructor(terrain,config) {
    this.terrain=terrain;
    this.config=config;
    this.settings=config.camera;
    this.pitchMetres=2*Math.PI*config.radius/config.width;
    this.rise=config.rise;
    this.eyeHeight=1.64/this.rise;
    this.bodyHeight=1.82/this.rise;
    this.tan=Math.tan(this.settings.fov*radians/2);
    this.keys=new Set();
    this.speed=[0,0,0];
    this.walking=false;
    this.anchor=null;
    this.ready=false;
    this.reset();
  }

  reset() {
    this.yaw=this.settings.yaw*radians;
    this.pitch=this.settings.pitch*radians;
    this.distance=this.settings.distance;
    this.anchor=null;
  }

  travel(x,z,descending=false) {
    this.ready=false;
    this.walking=false;
    this.speed.fill(0);
    this.keys.clear();
    this.reset();
    if (descending) {
      this.pitch=Math.PI/2-.012;
      this.distance=this.settings.far*.94;
    }
    this.pivot=[x+.5,0,z+.5];
    this.terrain.focus(x,z,this.distance,true);
    this.arrive();
  }

  arrive() {
    if (this.ready) return;
    const y=this.level(this.pivot[0],this.pivot[2]);
    if (y===null) return;
    this.pivot[1]=y;
    this.ready=true;
    this.follow=true;
    this.keepSight();
  }

  level(x,z,ground=false) {
    const t=this.terrain,c=t.column(Math.floor(x),Math.floor(z));
    if (!c) return null;
    const top=topOf(c,t.cap,t.dry,true);
    const water=ground || t.dry || !c.depth?-Infinity:Math.min(t.cap,c.top+c.depth);
    return Math.max(top,water)+1;
  }

  metric() {
    return metricAt(this.config,this.target()[2],this.walking?0:this.distance);
  }

  frame() {
    const s=Math.sin(this.yaw),c=Math.cos(this.yaw),a=Math.sin(this.pitch),b=Math.cos(this.pitch);
    const forward=[s*b,-a,-c*b],right=[c,0,s],up=[s*a,b,-c*a];
    const metric=this.metric(),ray=forward.map((d,i)=>d/metric[i]);
    const eye=this.walking?this.position.slice():plus(this.pivot,ray,-this.distance);
    return {eye,forward,right,up,tan:this.tan,metric,ray};
  }

  target() {return this.walking?this.position:this.pivot;}

  keepSight() {
    if (this.walking || !this.ready) return;
    if (this.distance>100) {
      this.pitch=clamp(Math.max(this.pitch,Math.atan(this.distance/565)),.08,Math.PI/2-.012);
      return;
    }
    const [x,y,z]=this.pivot,s=Math.sin(this.yaw),c=Math.cos(this.yaw);
    const [east,vertical]=this.metric();
    let minPitch=.08;
    for (let a=2;a<this.distance;a+=.74) {
      const X=x-s*a/east,Z=z+c*a;
      const col=this.terrain.column(Math.floor(X),Math.floor(Z));
      if (!col) break;
      const ground=topOf(col,this.terrain.cap,this.terrain.dry,true)+1;
      const rise=(ground+.5-y)*vertical;
      if (rise>0 && a*a+rise*rise<=this.distance*this.distance+5)
        minPitch=Math.max(minPitch,Math.atan2(rise,a));
    }
    this.pitch=clamp(Math.max(minPitch,this.pitch),.08,Math.PI/2-.012);
  }

  centre(hit) {
    this.pivot=[hit.x+.5,hit.y+1,hit.z+.5];
    this.anchor=null;
    this.follow=false;
    this.keepSight();
  }

  orbit(dx,dy) {
    this.yaw+=dx*.005;
    this.pitch=clamp(this.pitch+dy*.004,this.walking?-1.525:.08,1.55);
    this.keepSight();
  }

  pan(right,forward) {
    const p=this.pivot,c=Math.cos(this.yaw),s=Math.sin(this.yaw);
    const x=p[0]+(right*c+forward*s)/this.metric()[0],z=p[2]+right*s-forward*c;
    if (this.level(x,z)===null) return;
    p[0]=x;p[2]=z;
    this.follow=true;
    this.anchor=null;
  }

  zoom(factor) {
    if (this.walking) return false;
    const next=this.distance*factor;
    if (this.distance>=this.settings.far-.01 && factor>1) return true;
    const d=clamp(next,this.settings.near,this.settings.far);
    if (this.distance>95 && !this.anchor && factor<1) {
      this.pitch=Math.max(this.settings.pitch*radians,this.pitch-(this.distance-d)/Math.max(160,this.distance)*.52);
    }
    let anchored=false;
    if (this.anchor) {
      const ratio=d/this.distance;
      const candidate=this.pivot.map((p,i)=>this.anchor[i]+(p-this.anchor[i])*ratio);
      {
        const scale=metricAt(this.config,candidate[2],d)[0];
        candidate[0]=this.anchor[0]+(this.pivot[0]-this.anchor[0])*ratio*this.metric()[0]/scale;
        this.pivot=candidate;anchored=true;
        this.follow=false;
      }
    }
    this.distance=d;
    if (!anchored) this.keepSight();
    return false;
  }

  walk(spot) {
    if (!this.ready || this.walking) return false;
    const [x,y,z]=spot||this.pivot;
    const level=this.level(x,z);
    if (level===null) return false;
    const floor=spot?y:level;
    let start;
    for (let r=0;r<=5 && !start;++r) {
      for (let i=-r;i<=r && !start;++i) for (let j=-r;j<=r;++j) {
        if (Math.abs(i)<r && Math.abs(j)<r) continue;
        const px=Math.floor(x)+i+.5,pz=Math.floor(z)+j+.5;
        const h=r===0?floor:this.level(px,pz);
        if (h===null) continue;
        const at=[px,h+this.eyeHeight+.02,pz];
        if (!this.collides(at)) {start=at;break;}
      }
    }
    if (!start) return false;
    this.position=start;
    this.anchor=null;
    this.pitch=.08;
    this.speed.fill(0);
    this.walking=true;
    this.terrain.focus(start[0],start[2],0);
    this.grounded=false;
    return true;
  }

  leave() {
    if (!this.walking) return;
    const [x,,z]=this.position;
    this.pivot=[x,this.level(x,z)??this.position[1],z];
    this.pitch=this.settings.pitch*radians;
    this.walking=false;
    this.distance=this.settings.detail;
    this.anchor=null;
    this.follow=true;
    this.speed.fill(0);
    this.keys.clear();
    this.keepSight();
  }

  collides(pos) {
    const [x,y,z]=pos;
    const r=.29/this.pitchMetres,rx=r/this.metric()[0];
    const feet=y-this.eyeHeight;
    for (let row=Math.floor(z-r);row<z+r;row++) {
      for (let u=Math.floor(x-rx);u<x+rx;) {
        const c=this.terrain.column(u,row);
        if (!c) return true;
        for (let k=Math.floor(feet+.001);k<=Math.floor(feet+this.bodyHeight-.001);k++)
          if (solid(at(c,k,this.terrain.cap,this.terrain.dry))) return true;
        u=(Math.floor(u/c.stepX)+1)*c.stepX;
      }
    }
    return false;
  }

  intersects(x,y,z) {
    if (!this.walking) return false;
    const [a,b,c]=this.position;
    const r=.29/this.pitchMetres,rx=r/this.metric()[0];
    const width=this.terrain.width,p=physical(x,z,width);
    const flip=mod(c,width)>width/2;
    const near=(n,center)=>center+mod(n-center+width/2,width)-width/2;
    x=near(p.x+(flip?width/2:0),Math.floor(a));
    z=near(flip?width-1-p.z:p.z,Math.floor(c));
    return x+1>a-rx && x<a+rx && z+1>c-r && z<c+r &&
      y+1>b-this.eyeHeight && y<b-this.eyeHeight+this.bodyHeight;
  }

  moveAxis(axis,delta) {
    if (!delta) return;
    const next=this.position.slice();
    next[axis]+=delta;
    if (!this.collides(next)) {this.position=next;return;}
    if (axis!==1 && this.grounded) {
      next[1]+=1.005;
      if (!this.collides(next) && !this.collides(plus(this.position,[0,1,0],1.005))) {
        this.position=next;
        return;
      }
      next[1]=this.position[1];
    }
    let lo=0,hi=1;
    for (let i=0;i<8;++i) {
      const mid=(lo+hi)/2;
      next[axis]=this.position[axis]+delta*mid;
      if (this.collides(next)) hi=mid;
      else lo=mid;
    }
    this.position[axis]+=lo*delta;
    if (axis===1) this.grounded=delta<0;
    this.speed[axis]=0;
  }

  step(dt) {
    if (!this.ready) return;
    const down=k=>+this.keys.has(k);
    const dx=down("KeyD")-down("KeyA"),dz=down("KeyW")-down("KeyS");
    const moving=dx||dz;
    const sprint=down("ShiftLeft")||down("ShiftRight");
    const speed=(sprint?10.8:5.4)/Math.max(1,Math.hypot(dx,dz));
    const turn=down("ArrowRight")-down("ArrowLeft"),look=down("ArrowDown")-down("ArrowUp");
    if (turn || look) this.orbit(turn*dt*260,look*dt*250);
    if (!this.walking) {
      if (moving) this.pan(dx*dt*speed*this.distance*.073,dz*dt*speed*this.distance*.073);
      const t=this.pivot;
      if (this.follow) {
        const ground=this.level(t[0],t[2]);
        if (ground!==null) t[1]=smooth(t[1],ground,12,dt);
        if (moving || Math.abs(ground-t[1])>.04) this.keepSight();
      }
      const {eye,metric}=this.frame();
      this.terrain.focus(.74*t[0]+.26*eye[0],.74*t[2]+.26*eye[2],this.distance,false,
        {east:metric[0],eyeX:eye[0],eyeZ:eye[2],pivotX:t[0],pivotZ:t[2]});
      return;
    }
    const c=Math.cos(this.yaw),s=Math.sin(this.yaw);
    const [x,y,z]=this.position;
    const swim=this.terrain.block(Math.floor(x),Math.floor(y-this.eyeHeight*.45),Math.floor(z))===7;
    const pace=speed*(swim ? .57 : 1)/this.pitchMetres;
    this.speed[0]=smooth(this.speed[0],(dx*c+dz*s)*pace/this.metric()[0],15,dt);
    this.speed[2]=smooth(this.speed[2],(dx*s-dz*c)*pace,15,dt);
    if (swim) this.speed[1]=smooth(this.speed[1],(down("Space")?5:down("KeyC")?-5:-.45)/this.rise,7,dt);
    else if (this.grounded && down("Space")) this.speed[1]=Math.sqrt(2*9.81*1.24/this.rise);
    else this.speed[1]=Math.max(-53/this.rise,this.speed[1]-9.81*dt/this.rise);
    const count=Math.max(1,Math.ceil(dt*Math.max(90,Math.abs(this.speed[0])*this.metric()[0]*this.pitchMetres/.25,
      Math.abs(this.speed[1])*3,Math.abs(this.speed[2])*this.pitchMetres/.25)));
    for (let i=0;i<count;++i) {
      this.moveAxis(0,this.speed[0]*dt/count);
      this.moveAxis(2,this.speed[2]*dt/count);
      this.grounded=false;
      this.moveAxis(1,this.speed[1]*dt/count);
    }
    if (this.position[1]>ceiling+20) this.position[1]=ceiling+20;
    this.terrain.focus(this.position[0],this.position[2],0);
  }
}
