#include "core.hpp"
#include <ground/wire.hpp>

using namespace landform;
#define API(name) extern "C" __attribute__((export_name(#name))) 

namespace {
int data[13];
}
API(column) const int* column(double raw) {
    const auto c=Column::Unpack(static_cast<i64>(raw));
    data[0]=c.top;data[1]=c.Depth();data[2]=c.surface;data[3]=c.Plant();
    data[4]=c.top-c.roof;data[5]=data[4]-c.gap+1;data[6]=c.habitat;
    data[7]=c.Structure();data[8]=c.Deck();data[9]=c.Clearance();
    data[10]=c.Wall();data[11]=c.Lid();data[12]=c.DeckMaterial();
    return data;
}
API(material) int material(double raw,int x,int y,int z) {
    if (y>ceiling) return Air;
    return At(Column::Unpack(static_cast<i64>(raw)),y,x,z);
}
API(solid) int solid(int id) {return Solid(id);}
API(page) Word page(int x,int z,int width,int y) {return Page(x,z,width,y);}
API(slot) Word slot(int x,int y,int z) {return Slot(x,y,z);}
API(localX) int localX(Word key) {return LocalX(key);}
API(localZ) int localZ(Word key) {return LocalZ(key);}
API(level) int level(Word pageId,Word key) {return Level(pageId,key);}
API(provenance) unsigned provenance(double raw) {
    return surface_contract::Source(static_cast<unsigned long long>(raw));
}
API(bandFloor) int bandFloor(unsigned index) {
    return int(index)*bandHeight-datum;
}
API(bounds) int bounds(int upper) {return upper?ceiling:floorLevel;}
API(pageSize) int pageSpan() {return pageSize;}
