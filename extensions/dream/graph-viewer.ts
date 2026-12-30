import { MultiDirectedGraph } from "graphology";
import forceAtlas2 from "graphology-layout-forceatlas2";
import Sigma from "sigma";
import type { GraphEdge, GraphNode, GraphViewData } from "./graph.ts";

const groups: Record<GraphNode["kind"], { label: string; color: string }> = {
  fact: { label: "事实", color: "#176a70" }, lesson: { label: "经验", color: "#8b385f" },
  reflection: { label: "反思", color: "#4e5177" }, meta: { label: "知识边界", color: "#8a4b26" },
  candidate: { label: "候选", color: "#52676f" },
};
const statuses: Record<GraphNode["status"], string> = {
  candidate: "待核实", active: "有效", disputed: "有争议", superseded: "已替代", archived: "已归档", review: "需复核",
};
const relations: Record<GraphEdge["relation"], string> = {
  related_to: "关联", depends_on: "依赖", solves: "解决", contradicts: "相矛盾", derived_from: "来自", supersedes: "替代",
};
type Node = { x: number; y: number; label: string; color: string; size: number };
type Edge = { weight: number; hidden: boolean };

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing graph document element: ${id}`);
  return node as T;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function describe(data: GraphViewData): (id: string) => void {
  const nodes = new Map(data.nodes);
  const edges = new Map<string, GraphViewData["edges"]>();
  for (const edge of data.edges) {
    for (const id of [edge.source, edge.target]) {
      const list = edges.get(id);
      if (list) list.push(edge);
      else edges.set(id, [edge]);
    }
  }
  const menu = byId<HTMLSelectElement>("node-picker");
  const panel = byId("inspection");
  for (const [id, node] of data.nodes) {
    const option = element("option", `${node.title} (${groups[node.kind].label})`);
    option.value = id;
    menu.append(option);
  }
  for (const kind of new Set(data.nodes.map(([, node]) => node.kind))) {
    const group = groups[kind];
    const item = element("li");
    const dot = element("span", undefined, "dot");
    dot.style.setProperty("--symbol", group.color);
    item.append(dot, group.label);
    byId("kinds").append(item);
  }
  const label = (id: string) => nodes.get(id)?.title ?? id;
  let inspected: string | undefined;
  function inspect(id: string) {
    if (inspected === id) return;
    const node = nodes.get(id);
    if (!node) return;
    inspected = id;
    menu.value = id;
    const info = [`${groups[node.kind].label}：${statuses[node.status]}`];
    if (node.evidence.length) info.push(`证据：${node.evidence.join("、")}`);
    if (node.lastVerified) info.push(`最近验证：${new Date(node.lastVerified).toISOString().slice(0, 10)}`);
    panel.replaceChildren(element("h3", node.title), element("p", info.join("。"), "detail"));
    const adjacent = edges.get(id);
    if (adjacent?.length) {
      const list = element("ul");
      for (const edge of adjacent) {
        const item = element("li");
        item.append(element("p", `${label(edge.source)} → ${label(edge.target)}`),
          element("p", `${relations[edge.relation]}：${edge.verified ? "已验证" : "待核实"}${edge.evidence.length ? ` · 证据 ${edge.evidence.join("、")}` : ""}`, "detail"));
        list.append(item);
      }
      panel.append(element("h4", "已显示的关联"), list);
    } else {
      panel.append(element("p", "此条目没有显示的关联。", "detail"));
    }
  }
  menu.addEventListener("change", () => inspect(menu.value));
  const first = data.nodes[0];
  if (first) {
    inspect(first[0]);
    byId("picker").hidden = false;
    byId("legend").hidden = false;
  }
  return inspect;
}

function relationLayer(renderer: Sigma<Node, Edge>, graph: MultiDirectedGraph<Node, Edge>, edges: GraphViewData["edges"]) {
  const canvas = renderer.createCanvas("relation-strokes", { beforeLayer: "nodes", style: { pointerEvents: "none" } });
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Cannot create a 2D edge layer");
  const pairs = new Map<string, GraphViewData["edges"]>();
  for (const edge of edges) {
    const key = JSON.stringify(edge.source < edge.target ? [edge.source, edge.target] : [edge.target, edge.source]);
    const pair = pairs.get(key);
    if (pair) pair.push(edge);
    else pairs.set(key, [edge]);
  }
  renderer.on("afterRender", () => {
    const { width, height } = renderer.getDimensions();
    const dpr = window.devicePixelRatio || 1;
    const pixelsX = Math.round(width * dpr), pixelsY = Math.round(height * dpr);
    if (canvas.width !== pixelsX || canvas.height !== pixelsY) {
      canvas.width = pixelsX;
      canvas.height = pixelsY;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const points = new Map<string, { x: number; y: number; radius: number }>();
    graph.forEachNode((id, attrs) => points.set(id, { ...renderer.graphToViewport(attrs), radius: renderer.scaleSize(attrs.size) }));
    for (const pair of pairs.values()) {
      for (const [index, edge] of pair.entries()) {
        const a = points.get(edge.source), b = points.get(edge.target);
        if (!a || !b) continue;
        const distance = Math.hypot(b.x - a.x, b.y - a.y);
        if (distance <= a.radius + b.radius + 4) continue;
        const spread = Math.min(distance / 2, 13 * (1 + Math.abs(index - (pair.length - 1) / 2)));
        const turn = Math.sign(index - (pair.length - 1) / 2) * spread * (edge.source < edge.target ? 1 : -1);
        const cx = (a.x + b.x) / 2 - (b.y - a.y) * turn / distance;
        const cy = (a.y + b.y) / 2 + (b.x - a.x) * turn / distance;
        const angle = Math.atan2(b.y - cy, b.x - cx);
        const tipX = b.x - Math.cos(angle) * (b.radius + 2);
        const tipY = b.y - Math.sin(angle) * (b.radius + 2);
        ctx.strokeStyle = ctx.fillStyle = edge.verified ? "#476c79" : "#875b30";
        ctx.lineWidth = 0.8 + edge.weight * 1.6;
        ctx.setLineDash(edge.verified ? [] : [4, 4]);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.quadraticCurveTo(cx, cy, tipX, tipY);
        ctx.stroke();
        const head = 5 + edge.weight * 2;
        ctx.beginPath();
        ctx.moveTo(tipX, tipY);
        ctx.lineTo(tipX - head * Math.cos(angle - 0.54), tipY - head * Math.sin(angle - 0.54));
        ctx.lineTo(tipX - head * Math.cos(angle + 0.54), tipY - head * Math.sin(angle + 0.54));
        ctx.fill();
      }
    }
  });
  renderer.scheduleRender();
}

function plot(data: GraphViewData, inspect: (id: string) => void) {
  const stage = byId("stage");
  const state = byId("map-state");
  const controls = byId("controls");
  const guide = byId("map-guide");
  const graph = new MultiDirectedGraph<Node, Edge>({ allowSelfLoops: false });
  for (const [index, [id, node]] of data.nodes.entries()) {
    const angle = index * 2.399963229728653;
    const r = Math.sqrt(index + 1);
    graph.addNode(id, { x: r * Math.cos(angle), y: r * Math.sin(angle), label: node.title, color: groups[node.kind].color, size: 4 + node.weight });
  }
  for (const edge of data.edges) graph.addDirectedEdge(edge.source, edge.target, { weight: edge.weight, hidden: true });
  let renderer: Sigma<Node, Edge> | undefined;
  function fallback() {
    renderer?.kill();
    renderer = undefined;
    stage.hidden = controls.hidden = guide.hidden = true;
    stage.replaceChildren();
    state.hidden = false;
    state.textContent = "浏览器未能绘制 WebGL 图谱。仍可在条目索引中阅读记忆和关系。";
  }
  try {
    if (graph.order > 1) {
      forceAtlas2.assign(graph, { iterations: graph.order > 80 ? 50 : 85, getEdgeWeight: "weight",
        settings: { ...forceAtlas2.inferSettings(graph), gravity: 0.8, scalingRatio: 3 } });
    }
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    stage.hidden = false;
    renderer = new Sigma(graph, stage, {
      stagePadding: 47, labelSize: 13, labelColor: { color: "#132e39" },
      labelRenderedSizeThreshold: 5, enableCameraRotation: false, minCameraRatio: 0.11, maxCameraRatio: 4,
      defaultDrawNodeLabel(ctx, node, settings) {
        if (!node.label) return;
        ctx.font = `${settings.labelWeight} ${settings.labelSize}px ${settings.labelFont}`;
        const gap = node.size + 4;
        const right = stage.clientWidth - node.x - gap - 3;
        const left = node.x - gap - 3;
        const textWidth = ctx.measureText(node.label).width;
        const alignRight = right >= textWidth || right >= left;
        const room = alignRight ? right : left;
        if (room < 12) return;
        let label = node.label;
        let width = textWidth;
        if (width > room) {
          do { label = label.slice(0, -1); width = ctx.measureText(`${label}…`).width; } while (width > room && label.length);
          label += "…";
        }
        const x = alignRight ? node.x + gap : node.x - gap - width;
        const y = node.y + settings.labelSize / 3;
        ctx.fillStyle = "#e9f1f3";
        ctx.fillRect(x - 1, y - settings.labelSize + 1, width + 2, settings.labelSize + 2);
        ctx.fillStyle = "#132e39";
        ctx.fillText(label, x, y);
      },
      ...(reduced ? { inertiaDuration: 0, zoomDuration: 0, doubleClickZoomingDuration: 0 } : {}),
    });
    if (data.edges.length) relationLayer(renderer, graph, data.edges);
    for (const canvas of Object.values(renderer.getCanvases())) {
      canvas.addEventListener("webglcontextlost", fallback, { once: true });
    }
    renderer.on("enterNode", ({ node }) => inspect(node));
    const camera = renderer.getCamera();
    const zoom = (factor: number) => camera.updateState(({ ratio }) => ({ ratio: ratio * factor }));
    const reset = () => camera.setState({ x: 0.5, y: 0.5, ratio: 1, angle: 0 });
    byId("zoom-in").addEventListener("click", () => zoom(0.78));
    byId("zoom-out").addEventListener("click", () => zoom(1 / 0.78));
    byId("reset-view").addEventListener("click", reset);
    stage.addEventListener("keydown", event => {
      const { x, y, ratio } = camera.getState();
      const delta = 0.07 * ratio;
      switch (event.key) {
        case "+": case "=": zoom(0.78); break;
        case "-": zoom(1 / 0.78); break;
        case "Home": reset(); break;
        case "ArrowLeft": camera.setState({ x: x - delta }); break;
        case "ArrowRight": camera.setState({ x: x + delta }); break;
        case "ArrowUp": camera.setState({ y: y + delta }); break;
        case "ArrowDown": camera.setState({ y: y - delta }); break;
        default: return;
      }
      event.preventDefault();
    });
    state.hidden = true;
    controls.hidden = guide.hidden = false;
  } catch { fallback(); }
}

function start() {
  const raw = byId("dream-data").textContent;
  const data = JSON.parse(raw ?? "null") as GraphViewData;
  byId("origin").textContent = `${data.scope === "project" ? "当前项目" : "全局记忆"} · ${data.version ? `版本 ${data.version}` : "尚未提交版本"}`;
  byId("counts").textContent = `显示 ${data.nodes.length} / ${data.totalNodes} 个条目，${data.edges.length} / ${data.totalEdges} 条关系`;
  if (!data.nodes.length) {
    byId("map-state").textContent = data.version ? "此版本没有可展示的记忆。个人偏好不会进入图谱。" : "这个范围还没有已提交的记忆。";
    byId("inspection").append(element("p", "有可展示的条目后，重新导出查看。", "detail"));
    return;
  }
  const inspect = describe(data);
  requestAnimationFrame(() => plot(data, inspect));
}

try { start(); }
catch { byId("map-state").textContent = "无法读取图谱快照。请重新导出。"; }
