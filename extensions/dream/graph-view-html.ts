import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { GraphViewData } from "./graph.ts";

const styles = `
:root { color-scheme:light; --ink:#132e39; --quiet:#45606b; --paper:#f7faf9; --field:#e9f1f3; --line:#9fb6be; --focus:#8a4b26;
  font:100%/1.55 system-ui, 'Microsoft YaHei UI', sans-serif; color:var(--ink); background:var(--paper); }
* { box-sizing:border-box; }
[hidden] { display:none !important; }
body { margin:0; }
header { background:var(--ink); color:#f0f8f9; }
.heading { display:flex; flex-wrap:wrap; gap:.65rem 2rem; align-items:end; justify-content:space-between; padding:1.6rem 0 1.4rem; }
.frame { width:min(92%, 90rem); margin-inline:auto; }
h1, h2, h3, p { margin:0; }
h1 { font:600 clamp(1.9rem, 4vw, 2.9rem)/1.14 Georgia, 'Songti SC', SimSun, serif; }
.heading p { color:#c4dade; margin-top:.45rem; }
#origin { font-variant-numeric:tabular-nums; overflow-wrap:anywhere; }
.workspace { display:grid; grid-template-columns:minmax(0, 1fr) minmax(15rem, 24rem); gap:clamp(1rem, 3vw, 2.2rem); padding:1.35rem 0 2rem; align-items:start; }
.map { border:1px solid var(--line); }
.map-top { padding:.8rem 1rem; display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:.55rem; }
.map-top h2 { font-size:1rem; }
#counts, #map-guide, .detail { font-size:.9rem; color:var(--quiet); overflow-wrap:anywhere; }
#map-area { position:relative; min-height:21rem; height:min(64vh, 42rem); background:var(--field); border-block:1px solid var(--line); }
#stage { position:absolute; inset:0; overflow:hidden; }
#stage:focus-visible { outline-offset:-4px; z-index:1; }
#map-state { position:absolute; inset:0; display:grid; place-content:center; padding:1.5rem; text-align:center; color:var(--quiet); }
#map-guide { padding:.7rem 1rem; }
#controls { display:flex; flex-wrap:wrap; gap:.3rem; }
button, select { font:inherit; color:var(--ink); border:1px solid #6d8790; background:#f2f8f8; border-radius:.3rem; }
button { padding:.25rem .7rem; min-height:2.6rem; cursor:pointer; }
button:hover, select:hover { background:#d9e9ed; }
button:active { background:#c6dde3; }
:focus-visible { outline:3px solid var(--focus); outline-offset:2px; }
select { display:block; width:100%; min-height:2.75rem; padding:.3rem; margin-top:.35rem; cursor:pointer; }
.inspector { min-width:0; }
.inspector h2 { font:600 1.42rem/1.2 Georgia, 'Songti SC', SimSun, serif; margin-bottom:.7rem; }
label { font-size:.9rem; font-weight:650; }
#inspection { padding:1rem 0; overflow-wrap:anywhere; }
#inspection h3 { font-size:1.05rem; margin-bottom:.3rem; }
#inspection h4 { margin:.9rem 0 .25rem; font-size:.95rem; }
#inspection ul { padding-inline-start:1.4rem; margin:0; max-height:18rem; overflow:auto; }
#inspection li + li { margin-top:.5rem; }
.legend { border-top:1px solid var(--line); padding-top:.8rem; }
.legend h3 { font-size:.95rem; margin-bottom:.4rem; }
#kinds, .line-legend { display:flex; flex-wrap:wrap; list-style:none; padding:0; gap:.25rem 1rem; margin:0 0 .6rem; font-size:.88rem; }
.dot { display:inline-block; width:.65rem; height:.65rem; margin-inline-end:.35rem; background:var(--symbol); border-radius:50%; }
.edge-key { display:inline-block; width:1.3rem; border-top:2px solid #476c79; margin-inline-end:.3rem; vertical-align:.26em; }
.edge-key.provisional { border-top-style:dashed; border-color:#875b30; }
@media (max-width:52rem) { .workspace { grid-template-columns:1fr; } #map-area { min-height:18rem; height:48vh; } }
`;

const license = `
Bundled third-party software is distributed under the MIT License.

Graphology and graphology-layout-forceatlas2:
Copyright (c) 2016-2021 Guillaume Plique (Yomguithereal)
graphology-utils:
Copyright (c) 2017-2021 Guillaume Plique (Yomguithereal)
Sigma:
Copyright (C) 2013-2025, Alexis Jacomy, Guillaume Plique, Benoît Simard https://www.sigmajs.org
events:
Copyright Joyent, Inc. and other Node contributors.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
`;

let bundle: Promise<string> | undefined;

async function browserCode(): Promise<string> {
  const build = await Bun.build({
    entrypoints: [fileURLToPath(new URL("./graph-viewer.ts", import.meta.url))],
    target: "browser", format: "iife", minify: true, sourcemap: "none", throw: false,
  });
  const js = build.outputs[0];
  if (!build.success || !js) throw new Error(`Could not bundle the Dream graph viewer: ${build.logs.join("; ")}`);
  return (await js.text()).replace(/<\/script/gi, "<\\/script");
}

export async function renderGraphHtml(data: GraphViewData): Promise<string> {
  bundle ??= browserCode().catch(error => { bundle = undefined; throw error; });
  const script = await bundle;
  const nonce = randomUUID();
  const payload = JSON.stringify(data).replace(/[<&]/g, char => char === "<" ? "\\u003c" : "\\u0026");
  return `<!doctype html>
<!--${license}-->
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Dream 记忆图谱</title>
<style>${styles}</style>
</head>
<body>
<header><div class="frame heading">
<div><h1>Dream 记忆图谱</h1><p id="origin"></p></div>
<p>离线快照 · 只读</p>
</div></header>
<main class="frame workspace">
<section class="map" aria-labelledby="map-title">
<div class="map-top"><div><h2 id="map-title">关系图</h2><p id="counts"></p></div>
<div id="controls" hidden><button type="button" id="zoom-in">放大</button><button type="button" id="zoom-out">缩小</button><button type="button" id="reset-view">重置视图</button></div></div>
<div id="map-area"><div id="stage" aria-label="记忆节点关系图" aria-describedby="map-guide" tabindex="0" hidden></div><p id="map-state" role="status">正在读取快照…</p></div>
<p id="map-guide" hidden>拖动可平移，滚动可缩放。键盘用方向键、+ / − 和 Home。查看条目可悬停，也可在索引中选择。</p>
<noscript>请在本地浏览器启用 JavaScript 以查看图谱和条目索引。</noscript>
</section>
<section class="inspector" aria-labelledby="inspection-title">
<h2 id="inspection-title">条目与关系</h2>
<div id="picker" hidden><label for="node-picker">选择记忆条目</label><select id="node-picker"></select></div>
<div id="inspection"></div>
<div id="legend" class="legend" hidden>
<h3>读图说明</h3><ul id="kinds"></ul>
<ul class="line-legend"><li><span class="edge-key"></span>已验证关系</li><li><span class="edge-key provisional"></span>待核实关系</li></ul>
<p class="detail">节点大小表示重要程度，线条粗细表示关系权重，箭头指向目标。图中距离不代表因果关系。</p>
</div></section>
</main>
<script id="dream-data" type="application/json">${payload}</script>
<script nonce="${nonce}">${script}</script>
</body>
</html>`;
}
