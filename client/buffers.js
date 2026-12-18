// Each buffer is either in one pool, attached to a mesh, or in transit.
export class BufferPool {
  constructor(limit) {
    this.limit=limit;
    this.bytes=0;
    this.bins=new Map();
  }
  give(buffer) {
    const size=buffer.byteLength;
    if (!size || size>this.limit || this.bytes+size>this.limit) return;
    let bucket=this.bins.get(size);
    if (!bucket) this.bins.set(size,bucket=[]);
    if (bucket.length>=24) return;
    bucket.push(buffer);
    this.bytes+=size;
  }
  take(bytes) {
    const bucket=this.bins.get(bytes);
    if (!bucket?.length) return new ArrayBuffer(bytes);
    this.bytes-=bytes;
    const buffer=bucket.pop();
    if (!bucket.length) this.bins.delete(bytes);
    return buffer;
  }
  recycle(maxBytes,n) {
    const list=[];
    for (const [bytes,bucket] of this.bins) {
      while (bytes<=maxBytes && bucket.length && list.length<n) {
        list.push(this.take(bytes));
        maxBytes-=bytes;
      }
      if (list.length>=n) break;
    }
    return list;
  }
  trim(limit=0) {
    for (const [bytes,bucket] of this.bins) {
      if (this.bytes<=limit) break;
      this.bytes-=bytes*bucket.length;
      this.bins.delete(bytes);
    }
  }
}
