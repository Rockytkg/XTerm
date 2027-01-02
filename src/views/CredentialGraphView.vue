<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useRouter } from "vue-router";
import cytoscape from "cytoscape";
import { GitBranch, Link2, Minus, Plus, RefreshCw, SlidersHorizontal, Trash2 } from "@lucide/vue";
import AppTooltip from "../components/AppTooltip.vue";
import ConfirmDialog from "../components/ConfirmDialog.vue";
import { clearCredentialReferences, deleteCredential } from "../services/credentials.ts";
import {
  clearConnectionSavedCredential,
  setConnectionSavedCredential,
} from "../services/workspace.ts";
import { useAppPreferences } from "../composables/useAppPreferences.ts";
import { useDialogExitTeardown } from "../composables/useDialogExitTeardown.ts";
import { openContextMenu } from "../services/contextMenu.ts";
import { contextMenuItem, isEditableContextTarget } from "../utils/editableContext.ts";
import { useToasts } from "../composables/useToasts.ts";
import { useWorkspaceStore } from "../stores/workspaceStore.ts";
import {
  connectionEndpointLabel,
  isRdpProtocol,
  isSerialProtocol,
  isTelnetProtocol,
  isVncProtocol,
} from "../utils/connectionProtocols.ts";
import { isPrimaryModifier } from "../utils/platform.ts";
import { motionEnabled } from "../utils/motion/index.ts";
import { sliceGraphemePrefix } from "../utils/grapheme.ts";
import { createLogger } from "../utils/logger.ts";

const logger = createLogger("frontend.credentials.graph");

interface GraphCredential {
  id: string;
  name?: string;
  credType?: string;
}

interface GraphConnection {
  id: string;
  name?: string;
  protocol?: string;
  savedCredentialId?: string | null;
}

interface TopologyNode {
  id: string;
  kind: string;
  category: "resource" | "credential";
  entityId: string;
  title: string;
  subtitle: string;
  badge: string;
  protocol?: string;
  cardSvg?: string;
}

interface TopologyEdge {
  id: string;
  sourceNodeId: string;
  targetNodeId: string;
  label: string;
}

interface CredentialTopology {
  byId: Map<string, TopologyNode>;
  nodes: TopologyNode[];
  edges: TopologyEdge[];
}

interface TopologyLane {
  x: number;
  nodes: TopologyNode[];
}

interface RelationChange {
  action: "create" | "remove";
  persisted: boolean;
  connectionId: string;
  credentialId: string;
  sourceName: string;
  targetName: string;
}

type PendingRelation =
  | RelationChange
  | {
      action: "bulk-remove";
      persisted: boolean;
      relations: RelationChange[];
    };

interface PendingBulkDeleteCredential {
  id: string;
  name: string;
  usages: unknown[];
}

interface GraphColors {
  bgPrimary: string;
  bgSecondary: string;
  borderLight: string;
  textPrimary: string;
  textSecondary: string;
  accent: string;
  accentLight: string;
  info: string;
  infoBg: string;
  success: string;
  successBg: string;
  fontFamily: string;
}

interface SelectionPointer {
  clientX: number;
  clientY: number;
  target: EventTarget | null;
}

const emit = defineEmits<{
  "request-delete": [payload: { id: string; name: string }];
}>();
const props = withDefaults(
  defineProps<{
    credentials: GraphCredential[];
    connections: GraphConnection[];
    getUsages: (id: string) => unknown[];
    loading?: boolean;
    loadError?: string;
    reload: () => unknown;
  }>(),
  {
    loading: false,
    loadError: "",
  },
);

const { t } = useI18n();
const router = useRouter();
const { showToast } = useToasts();
const { activeUiTheme, resolvedTheme } = useAppPreferences();
const workspace = useWorkspaceStore();

const graphEl = ref<HTMLDivElement | null>(null);
const pendingRelation = ref<PendingRelation | null>(null);
const pendingBulkCredentialDelete = ref<{
  credentials: PendingBulkDeleteCredential[];
  usageCount: number;
} | null>(null);
const bulkCredentialDeleteOpen = ref(false);
const relationBusy = ref(false);
const relationDrawMode = ref(false);
const { scheduleExitTeardown, cancelExitTeardown } = useDialogExitTeardown();

let cy: cytoscape.Core | null = null;
let renderFrame = 0;
let layoutFitTimer = 0;
let activeDraftRelation: { sourceNodeId: string } | null = null;
let selectionMenuTimer = 0;
let selectionMenuPointer: SelectionPointer | null = null;

const NODE_SIZE = Object.freeze({ width: 292, height: 86 });
const DRAFT_TARGET_NODE_ID = "__relationship-draft-target";
const DRAFT_EDGE_ID = "__relationship-draft-edge";
const SELECTION_MENU_HOLD_MS = 520;
const SELECTION_MENU_MOVE_TOLERANCE = 10;

const topology = computed(() => buildCredentialTopology());
const pendingConfirmText = computed(() => {
  const relation = pendingRelation.value;
  if (!relation) return "";
  if (relation.action === "bulk-remove") {
    return t("relationshipGraph.confirm.credential.bulkRemove", {
      count: relation.relations.length,
    });
  }
  const action = relation.action === "create" ? "create" : "remove";
  return t(`relationshipGraph.confirm.credential.${action}`, {
    source: relation.sourceName,
    target: relation.targetName,
  });
});
const pendingConfirmTone = computed(() =>
  pendingRelation.value?.action === "remove" || pendingRelation.value?.action === "bulk-remove"
    ? "danger"
    : "info",
);
const pendingConfirmIcon = computed(() =>
  pendingRelation.value?.action === "remove" || pendingRelation.value?.action === "bulk-remove"
    ? Trash2
    : Link2,
);
const pendingBulkCredentialDeleteDescription = computed(() => {
  const pending = pendingBulkCredentialDelete.value;
  if (!pending) return "";
  return t("relationshipGraph.confirm.credentialDelete.bulkDescription", {
    count: pending.credentials.length,
    usageCount: pending.usageCount,
  });
});
const bulkDeleteBusy = ref(false);

onMounted(initGraph);

onBeforeUnmount(() => {
  if (renderFrame) window.cancelAnimationFrame(renderFrame);
  window.clearTimeout(layoutFitTimer);
  cancelSelectionMenuTimer();
  destroyGraph();
});

function initGraph() {
  if (!graphEl.value || cy) return;

  colors = readGraphColors();
  cy = cytoscape({
    container: graphEl.value,
    elements: [],
    boxSelectionEnabled: true,
    maxZoom: 2.8,
    minZoom: 0.25,
    selectionType: "additive",
    style: graphStyles(),
  });

  bindGraphEvents();
  scheduleRenderGraph();
}

function graphStyles(): cytoscape.StylesheetJson {
  const {
    bgSecondary,
    bgPrimary,
    fontFamily,
    textSecondary,
    accent,
    accentLight,
    info,
    infoBg,
    success,
    successBg,
  } = colors;

  return [
    {
      selector: "node",
      style: {
        shape: "round-rectangle",
        width: NODE_SIZE.width,
        height: NODE_SIZE.height,
        "background-color": bgSecondary,
        "background-image": (node) => node.data("cardSvg") || "none",
        "background-fit": "cover",
        "background-width": NODE_SIZE.width,
        "background-height": NODE_SIZE.height,
        "background-clip": "none",
        "background-opacity": 1,
        "border-width": 0,
        "overlay-opacity": 0,
        events: "yes",
      },
    },
    {
      selector: "node:selected, node.is-hovered",
      style: {
        "border-color": accent,
        "border-width": 2,
      },
    },
    {
      selector: "edge",
      style: {
        width: 2.4,
        "curve-style": "bezier",
        "line-color": info,
        "target-arrow-color": info,
        "target-arrow-shape": "triangle",
        "arrow-scale": 1,
        color: textSecondary,
        label: "data(label)",
        "font-family": fontFamily,
        "font-size": 14,
        "font-weight": "normal",
        "text-background-color": bgPrimary,
        "text-background-opacity": 0.86,
        // cytoscape 内置类型将 padding 标为 string，运行时为像素数值
        "text-background-padding": 5 as unknown as string,
        "text-rotation": "autorotate",
        "overlay-opacity": 0,
      },
    },
    {
      selector: "edge:selected",
      style: {
        width: 2.8,
        "line-color": accent,
        "target-arrow-color": accent,
      },
    },
    {
      selector: ".relationship-draft-edge",
      style: {
        width: 2,
        "line-color": accent,
        "target-arrow-color": accent,
        "line-style": "dashed",
        opacity: 0.72,
        label: "",
        "target-arrow-shape": "none",
      },
    },
    {
      selector: ".relationship-draft-target",
      style: {
        width: 1,
        height: 1,
        "background-opacity": 0,
        "border-opacity": 0,
        opacity: 0,
      },
    },
    {
      selector: 'node[kind = "connection"]',
      style: {
        "background-color": infoBg,
        "border-color": info,
      },
    },
    {
      selector: 'node[kind = "key-credential"]',
      style: {
        "background-color": accentLight,
        "border-color": accent,
      },
    },
    {
      selector: 'node[kind = "password-credential"]',
      style: {
        "background-color": successBg,
        "border-color": success,
      },
    },
  ];
}

function destroyGraph() {
  cancelDraftRelation();
  cy?.destroy();
  cy = null;
}

function bindGraphEvents() {
  if (!cy) return;
  const instance = cy;
  instance.on("mouseover", "node", (event: cytoscape.EventObject) => {
    (event.target as cytoscape.NodeSingular).addClass("is-hovered");
  });
  instance.on("mouseout", "node", (event: cytoscape.EventObject) => {
    (event.target as cytoscape.NodeSingular).removeClass("is-hovered");
  });
  instance.on("dbltap", "edge", (event: cytoscape.EventObject) => {
    const edge = event.target as cytoscape.EdgeSingular;
    if (edge.hasClass("relationship-draft-edge")) return;
    requestRemoveRelation(toTopologyEdgeFromCy(edge));
  });
  instance.on("dbltap", "node", (event: cytoscape.EventObject) => {
    if (relationDrawMode.value) return;
    openNodeTarget((event.target as cytoscape.NodeSingular).data() as TopologyNode);
  });
  instance.on("mousedown", "node", (event: cytoscape.EventObject) => {
    const node = event.target as cytoscape.NodeSingular;
    if (!relationDrawMode.value) return;
    if (event.originalEvent?.button !== 0) return;
    if (!canStartRelationFromNode(node.data() as TopologyNode)) return;
    startDraftRelation(node, event.position);
  });
  instance.on("mousedown", (event: cytoscape.EventObject) => {
    maybeScheduleSelectionMenu(event);
  });
  instance.on("mousemove", (event: cytoscape.EventObject) => {
    cancelSelectionMenuOnMove(event);
  });
  instance.on("mousemove", (event: cytoscape.EventObject) => {
    if (!activeDraftRelation) return;
    updateDraftRelation(event.position);
  });
  instance.on("mouseup", cancelSelectionMenuTimer);
  instance.on("mouseup", (event: cytoscape.EventObject) => {
    if (!activeDraftRelation) return;
    finishDraftRelation(event.position);
  });
  instance.on("tapstart", (event: cytoscape.EventObject) => {
    maybeScheduleSelectionMenu(event);
  });
  instance.on("tapdrag", (event: cytoscape.EventObject) => {
    cancelSelectionMenuOnMove(event);
  });
  instance.on("tapend", cancelSelectionMenuTimer);
}

function maybeScheduleSelectionMenu(event: cytoscape.EventObject) {
  const original = event.originalEvent;
  if (!original || relationDrawMode.value) return;
  if (!isPrimaryModifier(original) || original.button !== 0) return;
  if (!selectedElements()?.length) return;
  cancelSelectionMenuTimer();
  selectionMenuPointer = {
    clientX: original.clientX,
    clientY: original.clientY,
    target: original.target,
  };
  selectionMenuTimer = window.setTimeout(() => {
    const pointer = selectionMenuPointer;
    cancelSelectionMenuTimer();
    if (!pointer?.target || !selectedElements()?.length) return;
    pointer.target.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: pointer.clientX,
        clientY: pointer.clientY,
        ctrlKey: true,
      }),
    );
  }, SELECTION_MENU_HOLD_MS);
}

function cancelSelectionMenuOnMove(event: cytoscape.EventObject) {
  if (!selectionMenuPointer) return;
  const original = event.originalEvent;
  if (!original) return;
  const distance = Math.hypot(
    original.clientX - selectionMenuPointer.clientX,
    original.clientY - selectionMenuPointer.clientY,
  );
  if (distance > SELECTION_MENU_MOVE_TOLERANCE) cancelSelectionMenuTimer();
}

function cancelSelectionMenuTimer() {
  window.clearTimeout(selectionMenuTimer);
  selectionMenuTimer = 0;
  selectionMenuPointer = null;
}

function startDraftRelation(sourceNode: cytoscape.NodeSingular, position: cytoscape.Position) {
  if (!cy) return;
  const instance = cy;
  cancelDraftRelation();
  activeDraftRelation = { sourceNodeId: sourceNode.id() };
  instance.batch(() => {
    sourceNode.select();
    instance.add([
      {
        group: "nodes",
        data: { id: DRAFT_TARGET_NODE_ID, label: "" },
        position,
        classes: "relationship-draft-target",
        selectable: false,
        grabbable: false,
      } as cytoscape.ElementDefinition,
      {
        group: "edges",
        data: {
          id: DRAFT_EDGE_ID,
          source: sourceNode.id(),
          target: DRAFT_TARGET_NODE_ID,
          label: "",
          relation: "draft",
        },
        classes: "relationship-draft-edge",
        selectable: false,
      } as cytoscape.ElementDefinition,
    ]);
  });
}

function updateDraftRelation(position: cytoscape.Position) {
  const target = cy?.$id(DRAFT_TARGET_NODE_ID);
  if (!target?.length) return;
  target.position(position);
}

function finishDraftRelation(position: cytoscape.Position) {
  const sourceNodeId = activeDraftRelation?.sourceNodeId;
  const targetNodeId = nodeIdAtPosition(position, sourceNodeId);
  cancelDraftRelation();
  if (!sourceNodeId || !targetNodeId || sourceNodeId === targetNodeId) return;
  disableRelationDrawMode();
  requestCreateRelation({ sourceNodeId, targetNodeId });
}

function nodeIdAtPosition(position: cytoscape.Position, excludedNodeId = "") {
  if (!position || !cy) return "";
  const candidates = cy.nodes().filter((node) => {
    if (node.id() === excludedNodeId || node.id() === DRAFT_TARGET_NODE_ID) return false;
    const box = node.boundingBox({ includeLabels: false, includeOverlays: false });
    return (
      position.x >= box.x1 && position.x <= box.x2 && position.y >= box.y1 && position.y <= box.y2
    );
  });
  return candidates[0]?.id?.() || "";
}

function cancelDraftRelation() {
  if (!cy) {
    activeDraftRelation = null;
    return;
  }
  const instance = cy;
  instance.batch(() => {
    instance.$id(DRAFT_EDGE_ID).remove();
    instance.$id(DRAFT_TARGET_NODE_ID).remove();
  });
  activeDraftRelation = null;
}

function renderGraph() {
  if (!cy) return;
  const instance = cy;
  const graph = topology.value;
  const elements = [...graph.nodes.map(toCyNode), ...graph.edges.map(toCyEdge)];

  instance.batch(() => {
    instance.elements().remove();
    instance.add(elements);
  });

  for (const id of cardSvgCache.keys()) {
    if (!topology.value.byId.has(id)) cardSvgCache.delete(id);
  }
  runStructuredLayout({ animate: false });
}

function refreshGraphTheme() {
  if (!cy) return;
  const instance = cy;
  colors = readGraphColors();
  cardSvgCache.clear();
  instance.batch(() => {
    instance.style(graphStyles());
    instance.nodes()
      .not(".relationship-draft-target")
      .forEach((node) => {
        node.data("cardSvg", nodeCardSvgCached(node.id(), node.data() as TopologyNode));
      });
  });
}

function scheduleRenderGraph() {
  if (renderFrame || !cy) return;
  renderFrame = window.requestAnimationFrame(() => {
    renderFrame = 0;
    disableRelationDrawMode();
    renderGraph();
  });
}

function refreshGraph() {
  return props.reload();
}

const cardSvgCache = new Map<string, { fingerprint: string; uri: string }>();
let colors: GraphColors = readGraphColors();

function nodeCardSvgCached(id: string, properties: TopologyNode) {
  const fingerprint = JSON.stringify([
    properties.title,
    properties.subtitle,
    properties.badge,
    properties.kind,
    properties.category,
    properties.protocol,
  ]);
  const cached = cardSvgCache.get(id);
  if (cached?.fingerprint === fingerprint) return cached.uri;
  const uri = nodeCardSvg(properties);
  cardSvgCache.set(id, { fingerprint, uri });
  return uri;
}

function toCyNode(node: TopologyNode): cytoscape.ElementDefinition {
  return {
    group: "nodes",
    data: {
      ...node,
      cardSvg: nodeCardSvgCached(node.id, node),
    },
  };
}

function toCyEdge(edge: TopologyEdge): cytoscape.ElementDefinition {
  return {
    group: "edges",
    data: {
      id: edge.id,
      source: edge.sourceNodeId,
      target: edge.targetNodeId,
      label: edge.label,
    },
  };
}

// Cytoscape 无法解析部分主题中的 color-mix 和 OKLCH。每次换色只采样一次，
// 透明背景色先与卡片底色合成，SVG 与图形引擎共用同一组 sRGB 颜色。
function readGraphColors(): GraphColors {
  const style = getComputedStyle(document.documentElement);
  const tokens = [
    "bg-primary",
    "bg-secondary",
    "border-light",
    "text-primary",
    "text-secondary",
    "accent",
    "accent-light",
    "info",
    "info-bg",
    "success",
    "success-bg",
  ];
  const canvas = document.createElement("canvas");
  canvas.width = tokens.length;
  canvas.height = 1;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D context unavailable");
  ctx.fillStyle = style.getPropertyValue("--bg-secondary").trim();
  ctx.fillRect(0, 0, tokens.length, 1);
  tokens.forEach((token, i) => {
    ctx.fillStyle = style.getPropertyValue(`--${token}`).trim();
    ctx.fillRect(i, 0, 1, 1);
  });
  const pixels = ctx.getImageData(0, 0, tokens.length, 1).data;
  const colorAt = (i: number) =>
    `rgb(${pixels[i * 4]},${pixels[i * 4 + 1]},${pixels[i * 4 + 2]})`;
  return {
    bgPrimary: colorAt(0),
    bgSecondary: colorAt(1),
    borderLight: colorAt(2),
    textPrimary: colorAt(3),
    textSecondary: colorAt(4),
    accent: colorAt(5),
    accentLight: colorAt(6),
    info: colorAt(7),
    infoBg: colorAt(8),
    success: colorAt(9),
    successBg: colorAt(10),
    fontFamily: style.getPropertyValue("--font-sans").trim() || "sans-serif",
  };
}

function nodeCardSvg(properties: TopologyNode) {
  const palette = nodePalette(properties);
  const title = truncateText(properties.title || "-", 23);
  const subtitle = truncateText(nodeSubtitleText(properties), 34);
  const badge = truncateText(nodeBadgeText(properties), 12);
  const iconBox = properties.category === "credential" ? 32 : 38;
  const iconSize = properties.category === "credential" ? 15 : 18;
  const iconX = 16;
  const iconY = (NODE_SIZE.height - iconBox) / 2;
  const textX = iconX + iconBox + 12;
  const icon = nodeIconSvg(
    properties,
    palette.iconText,
    iconX + (iconBox - iconSize) / 2,
    iconY + (iconBox - iconSize) / 2,
    iconSize,
  );
  const hasBadge = Boolean(badge);
  const badgeWidth = hasBadge ? Math.max(42, estimateSvgTextWidth(badge, 10) + 16) : 0;
  const subtitleMaxWidth = NODE_SIZE.width - textX - (hasBadge ? badgeWidth + 28 : 16);
  const subtitleWidth = Math.min(estimateSvgTextWidth(subtitle, 11), subtitleMaxWidth);
  const badgeMarkup = hasBadge
    ? `<rect x="${NODE_SIZE.width - badgeWidth - 16}" y="47" width="${badgeWidth}" height="18" rx="4" fill="${palette.iconBg}"/>
  <text x="${NODE_SIZE.width - badgeWidth / 2 - 16}" y="60" fill="${palette.iconText}" text-anchor="middle" font-family="${escapeXml(colors.fontFamily)}" font-size="10" font-weight="700">${escapeXml(badge)}</text>`
    : "";
  const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="${NODE_SIZE.width}" height="${NODE_SIZE.height}" viewBox="0 0 ${NODE_SIZE.width} ${NODE_SIZE.height}">
  <rect x="0.75" y="0.75" width="${NODE_SIZE.width - 1.5}" height="${NODE_SIZE.height - 1.5}" rx="8" fill="${palette.card}" stroke="${palette.border}" stroke-width="1.5"/>
  <rect x="${iconX}" y="${iconY}" width="${iconBox}" height="${iconBox}" rx="8" fill="${palette.iconBg}"/>
  ${icon}
  <text x="${textX}" y="35" fill="${palette.title}" font-family="${escapeXml(colors.fontFamily)}" font-size="13" font-weight="600">${escapeXml(title)}</text>
  <text x="${textX}" y="58" fill="${palette.subtle}" font-family="${escapeXml(colors.fontFamily)}" font-size="11" font-weight="500" textLength="${subtitleWidth}" lengthAdjust="spacingAndGlyphs">${escapeXml(subtitle)}</text>
  ${badgeMarkup}
</svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function nodePalette({ kind, protocol }: { kind?: string; protocol?: string }) {
  const base = {
    card: colors.bgSecondary,
    border: colors.borderLight,
    title: colors.textPrimary,
    subtle: colors.textSecondary,
  };
  if (kind === "password-credential" || isSerialProtocol(protocol)) {
    return { ...base, iconText: colors.success, iconBg: colors.successBg };
  }
  const dark = resolvedTheme.value === "dark";
  if (isTelnetProtocol(protocol)) {
    return dark
      ? { ...base, iconText: "#eda97c", iconBg: "#402a1f" }
      : { ...base, iconText: "#c67447", iconBg: "#ffeadc" };
  }
  if (isRdpProtocol(protocol)) {
    return dark
      ? { ...base, iconText: "#5dbee9", iconBg: "#123240" }
      : { ...base, iconText: "#007bb4", iconBg: "#caeeff" };
  }
  if (isVncProtocol(protocol)) {
    return dark
      ? { ...base, iconText: "#bd9ff2", iconBg: "#31293f" }
      : { ...base, iconText: "#8557c8", iconBg: "#ece2ff" };
  }
  return { ...base, iconText: colors.accent, iconBg: colors.accentLight };
}

function nodeIconSvg(
  properties: TopologyNode,
  color: string,
  x: number,
  y: number,
  size: number,
) {
  if (properties.category === "credential") {
    if (properties.kind === "password-credential") {
      return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`;
    }
    return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m21 2-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.78 7.78 5.5 5.5 0 0 1 7.78-7.78Zm0 0L15.5 7.5m0 0 3 3L22 7l-3-3m-3.5 3.5L19 4"/></svg>`;
  }
  if (isSerialProtocol(properties.protocol)) {
    return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 19a1 1 0 0 1-1-1v-2a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2a1 1 0 0 1-1 1z"/><path d="M17 21v-2"/><path d="M19 14V6.5a1 1 0 0 0-7 0v11a1 1 0 0 1-7 0V10"/><path d="M21 21v-2"/><path d="M3 5V3"/><path d="M4 10a2 2 0 0 1-2-2V6a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2a2 2 0 0 1-2 2z"/><path d="M7 5V3"/></svg>`;
  }
  if (isTelnetProtocol(properties.protocol)) {
    return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21.54 15H17a2 2 0 0 0-2 2v4.54"/><path d="M7 3.34V5a3 3 0 0 0 3 3a2 2 0 0 1 2 2c0 1.1.9 2 2 2a2 2 0 0 0 2-2c0-1.1.9-2 2-2h3.17"/><path d="M11 21.95V18a2 2 0 0 0-2-2a2 2 0 0 1-2-2v-1a2 2 0 0 0-2-2H2.05"/><circle cx="12" cy="12" r="10"/></svg>`;
  }
  if (isVncProtocol(properties.protocol)) {
    return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>`;
  }
  if (isRdpProtocol(properties.protocol)) {
    return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M10 4v4"/><path d="M2 8h20"/><path d="M6 4v4"/></svg>`;
  }
  return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="8" x="2" y="2" rx="2" ry="2"/><rect width="20" height="8" x="2" y="14" rx="2" ry="2"/><line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/></svg>`;
}

function nodeBadgeText(properties: TopologyNode) {
  if (properties.category === "credential") return properties.badge || "";
  return "";
}

function nodeSubtitleText(properties: TopologyNode) {
  if (properties.category === "credential") return properties.subtitle || "";
  const protocol = properties.badge ? `${properties.badge} ` : "";
  return `${protocol}${properties.subtitle || ""}`;
}

function truncateText(value: string, maxLength: number) {
  const text = String(value || "");
  return text.length > maxLength ? `${sliceGraphemePrefix(text, maxLength - 1)}…` : text;
}

function estimateSvgTextWidth(value: string, fontSize: number) {
  return Array.from(String(value || "")).reduce((width, char) => {
    if (/[\u1100-\u11ff\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/u.test(char)) {
      return width + fontSize;
    }
    return width + fontSize * 0.58;
  }, 0);
}

const XML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

function escapeXml(value: string) {
  return String(value).replace(/[&<>"']/g, (char) => XML_ESCAPES[char]);
}

function buildCredentialTopology(): CredentialTopology {
  const byId = new Map<string, TopologyNode>();
  const edges: TopologyEdge[] = [];
  const usedCredentialIds = new Set<string>();
  function addNode(properties: TopologyNode) {
    if (!byId.has(properties.id)) byId.set(properties.id, properties);
  }

  for (const connection of props.connections) {
    addNode({
      id: connectionNodeId(connection.id),
      kind: "connection",
      category: "resource",
      entityId: connection.id,
      title: connection.name || "",
      subtitle: connectionEndpointLabel(connection),
      badge: (connection.protocol || "ssh").toUpperCase(),
      protocol: connection.protocol || "ssh",
    });
    if (connection.savedCredentialId) {
      usedCredentialIds.add(connection.savedCredentialId);
      edges.push({
        id: credentialEdgeId(connection.id, connection.savedCredentialId),
        sourceNodeId: connectionNodeId(connection.id),
        targetNodeId: credentialNodeId(connection.savedCredentialId),
        label: t("relationshipGraph.edges.usesCredential"),
      });
    }
  }

  for (const credential of props.credentials) {
    addNode({
      id: credentialNodeId(credential.id),
      kind: credential.credType === "key" ? "key-credential" : "password-credential",
      category: "credential",
      entityId: credential.id,
      title: credential.name || "",
      subtitle: t(`credentials.credTypes.${credential.credType}`),
      badge: usedCredentialIds.has(credential.id)
        ? t("relationshipGraph.badges.used")
        : t("relationshipGraph.badges.unused"),
    });
  }

  const seen = new Set();
  const validEdges = edges.filter((edge) => {
    if (!byId.has(edge.targetNodeId) || seen.has(edge.id)) return false;
    seen.add(edge.id);
    return true;
  });
  return { byId, nodes: [...byId.values()], edges: validEdges };
}

function requestCreateRelation(edge: {
  sourceNodeId: string;
  targetNodeId: string;
  persisted?: boolean;
}) {
  const relation = inferRelation(edge, "create");
  if (!relation) {
    showToast({ type: "error", title: t("relationshipGraph.toast.invalidRelation") });
    return;
  }
  // 仅弹确认框，图数据未变，不触发重建
  pendingRelation.value = relation;
}

function requestRemoveRelation(edge: {
  sourceNodeId: string;
  targetNodeId: string;
  persisted?: boolean;
}) {
  const relation = inferRelation(edge, "remove");
  if (!relation || !relation.persisted) return;
  pendingRelation.value = relation;
}

function requestRemoveSelectedRelations(relations: RelationChange[] = selectedRemovableRelations()) {
  if (!relations.length) return;
  pendingRelation.value = {
    action: "bulk-remove",
    persisted: true,
    relations,
  };
}

function requestDeleteCredentialNode(
  data?: { category?: string; entityId?: string; title?: string } | null,
) {
  if (data?.category !== "credential" || !data.entityId) return;
  emit("request-delete", {
    id: data.entityId,
    name: data.title || data.entityId,
  });
}

function requestDeleteSelectedCredentialNodes(
  credentialsToDelete: cytoscape.NodeCollection | null = selectedCredentialNodes(),
) {
  if (!credentialsToDelete) return;
  const normalized: PendingBulkDeleteCredential[] = [];
  credentialsToDelete.forEach((node) => {
    const data = node.data() as TopologyNode;
    if (data?.category === "credential" && data.entityId) {
      normalized.push({
        id: data.entityId,
        name: data.title || data.entityId,
        usages: props.getUsages(data.entityId),
      });
    }
  });
  if (!normalized.length) return;
  cancelExitTeardown();
  pendingBulkCredentialDelete.value = {
    credentials: normalized,
    usageCount: normalized.reduce((count, credential) => count + credential.usages.length, 0),
  };
  bulkCredentialDeleteOpen.value = true;
}

function buildNodeMenuItems(node: cytoscape.NodeSingular) {
  const data = node.data();
  const items = [
    contextMenuItem("relationship-edit", t("relationshipGraph.menu.edit"), "edit", true, () =>
      openEditorForNode(data),
    ),
    contextMenuItem(
      "relationship-focus-related",
      t("relationshipGraph.menu.focusRelated"),
      "search",
      true,
      () => focusRelated(node.id()),
    ),
    contextMenuItem(
      "relationship-quick-add",
      t("relationshipGraph.menu.quickAddRelation"),
      "redo",
      canStartRelationFromNode(data),
      () => startRelationFromNode(node.id()),
    ),
  ];
  if (data.category === "credential") {
    items.push(
      contextMenuItem(
        "relationship-delete-credential",
        t("relationshipGraph.menu.deleteCredential"),
        "delete",
        true,
        () => requestDeleteCredentialNode(data),
        { tone: "danger" },
      ),
    );
  }
  return items;
}

function canStartRelationFromNode(
  nodeData?: { category?: string; entityId?: string } | null,
) {
  const category = nodeData?.category;
  return (
    category === "credential" ||
    (category === "resource" && isCredentialConnectionId(nodeData?.entityId))
  );
}

function startRelationFromNode(nodeId: string) {
  const node = cy?.$id(nodeId);
  if (!node?.length) return;
  setRelationDrawMode(true);
  node.select();
  showToast({
    type: "success",
    title: t("relationshipGraph.menu.quickAddRelation"),
    message: t("relationshipGraph.toast.openRelationEditor"),
  });
}

function toggleRelationDrawMode() {
  setRelationDrawMode(!relationDrawMode.value);
}

function disableRelationDrawMode() {
  setRelationDrawMode(false);
}

function setRelationDrawMode(enabled: boolean) {
  relationDrawMode.value = enabled;
  cy?.autoungrabify(enabled);
  if (!enabled) cancelDraftRelation();
}

function buildEdgeMenuItems(edge: cytoscape.EdgeSingular) {
  const removable = Boolean(inferRelation(toTopologyEdgeFromCy(edge), "remove")?.persisted);
  return [
    contextMenuItem(
      "relationship-remove-relation",
      t("relationshipGraph.menu.removeRelation"),
      "delete",
      removable,
      () => requestRemoveRelation(toTopologyEdgeFromCy(edge)),
      { tone: "danger" },
    ),
  ];
}

function buildSelectionMenuItems() {
  const selection = selectedElements();
  if (!selection?.length) return [];
  const selectedCredentials = selectedCredentialNodes();
  const selectedCredentialCount = selectedCredentials?.length ?? 0;
  const removableRelations = selectedRemovableRelations();
  return [
    contextMenuItem(
      "relationship-selected-remove-relations",
      t("relationshipGraph.menu.removeSelectedRelations", {
        count: removableRelations.length,
      }),
      "delete",
      removableRelations.length > 0,
      () => requestRemoveSelectedRelations(removableRelations),
      { tone: "danger" },
    ),
    contextMenuItem(
      "relationship-selected-delete-credentials",
      t("relationshipGraph.menu.deleteSelectedCredentials", {
        count: selectedCredentialCount,
      }),
      "delete",
      selectedCredentialCount > 0,
      () => requestDeleteSelectedCredentialNodes(selectedCredentials),
      { tone: "danger" },
    ),
    { type: "separator" },
    contextMenuItem(
      "relationship-clear-selection",
      t("relationshipGraph.menu.clearSelection"),
      "clear",
      true,
      () => cy?.elements().unselect(),
    ),
  ];
}

function buildGraphMenuItems() {
  return [
    contextMenuItem(
      "relationship-refresh",
      t("relationshipGraph.menu.refresh"),
      "refresh",
      true,
      refreshGraph,
    ),
  ];
}

async function provideContextMenu(event: MouseEvent) {
  if (!cy) return;
  if (isEditableContextTarget(event.target)) return;
  const target = event.target as HTMLElement | null;
  if (!target?.closest?.(".relationship-canvas")) return;
  const element = elementAtPoint(event);
  const hasSelection = (selectedElements()?.length ?? 0) > 1;
  const items =
    hasSelection && (!element || element.selected?.())
      ? buildSelectionMenuItems()
      : element?.isNode?.()
        ? buildNodeMenuItems(element)
        : element?.isEdge?.()
          ? buildEdgeMenuItems(element)
          : buildGraphMenuItems();
  await openContextMenu(event, {
    suppressDefaultEditItems: true,
    items,
  });
}

function elementAtPoint(
  nativeEvent: MouseEvent,
): cytoscape.NodeSingular | cytoscape.EdgeSingular | null {
  const rect = graphEl.value?.getBoundingClientRect();
  if (!rect || !cy) return null;
  const point = {
    x: nativeEvent.clientX - rect.left,
    y: nativeEvent.clientY - rect.top,
  };
  const hit = (element: cytoscape.NodeSingular | cytoscape.EdgeSingular) => {
    const box = element.renderedBoundingBox({ includeLabels: true, includeOverlays: false });
    return point.x >= box.x1 && point.x <= box.x2 && point.y >= box.y1 && point.y <= box.y2;
  };
  return cy.nodes().filter(hit)[0] || cy.edges().filter(hit)[0] || null;
}

function selectedElements() {
  if (!cy) return null;
  return cy.elements(":selected").not(".relationship-draft-target, .relationship-draft-edge");
}

function selectedCredentialNodes(): cytoscape.NodeCollection | null {
  const selection = selectedElements();
  if (!selection) return null;
  return selection
    .filter("node")
    .filter((node) => node.data("category") === "credential" && node.data("entityId")) as cytoscape.NodeCollection;
}

function selectedRemovableRelations(): RelationChange[] {
  const selected = selectedElements();
  if (!cy || !selected) return [];
  const selectedNodeIds = new Set(selected.filter("node").map((node) => node.id()));
  const selectedEdgeIds = new Set(selected.filter("edge").map((edge) => edge.id()));
  const seen = new Set<string>();
  const relations: RelationChange[] = [];
  cy.edges().forEach((edge) => {
    if (edge.hasClass("relationship-draft-edge")) return;
    if (seen.has(edge.id())) return;
    const edgeSelected = selectedEdgeIds.has(edge.id());
    const endpointsSelected =
      selectedNodeIds.has(edge.source().id()) && selectedNodeIds.has(edge.target().id());
    if (!edgeSelected && !endpointsSelected) return;
    const relation = inferRelation(toTopologyEdgeFromCy(edge), "remove");
    if (!relation?.persisted) return;
    seen.add(edge.id());
    relations.push(relation);
  });
  return relations;
}

function toTopologyEdgeFromCy(edge: cytoscape.EdgeSingular) {
  return { sourceNodeId: edge.source().id(), targetNodeId: edge.target().id(), persisted: true };
}

function inferRelation(
  edge: { sourceNodeId: string; targetNodeId: string; persisted?: boolean },
  action: "create" | "remove",
): RelationChange | null {
  let source = topology.value.byId.get(edge.sourceNodeId);
  let target = topology.value.byId.get(edge.targetNodeId);
  const persisted = Boolean(edge.persisted);
  if (!source || !target) return null;

  if (source.category === "credential" && target.category === "resource") {
    [source, target] = [target, source];
  }
  if (
    source.category === "resource" &&
    target.category === "credential" &&
    isCredentialConnectionId(source.entityId) &&
    target.entityId
  ) {
    return {
      action,
      persisted,
      connectionId: source.entityId,
      credentialId: target.entityId,
      sourceName: source.title,
      targetName: target.title,
    };
  }
  return null;
}

async function confirmRelationChange() {
  const relation = pendingRelation.value;
  if (!relation || relationBusy.value) return;
  relationBusy.value = true;
  try {
    if (relation.action === "bulk-remove") {
      for (const item of relation.relations) {
        await clearConnectionSavedCredential(item.connectionId);
      }
    } else if (relation.action === "create") {
      await setConnectionSavedCredential(relation.connectionId, relation.credentialId);
    } else if (relation.action === "remove") {
      await clearConnectionSavedCredential(relation.connectionId);
    }
    pendingRelation.value = null;
    await refreshGraph();
    showToast({ type: "success", title: t("relationshipGraph.toast.relationUpdated") });
  } catch (error) {
    logger.error("graph.relation.update.failed", error);
    showToast({
      type: "error",
      title: t("relationshipGraph.toast.relationUpdateFailed"),
      message: String(error),
    });
    await refreshGraph();
  } finally {
    relationBusy.value = false;
  }
}

function cancelRelationChange() {
  if (relationBusy.value) return;
  pendingRelation.value = null;
}

async function confirmBulkCredentialDelete() {
  const pending = pendingBulkCredentialDelete.value;
  if (!pending || bulkDeleteBusy.value) return;
  bulkDeleteBusy.value = true;
  try {
    for (const credential of pending.credentials) {
      if (credential.usages.length) {
        await clearCredentialReferences(credential.id);
      }
      await deleteCredential(credential.id);
    }
    bulkCredentialDeleteOpen.value = false;
    // 退出动画期间保留 pending 数据，slot 里的删除列表不会先于弹壳消失
    scheduleExitTeardown(() => {
      pendingBulkCredentialDelete.value = null;
    });
    await refreshGraph();
    showToast({ type: "success", title: t("notifications.credentialDeleted") });
  } catch (error) {
    logger.error("graph.credentials.delete.failed", error);
    showToast({
      type: "error",
      title: t("notifications.credentialDeleteFailed"),
      message: String(error),
    });
    await refreshGraph();
  } finally {
    bulkDeleteBusy.value = false;
  }
}

function cancelBulkCredentialDelete() {
  if (bulkDeleteBusy.value) return;
  bulkCredentialDeleteOpen.value = false;
  pendingBulkCredentialDelete.value = null;
}

function connectionNodeId(id: string) {
  return `connection-${id}`;
}

function credentialNodeId(id: string) {
  return `credential-${id}`;
}

function credentialEdgeId(connectionId: string, credentialId: string) {
  return `credential-edge-${connectionId}-${credentialId}`;
}

function isCredentialConnectionId(connectionId?: string) {
  if (!connectionId) return false;
  return topology.value.byId.has(connectionNodeId(connectionId));
}

function zoomGraph(zoomIn: boolean) {
  if (!cy || !graphEl.value) return;
  const renderedPosition = {
    x: graphEl.value.clientWidth / 2,
    y: graphEl.value.clientHeight / 2,
  };
  cy.zoom({
    level: cy.zoom() * (zoomIn ? 1.18 : 0.84),
    renderedPosition,
  });
}

function runStructuredLayout({ animate = motionEnabled() }: { animate?: boolean } = {}) {
  window.clearTimeout(layoutFitTimer);
  if (!cy || !topology.value.nodes.length) return;
  const instance = cy;
  const graph = topology.value;
  instance.stop(true);
  instance.nodes().stop(true);
  const positions = structuredPositions(graph);
  const elements = layoutElements();
  instance.batch(() => {
    for (const [id, position] of positions) {
      const node = instance.$id(id);
      if (animate) {
        node.animate({ position }, { duration: 180, easing: "ease-out" });
      } else {
        node.position(position);
      }
    }
  });
  if (!elements || !elements.length) return;
  if (!animate) {
    cy.fit(elements, 88);
    return;
  }
  layoutFitTimer = window.setTimeout(() => {
    if (cy) fitGraph(elements, 88);
  }, 190);
}

function fitGraph(elements: cytoscape.CollectionArgument, padding: number) {
  if (!cy) return;
  if (motionEnabled()) cy.animate({ fit: { eles: elements, padding } }, { duration: 140 });
  else cy.fit(elements, padding);
}

function structuredPositions(graph: CredentialTopology) {
  const lanes: TopologyLane[] = [
    { x: -260, nodes: [] },
    { x: 300, nodes: [] },
  ];
  for (const node of graph.nodes) {
    lanes[node.category === "credential" ? 1 : 0].nodes.push(node);
  }
  orderStructuredLanes(lanes, graph.edges);
  const positions = new Map();
  for (const lane of lanes) {
    const laneNodes = lane.nodes;
    const gap = NODE_SIZE.height + 56;
    const startY = -((laneNodes.length - 1) * gap) / 2;
    laneNodes.forEach((node, index) => {
      positions.set(node.id, { x: lane.x, y: startY + index * gap });
    });
  }
  return positions;
}

function orderStructuredLanes(lanes: TopologyLane[], edges: TopologyEdge[]) {
  const [primaryLane, secondaryLane] = lanes;
  primaryLane.nodes.sort(compareNodeTitles);
  const primaryOrder = new Map(primaryLane.nodes.map((node, index) => [node.id, index]));
  const relatedScores = relatedOrderScores(edges, primaryOrder);
  secondaryLane.nodes.sort((left, right) => {
    const leftScore = relatedScores.get(left.id) ?? Number.MAX_SAFE_INTEGER;
    const rightScore = relatedScores.get(right.id) ?? Number.MAX_SAFE_INTEGER;
    if (leftScore !== rightScore) return leftScore - rightScore;
    return compareNodeTitles(left, right);
  });
}

function relatedOrderScores(edges: TopologyEdge[], orderMap: Map<string, number>) {
  const totals = new Map<string, { sum: number; count: number }>();
  for (const edge of edges) {
    const sourceScore = orderMap.get(edge.sourceNodeId);
    const targetScore = orderMap.get(edge.targetNodeId);
    if (sourceScore !== undefined && targetScore === undefined) {
      addRelatedScore(totals, edge.targetNodeId, sourceScore);
    } else if (targetScore !== undefined && sourceScore === undefined) {
      addRelatedScore(totals, edge.sourceNodeId, targetScore);
    }
  }
  return new Map([...totals].map(([nodeId, total]) => [nodeId, total.sum / total.count]));
}

function addRelatedScore(
  totals: Map<string, { sum: number; count: number }>,
  nodeId: string,
  score: number,
) {
  const total = totals.get(nodeId) || { sum: 0, count: 0 };
  total.sum += score;
  total.count += 1;
  totals.set(nodeId, total);
}

function compareNodeTitles(left: TopologyNode, right: TopologyNode) {
  return String(left.title || "").localeCompare(String(right.title || ""));
}

function layoutElements() {
  return cy?.elements().not(".relationship-draft-target, .relationship-draft-edge") ?? null;
}

function focusRelated(nodeId: string) {
  if (!cy) return;
  const node = cy.$id(nodeId);
  if (!node.length) return;
  const neighborhood = node.closedNeighborhood();
  cy.elements().unselect();
  neighborhood.select();
  window.clearTimeout(layoutFitTimer);
  cy.stop(true);
  fitGraph(neighborhood, 72);
}

function openEditorForNode(properties: Partial<TopologyNode> = {}) {
  if (!properties.entityId) return;
  router.push({
    name: properties.category === "credential" ? "keys" : "sessions",
    query: { edit: properties.entityId },
  });
}

function openNodeTarget(properties: Partial<TopologyNode> = {}) {
  if (!properties.entityId) return;
  if (properties.category === "credential") {
    openEditorForNode(properties);
    return;
  }
  if (properties.category === "resource" && workspace.connectTo(properties.entityId)) {
    router.push({ name: "workspace" });
  }
}

watch(topology, scheduleRenderGraph, { flush: "post" });
watch([resolvedTheme, activeUiTheme], refreshGraphTheme, { flush: "post" });
</script>

<template>
  <div
    class="relationship-root"
    @contextmenu="provideContextMenu"
  >
    <div
      v-if="loadError"
      class="relationship-error"
    >
      {{ loadError }}
    </div>

    <div class="relationship-surface">
      <div class="relationship-graph-tools">
        <AppTooltip
          :content="t('relationshipGraph.actions.zoomOut')"
          side="bottom"
        >
          <button
            type="button"
            class="relationship-tool-button"
            :aria-label="t('relationshipGraph.actions.zoomOut')"
            @click="zoomGraph(false)"
          >
            <Minus
              :size="14"
              stroke-width="1.8"
            />
          </button>
        </AppTooltip>
        <AppTooltip
          :content="t('relationshipGraph.actions.zoomIn')"
          side="bottom"
        >
          <button
            type="button"
            class="relationship-tool-button"
            :aria-label="t('relationshipGraph.actions.zoomIn')"
            @click="zoomGraph(true)"
          >
            <Plus
              :size="14"
              stroke-width="1.8"
            />
          </button>
        </AppTooltip>
        <AppTooltip
          :content="t('relationshipGraph.actions.refreshAndReset')"
          side="bottom"
        >
          <button
            type="button"
            class="relationship-tool-button"
            :aria-label="t('relationshipGraph.actions.refreshAndReset')"
            :disabled="loading"
            @click="refreshGraph"
          >
            <RefreshCw
              :size="14"
              stroke-width="1.8"
            />
          </button>
        </AppTooltip>
        <AppTooltip
          :content="t('relationshipGraph.actions.relationMode')"
          side="bottom"
        >
          <button
            type="button"
            class="relationship-tool-button"
            :class="{ 'is-active': relationDrawMode }"
            :aria-label="t('relationshipGraph.actions.relationMode')"
            @click="toggleRelationDrawMode"
          >
            <Link2
              :size="14"
              stroke-width="1.8"
            />
          </button>
        </AppTooltip>
        <AppTooltip
          :content="t('relationshipGraph.actions.stabilize')"
          side="bottom"
        >
          <button
            type="button"
            class="relationship-tool-button"
            :aria-label="t('relationshipGraph.actions.stabilize')"
            @click="runStructuredLayout()"
          >
            <SlidersHorizontal
              :size="14"
              stroke-width="1.8"
            />
          </button>
        </AppTooltip>
      </div>

      <div class="relationship-canvas-shell">
        <div
          ref="graphEl"
          class="relationship-canvas"
        />
      </div>

      <div
        v-if="!loading && !loadError && !topology.nodes.length"
        class="relationship-empty"
      >
        <GitBranch
          :size="34"
          stroke-width="1.3"
        />
        <span>{{ t("relationshipGraph.empty") }}</span>
      </div>
    </div>

    <ConfirmDialog
      :open="Boolean(pendingRelation)"
      :tone="pendingConfirmTone"
      :loading="relationBusy"
      :title="t('relationshipGraph.confirm.title')"
      :description="pendingConfirmText"
      :confirm-text="t('relationshipGraph.confirm.confirm')"
      :confirm-icon="pendingConfirmIcon"
      @update:open="
        (value) => {
          if (!value) cancelRelationChange();
        }
      "
      @confirm="confirmRelationChange"
    />

    <ConfirmDialog
      :open="bulkCredentialDeleteOpen"
      tone="danger"
      :loading="bulkDeleteBusy"
      :title="t('relationshipGraph.confirm.credentialDelete.bulkTitle')"
      :description="pendingBulkCredentialDeleteDescription"
      :confirm-text="t('relationshipGraph.confirm.credentialDelete.confirm')"
      :confirm-icon="Trash2"
      @update:open="
        (value) => {
          if (!value) cancelBulkCredentialDelete();
        }
      "
      @confirm="confirmBulkCredentialDelete"
    >
      <div
        v-if="pendingBulkCredentialDelete?.credentials?.length"
        class="relationship-delete-usage-list"
      >
        <span
          v-for="credential in pendingBulkCredentialDelete.credentials"
          :key="credential.id"
          class="relationship-delete-usage-item"
        >
          <AppTooltip
            overflow-only
            :content="credential.name"
            side="top"
          >
            <span class="relationship-delete-usage-name">{{ credential.name }}</span>
          </AppTooltip>
          <span
            v-if="credential.usages.length"
            class="relationship-delete-usage-relation"
          >
            {{ credential.usages.length }}
          </span>
        </span>
      </div>
    </ConfirmDialog>
  </div>
</template>
