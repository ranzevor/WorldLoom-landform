#pragma once
// Freestanding: the native service and the portable client share every
// packed-column, material, collision and address decision.
namespace landform {
using Word=unsigned int;
using i64=long long;
static_assert(sizeof(Word)==4 && sizeof(i64)==8);
constexpr int floorLevel=-65536;
constexpr int ceiling=65535;
constexpr int maxColumns=1<<24;
constexpr int pageSize=256;

enum Block {
    Air, Grass, Soil, Granite, Sand, Snow, Ice, Water, Basalt, Clay, Gravel,
    Moss, RedEarth, Sandstone, Bedrock, Iron, Copper, Crystal, Wood, Leaves,
    Needles, Canopy, Straw, Daisy, Poppy, Cactus, Plank, Lamp, Obsidian,
    Tundra, Chalk, Fern,
    Tar, Divider, Shoulder, Pavers, Concrete, Stucco, Limestone, Brick,
    BlueGlass, GreenGlass, SmokeGlass, Steel, Tile, Roof, Slate, Sheet,
    Track, Sleepers, Seawall, Boardwalk, Lawn, Crops, Furrow, Olive,
    Rushes, Silt, Turf, Court, Path, Pebble, Solar, Ceramic
};
enum Habitat {
    Abyss, Ocean, Shelf, Beach, Glacier, Steppe, Boreal, Meadow, Woods,
    Rainforest, Savanna, Desert, Alpine, River, Wetland, Badlands,
    Town, Centre, Works, Street, Railway, Airfield, Gardens, House,
    HighRise, Depot, Bridge, Harbour, Fields, Groves, Lake, Playground
};

inline Word Mix(Word x) {
    x=(x^(x>>16))*0x7feb352du;
    x=(x^(x>>15))*0x846ca68bu;
    return x^(x>>16);
}

inline Word Hash(int x,int y,int z,Word seed) {
    return Mix(Word(x)*0x8da6b343u ^ Word(y)*0xd8163841u ^ Word(z)*0xcb1ab31fu ^ seed);
}

// Exact across the scalar, JSON and WASM boundaries. The span is a
// building envelope on a footprint and a water column elsewhere.
struct Column {
    int top,span,surface,detail,roof,gap,habitat;
    // Natural surface, structure and bridge payloads are disjoint. Each
    // representation fits exactly in an integer carried by a binary64.
    i64 Pack() const {
        i64 payload;
        if (Built()) payload=span|(i64(detail)<<12)|(i64(roof)<<21);
        else if (habitat==Bridge) payload=span|(i64(detail-span)<<16)|(i64(roof&7)<<22);
        else if (Aquatic()) payload=span;
        else payload=detail|(i64(roof)<<8)|(i64(gap)<<12);
        return i64(top-floorLevel)|(i64(surface)<<17)|(i64(habitat)<<23)|(payload<<28);
    }
    static Column Unpack(i64 n) {
        Column c{int(n&131071)+floorLevel,0,int(n>>17&63),0,0,0,int(n>>23&31)};
        const int data=int(n>>28);
        if (c.Built()) {
            c.span=data&4095;c.detail=(data>>12)&511;c.roof=(data>>21)&15;
        } else if (c.habitat==Bridge) {
            c.span=data&65535;c.detail=c.span+((data>>16)&63);c.roof=(data>>22)&7;
        } else if (c.Aquatic()) c.span=data&65535;
        else {
            c.detail=data&255;c.roof=(data>>8)&15;c.gap=(data>>12)&7;
        }
        return c;
    }
    bool Aquatic() const {return habitat<=Shelf || habitat==Glacier || habitat==Lake || habitat==River;}
    bool Built() const {return habitat>=House && habitat<=Depot;}
    int Structure() const {return Built()?span:0;}
    int Deck() const {return habitat==Bridge?detail:0;}
    int Depth() const {return Built()?0:span;}
    int Plant() const {return Built() || habitat==Bridge?0:detail;}
    int Clearance() const {return Built()?detail:0;}
    int Wall() const {
        if (habitat==Depot) return roof&1 ? Sheet : Steel;
        if (habitat==HighRise) return roof%5==0 ? Stucco : roof%3==1 ? GreenGlass : roof%3==2 ? SmokeGlass : BlueGlass;
        return roof%5==0 ? Brick : roof%3==1 ? Limestone : Stucco;
    }
    int Lid() const {
        if (habitat==Depot) return roof%3 ? Sheet : Ceramic;
        if (habitat==HighRise || span>6) return roof%3 ? Roof : Slate;
        return roof<5 ? Tile : roof<10 ? Slate : roof<13 ? Roof : Ceramic;
    }
    int DeckMaterial() const {
        if (roof&4) return Shoulder;
        if (roof&2) return Divider;
        return Tar;
    }
};

inline int Crown(int plant,int habitat,int above) {
    if (!plant || above<1) return Air;
    if (plant==5) return above<=3 ? Cactus : Air;
    if (plant<16) {
        constexpr int plants[]{Air,Straw,Daisy,Poppy,Fern};
        return above==1 && plant<5 ? plants[plant] : Air;
    }
    const auto h=plant>>4, r2=plant&15;
    if (!r2 && above<=h-2) return Wood;
    if (habitat==Boreal) {
        if (above<2 || above>h) return Air;
        const int radius=above==h ? 0 : above>h-3 ? 1 : (h-above)%3==0 ? 5 : 2;
        return r2<=radius ? Needles : Air;
    }
    if (above<h-3+(r2>=5) || above>h-(r2>2)) return Air;
    return habitat==Rainforest ? Canopy : Leaves;
}

inline int At(const Column& c,int y,int x,int z) {
    if (y<=floorLevel+1) return Bedrock;
    const int d=c.top-y;
    if (d<0) {
        const int above=-d;
        if (c.Built()) {
            if (above>c.span) return Air;
            if (above<=c.detail) return (x%5==0 && z%5==0)?Concrete:Air;
            if (above==c.span) return c.Lid();
            if (above==c.detail+1) return Concrete;
            return c.Wall();
        }
        if (c.habitat==Bridge) {
            if (above==c.detail) return c.DeckMaterial();
            if (above>c.detail) return Air;
            if (above==c.detail-1 && c.detail>2) return Steel;
            if ((c.roof&2) && ((c.roof&1)?x:z)%11==0) return Concrete;
        }
        if (above<=c.span) return c.habitat==Glacier && above==c.span ? Ice : Water;
        return Crown(c.Plant(),c.habitat,above);
    }
    if (c.gap && d>=c.roof && d<c.roof+c.gap) return Air;
    if (!d) return c.surface;
    if (d<4) {
        if (c.surface==Sand || c.surface==Snow || c.surface==Gravel || c.surface==Clay ||
            c.surface==RedEarth || c.surface==Ice || c.surface==Basalt || c.surface==Granite)
            return c.surface==Snow ? Ice : c.surface;
        if (c.surface==Seawall || c.surface==Concrete) return Concrete;
        if (c.surface==Tar || c.surface==Pavers || c.surface==Track ||
            c.surface==Sleepers || c.surface==Shoulder || c.surface==Divider) return Gravel;
        return Soil;
    }
    const Word vein=Hash(x>>2,(y-floorLevel)>>1,z>>2,831);
    if (d>10 && vein%79==0) return d>39 ? Crystal : Copper;
    if (d>6 && vein%41==0) return Iron;
    if (d>95 || c.habitat==Badlands || c.habitat==Abyss) return d>188 ? Obsidian : Basalt;
    if (c.habitat==Desert || c.habitat==Beach || c.habitat==Savanna) return d<28 ? Sandstone : Granite;
    const int band=(y-floorLevel+int(Hash(x>>4,0,z>>4,11)%3))%29;
    if (band<3) return Chalk;
    if (band>=25) return Sandstone;
    return Granite;
}


inline bool Solid(int id) {
    return id!=Air && id!=Water && id!=Straw && id!=Daisy && id!=Poppy && id!=Fern;
}
// A vertical band spans 16384 levels. The low band keeps the original
// coordinate algebra. Two slot bits and the unused page bit encode the band.
constexpr int bandHeight=1<<14;
constexpr int datum=bandHeight/2;
inline Word Vertical(int y) {return Word(y+datum)&131071u;}
inline Word Page(int x,int z,int width,int y) {
    return (Word(z>>8)*Word(width>>8)+Word(x>>8)) | ((Vertical(y)&65536u)<<15);
}
inline Word Slot(int x,int y,int z) {
    const Word height=Vertical(y);
    return (Word((z&255)*pageSize+(x&255))<<14) | (height&16383u) | ((height&49152u)<<16);
}
inline int LocalX(Word slot) {return int((slot>>14)&255);}
inline int LocalZ(Word slot) {return int((slot>>22)&255);}
inline int Level(Word page,Word slot) {
    const auto value=int(((page>>31)<<16)|((slot>>30)<<14)|(slot&16383u))-datum;
    return value>ceiling?value-131072:value;
}
} // namespace landform
