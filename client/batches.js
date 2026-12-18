import {mod} from "./cells.js";

const width=512,pageRows=64,streamRows=16,bytes=16,limit=1024;

function texture(gl,format,w,h) {
  const image=gl.createTexture();
  if (!image) throw Error("显卡无法分配地表纹理");
  try {
    gl.bindTexture(gl.TEXTURE_2D,image);
    gl.texStorage2D(gl.TEXTURE_2D,1,format,w,h);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    return image;
  } catch (error) {
    gl.deleteTexture(image);
    throw error;
  }
}

// Rectangles use integer texels. The allocation unit is a whole rectangle,
// so empty slots never enter the draw list or require clearing.
class Page {
  constructor(gl,rows) {
    this.live=new Set();
    const capacity=this.capacity=width*rows;
    this.image=texture(gl,gl.RGBA32UI,width,rows);
    this.holes=[{base:0,count:capacity}];
    this.available=capacity;
  }
  take(size) {
    if (this.available<size) return;
    let chosen=-1;
    for (let i=0;i<this.holes.length;i++) {
      const h=this.holes[i];
      if (h.count<size) continue;
      if (chosen<0 || h.count<this.holes[chosen].count) chosen=i;
      if (h.count===size) break;
    }
    if (chosen<0) return;
    const hole=this.holes[chosen];
    const result={page:this,base:hole.base,size,used:0};
    this.live.add(result);
    this.available-=size;
    hole.base+=size;hole.count-=size;
    if (!hole.count) this.holes.splice(chosen,1);
    return result;
  }
  replace(dest,slot) {
    this.live.delete(dest);
    this.live.add(slot);
    slot.page=this;slot.base=dest.base;
  }
  free(slot) {
    if (!this.live.delete(slot)) return;
    let {base,size}=slot;
    this.available+=size;
    let i=0;
    while (i<this.holes.length && this.holes[i].base<base) ++i;
    const left=this.holes[i-1],right=this.holes[i];
    if (right && base+size===right.base) {
      size+=right.count;
      this.holes.splice(i,1);
    }
    if (left && left.base+left.count===base) left.count+=size;
    else this.holes.splice(i,0,{base,count:size});
  }
}

export class Geometry {
  constructor(scene) {
    this.scene=scene;
    this.gl=scene.gl;
    this.pages=new Set();
    this.streamBytes=this.used=0;
    const gl=this.gl;
    try {
      this.transferBuffer=gl.createFramebuffer();
      if (!this.transferBuffer) throw Error("无法创建几何传输缓冲区");
      const image=texture(gl,gl.RGBA32UI,width,streamRows);
      this.scratch={image,capacity:width*streamRows};
      this.used=this.scratch.capacity*bytes;
    } catch (error) {
      this.close();
      throw error;
    }
  }
  reserve(size) {
    for (const page of this.pages) {
      const slot=page.take(size);
      if (slot) return slot;
    }
    // Charge the whole texture including unused rows before allocating.
    const spare=this.scene.gpuLimit-this.scene.used-this.scene.transferWindow;
    const rows=Math.min(pageRows,Math.floor(spare/(width*bytes)));
    if (rows<=0) return;
    const page=new Page(this.gl,rows);
    this.pages.add(page);
    this.used+=page.capacity*bytes;
    return page.take(size);
  }
  allocate(size) {
    const slot=this.reserve(size);
    if (slot) return slot;
    const host=new Uint32Array(size*4);
    this.streamBytes+=host.byteLength;
    return {host,size,used:0,base:0,page:null};
  }
  free(slot) {
    if (slot.page) slot.page.free(slot);
    else if (slot.host) {
      this.streamBytes-=slot.host.byteLength;
      slot.host=null;
    }
  }
  withSource(slot,copy) {
    const gl=this.gl;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER,this.transferBuffer);
    try {
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,slot.page.image,0);
      copy(gl);
    } finally {
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,null,0);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER,null);
    }
  }
  // Reclaim a page on a larger viewport without remeshing or losing a
  // transaction in progress. Normal streaming never needs a readback.
  fit() {
    const target=this.scene.gpuLimit-this.scene.transferWindow;
    if (this.scene.demand<=target) return;
    const pages=[...this.pages].sort((a,b)=>(a.capacity-a.available)-(b.capacity-b.available));
    for (const page of pages) {
      if (this.scene.demand<=target) break;
      for (const slot of page.live) {
        const host=new Uint32Array(slot.size*4);
        if (slot.used) this.withSource(slot,gl=>{
          for (let i=0;i<slot.used;) {
            const p=slot.base+i,x=p%width,n=Math.min(width-x,slot.used-i);
            gl.readPixels(x,Math.floor(p/width),n,1,gl.RGBA_INTEGER,gl.UNSIGNED_INT,host,i*4);
            i+=n;
          }
        });
        this.streamBytes+=host.byteLength;
        page.free(slot);
        Object.assign(slot,{base:0,page:null,host});
      }
      this.purge();
    }
  }
  copy(slot,dest) {
    this.withSource(slot,gl=>{
      gl.bindTexture(gl.TEXTURE_2D,dest.page.image);
      for (let i=0;i<slot.used;) {
        const from=slot.base+i,to=dest.base+i;
        const n=Math.min(slot.used-i,width-from%width,width-to%width);
        gl.copyTexSubImage2D(gl.TEXTURE_2D,0,to%width,Math.floor(to/width),
          from%width,Math.floor(from/width),n,1);
        i+=n;
      }
    });
  }
  promote(meshes,frame) {
    if (!this.streamBytes) return false;
    this.gl.activeTexture(this.gl.TEXTURE0);
    let changed=false;
    for (const mesh of meshes.values()) for (const pass of [mesh.opaque,mesh.transparent]) {
      for (const piece of pass.values()) for (const slot of piece.slots) {
        if (!slot.host) continue;
        if (slot.used*bytes>frame.remaining || performance.now()>=frame.deadline) return changed;
        const dest=this.reserve(slot.size);
        if (!dest) return changed;
        let at=0;
        while (at<slot.used) at+=this.transfer(dest,at,slot.host,at,slot.used-at);
        frame.remaining-=slot.used*bytes;
        this.free(slot);
        dest.page.replace(dest,slot);
        changed=true;
      }
    }
    return changed;
  }
  compact(meshes,frame) {
    const allowance=frame.remaining;
    if (this.pages.size<2 || allowance<=0) return false;
    const candidates=new Map();
    for (const page of this.pages)
      if (page.available>=page.capacity*.67 && page.capacity-page.available<=allowance/bytes)
        candidates.set(page,[]);
    if (!candidates.size) return false;
    for (const mesh of meshes.values()) for (const pass of [mesh.opaque,mesh.transparent]) {
      for (const piece of pass.values()) {
        let from=0;
        for (const slot of piece.slots) {
          candidates.get(slot.page)?.push({slot,src:piece.shadow,from});
          from+=slot.size;
        }
      }
    }
    const pages=[...this.pages].sort((a,b)=>a.available-b.available);
    for (let i=pages.length-1;i>0;i--) {
      const items=candidates.get(pages[i]);
      if (!items?.length || items.length!==pages[i].live.size) continue;
      items.sort((a,b)=>b.slot.size-a.slot.size);
      const plan=[];
      for (const item of items) {
        let dest;
        for (let j=0;j<i && !dest;j++) dest=pages[j].take(item.slot.size);
        if (!dest) break;
        plan.push(dest);
      }
      if (plan.length!==items.length) {
        for (const dest of plan) dest.page.free(dest);
        continue;
      }
      this.gl.activeTexture(this.gl.TEXTURE0);
      let moved=false;
      for (let j=0;j<items.length;j++) {
        const {slot,src,from}=items[j],dest=plan[j];
        if (slot.used*bytes>frame.remaining || performance.now()>=frame.deadline) {
          for (let k=j;k<plan.length;k++) plan[k].page.free(plan[k]);
          break;
        }
        if (src) {
          let copied=0;
          while (copied<slot.used) copied+=this.transfer(dest,copied,src,from+copied,slot.used-copied);
        } else this.copy(slot,dest);
        frame.remaining-=slot.used*bytes;
        slot.page.free(slot);
        dest.page.replace(dest,slot);
        moved=true;
      }
      this.purge();
      return moved;
    }
    return false;
  }
  purge() {
    for (const page of this.pages) {
      if (page.live.size) continue;
      this.gl.deleteTexture(page.image);
      this.scene.deferred+=page.capacity*bytes;
      this.used-=page.capacity*bytes;
      this.pages.delete(page);
    }
  }
  release(piece) {
    for (const slot of piece.slots) this.free(slot);
    piece.slots.length=0;
    piece.size=0;
    this.scene.forget(piece);
  }
  close() {
    for (const page of this.pages) this.gl.deleteTexture(page.image);
    this.pages.clear();
    if (this.scratch) this.gl.deleteTexture(this.scratch.image);
    if (this.transferBuffer) this.gl.deleteFramebuffer(this.transferBuffer);
    this.scratch=this.transferBuffer=null;
    this.streamBytes=this.used=0;
  }
  // Each upload transaction retains the old draw list until every replacement
  // segment is ready. Only newly allocated segments are owned by a pending job.
  prepare(mesh,patches,editable) {
    const changes=[];
    for (const patch of patches) for (const name of ["opaque","transparent"]) {
      const pass=mesh[name],src=patch[name];
      changes.push({pass,index:patch.index,src,old:pass.get(patch.index),
        piece:{size:src.length/4,slots:[]},at:0,next:null});
    }
    return {mesh,changes,patches,editable,kept:new Set(),owned:[],cursor:0};
  }
  transfer(slot,at,src,first,count) {
    if (slot.host) {
      slot.host.set(src.subarray(first*4,(first+count)*4),at*4);
      return count;
    }
    const gl=this.gl,dest=slot.base+at,x=dest%width,y=Math.floor(dest/width);
    const n=Math.min(count,width-x);
    gl.bindTexture(gl.TEXTURE_2D,slot.page.image);
    gl.texSubImage2D(gl.TEXTURE_2D,0,x,y,n,1,gl.RGBA_INTEGER,gl.UNSIGNED_INT,src,first*4);
    this.scene.deferred+=n*bytes;
    return n;
  }
  advance(tx,frame) {
    this.gl.activeTexture(this.gl.TEXTURE0);
    while (tx.cursor<tx.changes.length) {
      if (frame.remaining<bytes || performance.now()>=frame.deadline) return false;
      const item=tx.changes[tx.cursor];
      const {src,piece,old}=item;
      if (item.at===piece.size) {tx.cursor++;continue;}
      if (!item.next) {
        const size=Math.min(width,piece.size-item.at);
        const slot=old?.slots[piece.slots.length];
        let same=slot?.size===size && Boolean(old.shadow);
        if (same) {
          for (let k=item.at*4;k<(item.at+size)*4;k++) if (src[k]!==old.shadow[k]) {
            same=false;break;
          }
        }
        if (same) {
          piece.slots.push(slot);
          tx.kept.add(slot);
          item.at+=size;
          continue;
        }
        item.next=this.allocate(size);
        tx.owned.push(item.next);
        if (performance.now()>=frame.deadline) return false;
      }
      const target=item.next;
      const count=Math.min(target.size-target.used,Math.floor(frame.remaining/bytes));
      const written=this.transfer(target,target.used,src,item.at,count);
      target.used+=written;
      item.at+=written;
      frame.remaining-=written*bytes;
      if (target.used===target.size) {
        piece.slots.push(target);
        item.next=null;
      }
    }
    return true;
  }
  commit(tx) {
    for (const {pass,index,piece,old,src} of tx.changes) {
      if (old) {
        for (const slot of old.slots) if (!tx.kept.has(slot)) this.free(slot);
        this.scene.forget(old);
      }
      if (!piece.size) {pass.delete(index);continue;}
      pass.set(index,piece);
      if (tx.editable && !piece.slots.some(s=>s.host)) this.scene.remember(piece,src);
      else this.scene.pool.give(src.buffer);
    }
    this.purge();
  }
  cancel(tx) {
    for (const slot of tx.owned) this.free(slot);
    this.purge();
  }
}

// Each entry carries an eye-relative transform and a range of immutable
// records. Opaque and transparent commands retain their original order.
export class Commands {
  constructor(scene) {
    const gl=this.gl=scene.gl;
    this.scene=scene;
    this.streamAt=0;
    this.stream=new Uint32Array(scene.store.scratch.capacity*4);
    try {this.setup(gl);}
    catch (error) {this.close();throw error;}
  }
  setup(gl) {
    this.multi=gl.getExtension("WEBGL_multi_draw");
    this.image=texture(gl,gl.RGBA32F,2,limit);
    this.queue=new Float32Array(limit*8);
    this.indices=new Int32Array(limit);
    this.vertices=new Int32Array(limit).fill(6);
    this.instances=new Int32Array(limit);
    const corners=new Uint8Array(limit*12);
    for (let i=0;i<limit;i++) {
      this.indices[i]=i*6;
      corners.set([0,0,1,1,2,3,0,1,2,2,3,3],i*12);
    }
    this.vao=gl.createVertexArray();
    this.corners=gl.createBuffer();
    if (!this.vao || !this.corners) throw Error("显卡无法分配绘制指令");
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER,this.corners);
    gl.bufferData(gl.ARRAY_BUFFER,corners,gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0,2,gl.UNSIGNED_BYTE,false,2,0);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER,null);
    this.used=this.queue.byteLength+corners.byteLength;
    this.count=this.total=0;
  }
  submit(mesh,parts,eye) {
    let last=null;
    for (const piece of parts.values()) for (const slot of piece.slots) {
      if (!slot.used) continue;
      const page=slot.page||this.scene.store.scratch;
      if (this.page!==page || this.count===limit ||
          (slot.host && this.streamAt+slot.used>page.capacity)) {
        this.flush();
        last=null;
      }
      this.page=page;
      const base=slot.host?this.streamAt:slot.base;
      if (slot.host) {
        this.stream.set(slot.host.subarray(0,slot.used*4),base*4);
        this.streamAt+=slot.used;
      }
      if (last===base) {
        this.instances[this.count-1]+=slot.used;
        this.total+=slot.used;
        this.queue[this.count*8-1]=this.total;
        last=base+slot.used;
        continue;
      }
      last=base+slot.used;
      const at=this.count*8,q=this.queue;
      q[at]=mesh.x-eye[0];q[at+1]=mesh.stepX;q[at+2]=mesh.z-eye[2];q[at+3]=mesh.step;
      q[at+4]=mod(mesh.x,8192);q[at+5]=mod(mesh.z,8192);
      q[at+6]=base-(this.multi?0:this.total);
      this.total+=slot.used;
      q[at+7]=this.total;
      this.instances[this.count++]=slot.used;
    }
  }
  flush() {
    if (!this.count) return;
    const gl=this.gl,u=this.scene.fill.uniform;
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D,this.image);
    gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,2,this.count,gl.RGBA,gl.FLOAT,this.queue,0);
    this.scene.deferred+=this.count*32;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D,this.page.image);
    if (this.streamAt) {
      const rows=Math.ceil(this.streamAt/width);
      gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,width,rows,gl.RGBA_INTEGER,gl.UNSIGNED_INT,this.stream,0);
      this.scene.deferred+=rows*width*bytes;
      this.streamAt=0;
    }
    gl.uniform1i(u("indirectCount"),this.multi?0:this.count);
    if (this.multi) {
      this.multi.multiDrawArraysInstancedWEBGL(gl.TRIANGLES,this.indices,0,this.vertices,0,this.instances,0,this.count);
    } else {
      gl.drawArraysInstanced(gl.TRIANGLES,0,6,this.total);
    }
    this.count=this.total=0;
    this.page=null;
  }
  close() {
    const gl=this.gl;
    if (this.image) gl.deleteTexture(this.image);
    if (this.vao) gl.deleteVertexArray(this.vao);
    if (this.corners) gl.deleteBuffer(this.corners);
    this.image=this.vao=this.corners=this.stream=this.page=null;
  }
}
