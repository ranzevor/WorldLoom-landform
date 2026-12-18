const icons={
  cube:'M12 2 2.7 7v10l9.3 5 9.3-5V7L12 2Zm0 20V12L2.7 7M12 12l9.3-5M7.5 4.5l9 5',
  globe:'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM2 12h20M12 2c-5.7 5-5.7 15 0 20m0-20c5.7 5 5.7 15 0 20',
  terrain:'m2 19 6-11 4 6 4-10 6 15H2Zm12-10 2 2 2-2M6 4h.1',
  cut:'m12 2 10 5-10 5L2 7l10-5ZM2 12l10 5 10-5M2 17l10 5 10-5',
  walk:'M16 4a1.6 1.6 0 1 1-3.2 0A1.6 1.6 0 0 1 16 4ZM6 12l1-3 5-2 4 5h3M12 7l-2 7 5 3 1.5 5M10 14l-2 4-4 3',
  rest:'m6 5-4 4 4 4M2 9h13a6 6 0 0 1 0 12H8',
  redo:'m18 5 4 4-4 4m4-4H9a6 6 0 0 0 0 12h7',
  save:'M4 3h12l5 5v13H3V3h1Zm3 0v6h9V3M7 21v-7h10v7',
  inspect:'M2 10V4a2 2 0 0 1 2-2h6M14 2h6a2 2 0 0 1 2 2v6m0 4v6a2 2 0 0 1-2 2h-6m-4 0H4a2 2 0 0 1-2-2v-6M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  dig:'M3 21 17 7m-9-4a14 14 0 0 1 13 13l-6-7-7-6ZM15 4l3-2 4 4-3 3',
  put:'m11 3 9 4.8-9 5-9-5L11 3Zm0 10v9l-9-5V8m16 5v8m-4-4h8',
  restore:'M3 10a9 9 0 1 1 2 8M3 4v6h6m3-3v6l4 2',
  sun:'M16.6 12a4.6 4.6 0 1 1-9.2 0 4.6 4.6 0 0 1 9.2 0ZM12 2v2m10 8h-2m-8 10v-2M2 12h2m13.6-5.6L19 5m0 14-1.4-1.4M5 19l1.4-1.4M5 5l1.4 1.4',
  lamp:'M8 15a7 7 0 1 1 8 0v2H8v-2Zm1 5h6m-4 2h2',
  less:'M5 12h14',more:'M12 5v14M5 12h14',down:'m6 9 6 6 6-6',
  close:'M5 5l14 14M19 5 5 19',up:'m6 15 6-6 6 6',
  help:'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM9.2 9a2.8 2.8 0 1 1 4 2.6c-1.2.7-1.2 1-1.2 2.4m0 3h.01',
  search:'M17.5 10.5a7 7 0 1 1-14 0 7 7 0 0 1 14 0ZM16 16l5 5',
  place:'M19 10c0 5-7 12-7 12s-7-7-7-12a7 7 0 0 1 14 0Zm-4.5 0a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z',
  target:'M12 2v5m0 10v5M2 12h5m10 0h5m3-5a9.4 9.4 0 0 0-16 0m0 10a9.4 9.4 0 0 0 16 0',
  back:'M20 12H4m7-7-7 7 7 7',
  expand:'M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6',
  water:'M2 8c4 4 6-4 10 0s6-4 10 0M2 13c4 4 6-4 10 0s6-4 10 0M2 18c4 4 6-4 10 0s6-4 10 0',
  go:'M3 12h17m-7-7 7 7-7 7',locate:'m3 10 18-7-7 18-3-8-8-3Z',
  menu:'M4 6h16M4 12h16M4 18h16'
};
const icon=name=>'<svg aria-hidden="true" viewBox="0 0 24 24"><path d="'+icons[name]+'"/></svg>';
const button=(id,symbol,tip,name="")=>'<button id="'+id+'" title="'+tip+'" aria-label="'+tip+'">'+icon(symbol)+(name?'<span>'+name+'</span>':"")+'</button>';
const dismiss=()=>'<button class="dismiss" title="关闭" aria-label="关闭">'+icon("close")+'</button>';
const miniCube='<i class="block"><i></i><i></i><i></i></i>';

export function cube(material) {
  const box=document.createElement("span");
  box.innerHTML=miniCube;
  const node=box.firstChild;
  node.style.setProperty("--top",material.color);
  node.style.setProperty("--side",material.side||material.color);
  return node;
}

export function panel(element,signal) {
  const root=element.attachShadow({mode:"open"});
  const css=document.createElement("link");
  css.rel="stylesheet";
  css.href=new URL("./surface.css",import.meta.url).href;
  const styleReady=new Promise((resolve,reject)=>{
    const finish=error=>{
      signal.removeEventListener("abort",cancel);
      css.onload=css.onerror=null;
      if (error) reject(error);
      else resolve();
    };
    const cancel=()=>finish(signal.reason);
    signal.addEventListener("abort",cancel,{once:true});
    css.onload=()=>finish();
    css.onerror=()=>finish(Error("无法加载地表界面样式"));
  });
  const view=document.createElement("div");
  view.id="surface";
  view.innerHTML=`
    <canvas id="land" tabindex="0" aria-label="三维体素地表"></canvas>
    <canvas id="planet" tabindex="0" hidden aria-label="轨道视角"></canvas>
    <div id="vignette"></div>
    <div id="cursor" hidden></div>
    <header>
      <div class="identity glass">
        ${button("return","back","返回工作台")}
        <div class="brand"><b id="title"></b><span id="version"></span></div>
        <i class="sep"></i>
        <button id="openSearch" aria-label="查找地点" title="地名或经纬度  /">${icon("place")}<span id="place"></span>${icon("down")}</button>
      </div>
      <nav class="glass" aria-label="观察方式">
        ${button("globe","globe","地球全貌  Home","轨道")}
        ${button("ground","terrain","俯瞰地表  G","地表")}
        ${button("section","cut","切开地层  X","剖面")}
        ${button("walk","walk","进入或退出步行  F","步行")}
      </nav>
      <div class="actions glass">
        ${button("help","help","操作说明  ?")}
        ${button("full","expand","切换全屏")}
        <i class="sep"></i>
        ${button("save","save","保存作品  Ctrl S","保存")}
      </div>
    </header>
    <div id="mapControls" class="glass" hidden></div>
    <div id="sectionBar" class="glass" hidden>
      <div><span>水平剖面</span><b id="altitude"></b></div>
      ${button("lower","less","向下一层  [")}
      <input id="slice" type="range" aria-label="剖切高度">
      ${button("higher","more","向上一层  ]")}
      <input type="number" id="level" step="1" aria-label="层号">
      ${button("dry","water","隐藏或显示水体","水体")}
    </div>
    <div id="navTools">
      <button class="glass" id="north" title="朝北" aria-label="朝北">
        <span id="dial"><i>N</i><i></i><i></i></span>
      </button>
      <div class="glass rail">
        ${button("in","more","放大  +")}
        ${button("out","less","缩小  −")}
        <i class="rule"></i>
        ${button("home","target","回到当前位置上空")}
      </div>
      <div class="glass rail" id="lighting">
        ${button("sun","sun","切换日光与黄昏")}
        ${button("lamp","lamp","随身照明  L")}
      </div>
    </div>
    <aside id="location" class="glass" aria-label="当前位置">
      <button id="overview" title="点按小地图平移视角" aria-label="地表小地图">
        <canvas id="map" width="144" height="144"></canvas>
        <i>N</i>
      </button>
      <div class="readout">
        <div class="row"><span class="dot"></span><b id="habitat"></b></div>
        <span id="geo"></span>
        <div class="row height"><span id="elevation"></span><span id="gridScale"></span></div>
      </div>
    </aside>
    <div id="loading" class="glass"><i></i><span>正在读取地形</span><progress max="1" value="0"></progress></div>
    <div id="dock">
      <output id="scale" hidden></output>
      <div id="hover" hidden><span></span></div>
      <div id="tools" class="glass" role="toolbar" aria-label="方块工具">
        ${button("inspect","inspect","查看方块  1","勘察")}
        ${button("dig","dig","移除方块  2","挖掘")}
        ${button("put","put","在选中面放置方块  3","放置")}
        ${button("restore","restore","恢复原有方块  4","还原")}
        <i class="sep"></i>
        <button id="palette" title="选择材质  B"><span></span><strong></strong>${icon("up")}</button>
        <i class="sep"></i>
        ${button("undo","rest","撤销  Ctrl Z")}
        ${button("redo","redo","重做  Ctrl Y")}
      </div>
      <button id="landHere" class="primary" hidden>${icon("terrain")}<span>进入此处地表</span>${icon("go")}</button>
      <div id="hint"></div>
    </div>
    <section id="searchPanel" class="glass sheet" hidden>
      <div class="line"><h2>前往地点</h2>${dismiss()}</div>
      <label class="search">${icon("search")}<input id="query" type="search" placeholder="查找城市、地区或观测点" autocomplete="off"></label>
      <div id="places"></div>
      <form id="coordinate">
        <label>经度<input type="number" id="longitude" min="-180" max="180" step="any" required></label>
        <label>纬度<input type="number" id="latitude" min="-90" max="90" step="any" required></label>
        <button class="primary" aria-label="前往输入的经纬度" title="前往">${icon("go")}</button>
      </form>
    </section>
    <section id="materials" class="glass sheet" hidden>
      <div class="line"><h2>放置材质</h2>${dismiss()}</div>
      <div id="swatches"></div>
    </section>
    <section id="detail" class="glass sheet" hidden>
      <div class="line"><h2 id="blockName"></h2>${dismiss()}</div>
      <p id="coordinates"></p>
      <dl id="measure"></dl>
      <div class="line" id="gotoTarget">
        ${button("centerOn","target","将此处置于画面中心","居中")}
        ${button("stepOn","walk","前往此处步行","到此步行")}
      </div>
    </section>
    <section id="guide" class="glass sheet" hidden>
      <div class="line"><h2>探索与建造</h2>${dismiss()}</div>
      <dl>
        <dt>转动视角</dt><dd>左键拖动或单指滑动</dd>
        <dt>移动地表</dt><dd>右键拖动或 WASD</dd>
        <dt>靠近选点</dt><dd>滚轮、双指缩放或双击</dd>
        <dt>地球全貌</dt><dd>Home 或持续缩小</dd>
        <dt>步行 / 退出</dt><dd>F / Esc</dd>
        <dt>跳跃 / 上浮</dt><dd>空格</dd>
        <dt>疾跑 / 下潜</dt><dd>Shift / C</dd>
        <dt>剖面 / 调层</dt><dd>X / [ ]</dd>
        <dt>区域定位</dt><dd>滚轮靠近或双击落点</dd>
        <dt>切换工具</dt><dd>数字 1 至 4</dd>
        <dt>选择材质</dt><dd>B 或中键取样</dd>
      </dl>
      <h3 id="sourceTitle">地理数据与拟合</h3>
      <p id="source"></p>
      <div id="origins"></div>
      <div id="attribution"></div>
    </section>
    <div id="pad" hidden>
      <button data-key="KeyW" aria-label="向前">↑</button>
      <button data-key="KeyA" aria-label="向左">←</button>
      <button data-key="KeyS" aria-label="向后">↓</button>
      <button data-key="KeyD" aria-label="向右">→</button>
      <button data-key="Space">跃</button>
      <button data-key="KeyC">潜</button>
    </div>
    <div id="receipt" role="status" class="glass" hidden></div>
    <div id="alert" class="glass" role="alert" hidden>
      <span></span><button id="retry">重新读取</button>${dismiss()}
    </div>
  `;
  view.hidden=true;
  root.append(css,view);
  const byID=id=>root.getElementById(id);
  return {root,byID,view,styleReady};
}
