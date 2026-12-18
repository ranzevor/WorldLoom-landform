#include "core.hpp"
#include <ground/v1.hpp>
#include <worldloom/sdk/v1/pages.hpp>
#include <atomic>
#include <worldloom/sdk/v1/calculation.hpp>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <numbers>
#include <string_view>

namespace worldloom::apps::computation {
namespace {
namespace native=package::native;
using Scalar=Provider::Scalar;
using Input=std::span<const Scalar>;
using core::i64;
using Word=std::uint32_t;
constexpr double tau=std::numbers::pi*2;
using namespace ::landform;
std::atomic<const sdk::PageServicesV1*> storage{};

bool Invalid(std::string& error,const char* message) {
    error=message;
    return false;
}

double Unit(Word n) { return (n>>8)*(1.0/16777216.0); }
double Ease(double x) { return x*x*(3-2*x); }
double Smooth(double a,double b,double x) { return Ease(std::clamp((x-a)/(b-a),0.,1.)); }

struct Position {
    double x,y,z;
    // Sampling in 3D gives both sides of a meridian a common noise field.
    double Noise(double size,Word seed) const {
        const auto a=x/size, b=y/size, c=z/size;
        const auto i=int(std::floor(a)), j=int(std::floor(b)), k=int(std::floor(c));
        const auto fx=Ease(a-i), fy=Ease(b-j), fz=Ease(c-k);
        const auto edge=[&](int row,int plane) {
            return std::lerp(Unit(Hash(i,row,plane,seed)),Unit(Hash(i+1,row,plane,seed)),fx);
        };
        return 2*std::lerp(std::lerp(edge(j,k),edge(j+1,k),fy),
                           std::lerp(edge(j,k+1),edge(j+1,k+1),fy),fz)-1;
    }
};

struct Cell {
    int x,z;
    double u,v;
};

Cell Locate(double u,double v,int width) {
    const int x=int(std::floor((u-std::floor(u))*width))%width;
    const int z=int(std::clamp(std::floor(v*(width/2)),0.,double(width/2-1)));
    return {x,z,(x+.5)/width,(z+.5)/(width/2)};
}

bool Grid(i64 n) { return n>=256 && n<=maxColumns && (n&(n-1))==0; }

int Vegetation(Cell cell,int habitat,int ground,double density,Word seed) {
    const auto grain=Hash(cell.x,0,cell.z,seed+123);
    if (ground==Ice || ground==Gravel || ground==Granite || ground==Basalt) return 0;
    if (habitat==Desert || habitat==Badlands) return grain%263==0 ? 5 : 0;
    if (habitat==Glacier || habitat<=Beach) return 0;
    if (habitat==Alpine || habitat==Steppe) return ground==Tundra && grain%14==1 ? 1 : 0;

    // A tree owns one jittered site. Each canopy column resolves its own
    // distance to that site, including those in different mesh chunks.
    const auto site=Hash(cell.x>>3,1,cell.z>>3,seed+421);
    const int dx=(cell.x&7)-2-int((site>>4)&3);
    const int dz=(cell.z&7)-2-int((site>>6)&3);
    const int r2=dx*dx+dz*dz;
    const bool pine=habitat==Boreal;
    if (r2<=((pine || habitat==Savanna) ? 5 : 8) && Unit(Mix(site))<density) {
        const int height=(habitat==Rainforest?9:pine?7:5)+int(site&3);
        return 16*height+r2;
    }
    if (ground==Snow) return 0;
    if (grain%73==0) return (grain&1) ? 2 : 3;
    if (habitat==Wetland || habitat==Rainforest) return grain%6==0 ? 4 : 0;
    return grain%11==0 ? 1 : 0;
}

using Cover=surface_contract::Use;
using Control=surface_contract::Ground;
std::atomic<const surface_contract::CodecV1*> codec{};

int Road(const Control& k,const Cell& cell) {
    const int run=(k.finish&1)?cell.x:cell.z;
    if (k.use==Cover::Rail) return (k.finish&2) || run%3==0 ? Track : Sleepers;
    if (k.use==Cover::Asphalt) return k.finish&4?Shoulder:Tar;
    if (k.finish&4) return Shoulder;
    return (k.finish&2) && (run%7<4 || k.use==Cover::Runway) ? Divider : Tar;
}

bool Generate(Input a,Scalar& out,std::string& error) {
    if (!std::all_of(a.begin(),a.end(),[](const Scalar& v){return v.IsNumeric() && typed::Valid(v);}))
        return Invalid(error,"体素列需要数值输入");
    i64 basis{},key{},width{};
    if (!typed::Integer(a[2],basis) || basis<0 || !typed::Integer(a[5],key) ||
        !typed::Integer(a[6],width) || !Grid(width))
        return Invalid(error,"需要地理约束与 256 至 16777216 之间的二次幂网格");
    const auto arg=[&](int i){return typed::Real(a[i]);};
    const auto cell=Locate(arg(0),arg(1),int(width));
    const auto k=codec.load(std::memory_order_acquire)->decode(static_cast<std::uint64_t>(basis));
    const double temp=arg(3),rain=std::max(0.,arg(4)),rise=arg(7),sea=arg(8);
    if (rise<.25 || rise>1024) return Invalid(error,"体素纵向步长超出范围");
    const auto level=[&](double value) {
        return int(std::clamp(std::round((value-sea)/rise),double(floorLevel),double(ceiling+1)));
    };
    const auto extent=[&](double height) {return int(std::clamp(std::round(height/rise),1.,65535.));};
    const auto store=[&](Column column) {
        const auto highest=column.top+std::max(column.span,column.Deck());
        if (column.top<floorLevel+2 || highest>ceiling ||
            (column.Built() && (column.span>4095 || column.detail>511)) ||
            (column.habitat==Bridge && column.detail-column.span>63))
            return Invalid(error,"地表或结构超出当前纵向范围，请调整基准面或纵向步长");
        out=Scalar(column.Pack());
        return true;
    };
    const auto seed=Word(key);
    int top=level(k.metres);
    if (top<floorLevel+2 || top>ceiling)
        return Invalid(error,"高程超出当前体素列范围，请调整基准面或纵向步长");
    const bool bridge=k.use==Cover::Deck;
    const bool inlet=bridge && k.height==Cover::Sea;
    const bool river=bridge && k.height==Cover::River;
    const bool fresh=river || (bridge && k.height==Cover::Lake) || k.use==Cover::Lake || k.use==Cover::River;
    const bool marine=inlet || k.use==Cover::Sea;
    // Only an actual change to the ocean datum may submerge mapped land.
    const bool flood=sea>0 && k.nearSea && k.metres<sea;
    if (fresh || (marine && k.metres<sea) || flood) {
        const bool flowing=river || k.use==Cover::River;
        const double depthMetres=flowing?1.6+std::min(k.shore*.18,6.):2.+std::min(k.shore*.13,28.);
        const int stage=fresh && !flood ? top : 0;
        const int bed=fresh && !flood ? stage-extent(depthMetres) : std::min(-1,top);
        const int water=std::max(1,stage-bed);
        const int soil=fresh ? (flowing?Pebble:Clay) : water*rise>1300?Basalt:water*rise>160?Granite:
                       k.shore<10?Sand:Silt;
        if (bridge) {
            const int deck=water+extent(8.);
            return store({bed,water,soil,deck,int(k.finish),0,Bridge});
        }
        const int place=temp < (fresh?-3.:-12.) ? Glacier : fresh ? (flowing?River:Lake) :
                        water*rise>2200 ? Abyss : water*rise>35 ? Ocean : Shelf;
        return store({bed,water,soil,0,0,0,place});
    }
    if (bridge) return store({top,0,Concrete,extent(6.),int(k.finish),0,Bridge});
    if (k.use==Cover::Building || k.use==Cover::Tower || k.use==Cover::Warehouse) {
        const int high=extent(k.height);
        const int raised=k.clearance?std::min(high-1,extent(k.clearance)):0;
        const int type=k.use==Cover::Tower?HighRise:k.use==Cover::Warehouse?Depot:House;
        return store({top,high,Concrete,raised,int(k.finish),0,type});
    }
    if (k.use==Cover::Asphalt || k.use==Cover::Arterial || k.use==Cover::Rail || k.use==Cover::Runway) {
        const int type=k.use==Cover::Rail?Railway:k.use==Cover::Runway?Airfield:Street;
        return store({top,0,Road(k,cell),0,0,0,type});
    }
    if (k.use==Cover::Quay || k.use==Cover::Port) {
        return store({top,0,k.use==Cover::Quay?Seawall:Concrete,0,0,0,Harbour});
    }
    if (k.use==Cover::Residential || k.use==Cover::Industrial || k.use==Cover::Commercial) {
        const int type=k.use==Cover::Residential?Town:k.use==Cover::Industrial?Works:Centre;
        return store({top,0,type==Works?Concrete:Pavers,0,0,0,type});
    }
    if (k.use==Cover::Sport) return store({top,0,Turf,0,0,0,Playground});
    if (k.use==Cover::Trail) return store({top,0,Path,0,0,0,Street});
    if (k.use==Cover::Cropland) {
        const bool furrow=((cell.x+cell.z/3)&7)==0;
        return store({top,0,furrow?Furrow:Crops,0,0,0,Fields});
    }

    const double lon=cell.u*tau,lat=(.5-cell.v)*tau/2,radius=double(width)/tau,cosLat=std::cos(lat);
    const Position site{radius*cosLat*std::cos(lon),radius*std::sin(lat),radius*cosLat*std::sin(lon)};
    const double exposure=site.Noise(86,seed+1);
    const double cover=site.Noise(16,seed+2);
    const double wet=rain+.43*exposure+.14*cover;
    const double localTemp=temp-.0055*std::max(0.,k.metres-450.);
    double density=.09;
    int ground=Grass,habitat=Meadow;
    if (k.use==Cover::Beach || (k.use==Cover::Wild && k.nearSea && k.coastal &&
        k.shore<6. && k.metres<3. && k.slope<.12)) {
        habitat=Beach;ground=k.slope>.11?Pebble:Sand;
    } else if (k.use==Cover::Ice || (k.use==Cover::Wild && (localTemp<-15 || (k.metres>3500 && localTemp<-2)))) {
        habitat=Glacier;ground=Snow;
    } else if (k.use==Cover::Rock || k.slope>.95 || (k.metres>4000 && k.use==Cover::Wild)) {
        habitat=Alpine;ground=localTemp<-3?Snow:Granite;
    } else if (k.use==Cover::Park) {
        habitat=Gardens;ground=Lawn;density=.36;
    } else if (k.use==Cover::Orchard) {
        habitat=Groves;ground=Olive;density=.96;
    } else if (k.use==Cover::Wetland) {
        habitat=Wetland;ground=Rushes;density=.22;
    } else if (k.use==Cover::Grass || k.use==Cover::Scrub) {
        ground=wet<1?Tundra:Grass;density=k.use==Cover::Scrub?.23:.02;
    } else if (k.use==Cover::Forest) {
        habitat=localTemp<7?Boreal:wet>3.4 && localTemp>19?Rainforest:Woods;
        ground=localTemp<-6?Snow:cover<-.08?Moss:Grass;density=.98;
    } else if (k.use==Cover::Bare || (wet<.48 && localTemp>10)) {
        habitat=exposure>.35?Badlands:Desert;
        ground=k.slope>.2?Gravel:habitat==Desert?Sandstone:RedEarth;
    } else if (localTemp<1 && wet<1.35) {
        habitat=Steppe;ground=Tundra;
    } else if (localTemp<8) {
        habitat=Boreal;ground=localTemp<-6?Snow:Tundra;density=.65;
    } else if (wet>4.1 && localTemp>20) {
        habitat=Rainforest;ground=cover<.22?Moss:Grass;density=.96;
    } else if (wet>1.6) {
        habitat=Woods;ground=cover<-.32?Moss:Grass;density=.72;
    } else if (localTemp>19) {
        habitat=Savanna;ground=Tundra;density=.15;
    }
    density=std::clamp((density+exposure*.12+cover*.07)*(1.-Smooth(.48,.9,k.slope)),0.,1.);
    const int plant=Vegetation(cell,habitat,ground,density,seed);
    int gap=0,roof=0;
    if (k.metres>35. && k.shore>22. && habitat!=Glacier && habitat!=Gardens) {
        const double tube=std::abs(site.Noise(41,seed+49)+.125*cover);
        if (tube<.098) {
            gap=int(std::round(6.*std::sqrt(1.-tube*tube/(.098*.098))));
            roof=std::clamp(int(std::round(9.+site.Noise(63,seed+57)*8.)),3,15);
        }
    }
    return store({top,0,ground,plant,roof,gap,habitat});
}

template<bool biome>
bool ReadColumn(Input a,Scalar& out,std::string& error) {
    i64 packed{};
    if (!typed::Integer(a[0],packed) || packed<0) return Invalid(error,"无效的体素列");
    const auto c=Column::Unpack(packed);
    if constexpr (biome) {
        out=Scalar(i64(c.habitat));
    } else {
        if (!a[1].IsNumeric() || typed::Real(a[1])<=0) return Invalid(error,"纵向步长必须为正");
        out=Scalar(c.top*typed::Real(a[1]));
    }
    return true;
}

template<bool overlay>
bool Section(Input a,Scalar& out,std::string& error) {
    i64 number{},level{},width{};
    if (!typed::Integer(a[0],number) || number<0 || !typed::Integer(a[1],level) ||
        level<floorLevel || level>ceiling || !a[2].IsNumeric() || !a[3].IsNumeric() ||
        !typed::Integer(a[4],width) || !Grid(width)) return Invalid(error,"无效的剖面坐标");
    const auto cell=Locate(typed::Real(a[2]),typed::Real(a[3]),int(width));
    if constexpr (overlay) {
        const auto* root=std::get_if<std::string>(&a[5].StorageValue());
        if (!root || number>63) return Invalid(error,"请指定分页资源和有效的自然材质");
        std::optional<i64> block;
        if (!storage.load()->Find(*root,Page(cell.x,cell.z,int(width),int(level)),Slot(cell.x,int(level),cell.z),block,error))
            return false;
        if (block && (*block<0 || *block>63)) return Invalid(error,"改造材质无效");
        out=Scalar(block.value_or(number));
    } else {
        out=Scalar(i64(At(Column::Unpack(number),int(level),cell.x,cell.z)));
    }
    return true;
}

bool Edit(Input a,Scalar& out,std::string& error) {
    const auto* root=std::get_if<std::string>(&a[0].StorageValue());
    i64 x{},y{},z{},material{},width{};
    if (!root || !typed::Integer(a[1],x) || !typed::Integer(a[2],y) || !typed::Integer(a[3],z) ||
        !typed::Integer(a[4],material) || !typed::Integer(a[5],width) || !Grid(width) ||
        material< -1 || material>63 || x<0 || x>=width || y<=floorLevel+1 || y>ceiling || z<0 || z>=width/2)
        return Invalid(error,"体素坐标或材质超出范围");
    sdk::PageDelta patch;
    patch.page=Page(int(x),int(z),int(width),int(y));
    patch.slot=Slot(int(x),int(y),int(z));
    if (material>=0) patch.value=material;
    std::string next;
    if (!storage.load()->Apply(*root,std::span<const sdk::PageDelta>(&patch,1),next,error)) return false;
    out=Scalar(std::move(next));
    return true;
}

constexpr Provider functions[]{
    {9,nullptr,Generate},
    {2,nullptr,ReadColumn<false>},
    {1,nullptr,ReadColumn<true>},
    {5,nullptr,Section<false>},
    {6,nullptr,Section<true>},
    {6,nullptr,Edit},
};

constexpr native::Service capabilities[]{
    native::Provide("calculation","volume.column.v2",functions[0]),
    native::Provide("calculation","volume.top.v2",functions[1]),
    native::Provide("calculation","volume.biome.v2",functions[2]),
    native::Provide("calculation","volume.material.v2",functions[3]),
    native::Provide("calculation","volume.overlay.v3",functions[4]),
    native::Provide("calculation","volume.edit.v3",functions[5]),
};
constexpr auto extension=native::Publish(WORLDLOOM_EXTENSION_ID,WORLDLOOM_EXTENSION_VERSION,capabilities);
} // namespace

WORLDLOOM_NATIVE_ENTRY const native::Exports* WORLDLOOM_NATIVE_CALL worldloom_extension_v1(
        const native::Imports* host) noexcept {
    if (!native::Compatible(host)) return nullptr;
    const auto* api=host->Find<sdk::PageServicesV1>("host","pages.v1");
    if (!api || !api->Apply || !api->Find) return nullptr;
    const auto* contract=host->Find<surface_contract::CodecV1>("contract",surface_contract::service);
    if (!contract || !contract->decode) return nullptr;
    codec.store(contract);
    storage.store(api);
    return &extension;
}
} // namespace worldloom::apps::computation
