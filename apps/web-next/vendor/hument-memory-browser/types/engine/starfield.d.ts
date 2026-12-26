import { type GraphData, type ClusterId } from "../data/graph.ts";
import type { Settings } from "@/lib/settings";
import { type Theme } from "../lib/themes.ts";
export interface EngineStats {
    fps: number;
    zoom: number;
    particles: number;
    visible: number;
    x: number;
    y: number;
}
export interface Insets {
    left: number;
    right: number;
    top: number;
    bottom: number;
}
export interface LabelBounds {
    x: number;
    y: number;
    width: number;
    height: number;
}
/** Place measured text near its star/group, preserving earlier focused labels. */
export declare function placeLabel(preferred: LabelBounds, occupied: readonly LabelBounds[], viewport: LabelBounds): LabelBounds | null;
/** Independent, evenly spread anchors: a layout region never becomes a group. */
export declare function ungroupedAnchor(index: number, count: number, rotation: number): {
    x: number;
    y: number;
};
export declare class Starfield {
    private canvas;
    private ctx;
    private w;
    private h;
    private dpr;
    private raf;
    private running;
    private last;
    private time;
    private elapsed;
    private navigationPhase;
    private readonly reducedMotion;
    private fps;
    private statAcc;
    private adaptive;
    private data;
    private nodes;
    private links;
    private navigationLinks;
    private groups;
    private byId;
    private adjacency;
    private navigationAdjacency;
    private syntheticClusters;
    private labelMeasurements;
    private ripples;
    private cam;
    private target;
    private vel;
    private insets;
    private pointer;
    private pointers;
    private down;
    private downHit;
    private dragged;
    private pinchDist;
    private hoverId;
    private selectedId;
    private selectedGroupId;
    private matchIds;
    private hidden;
    private morph;
    private seed;
    private autoT;
    private theme;
    private settings;
    private sprites;
    private particleSprite;
    private coreSprite;
    private comet;
    private cometTimer;
    private backdrop;
    private backdropCtx;
    private backdropPaintedAt;
    private neb;
    private nebCtx;
    private dustFar;
    private dustNear;
    private dustLevel;
    private sparkles;
    private particleCount;
    onHover: (id: string | null) => void;
    onSelect: (id: string | null) => void;
    onStats: ((s: EngineStats) => void) | undefined;
    constructor(canvas: HTMLCanvasElement, settings: Settings, data?: GraphData);
    private buildGraph;
    /** Deterministic force relaxation into constellation clusters. */
    private layout;
    private buildSprites;
    private buildDust;
    setData(data: GraphData): void;
    setSettings(s: Settings, theme?: Theme): void;
    setInsets(i: Insets): void;
    setMatches(ids: string[] | null): void;
    setHiddenClusters(ids: ClusterId[]): void;
    setSelected(id: string | null, ripple?: boolean): void;
    setSelectedGroup(id: ClusterId | null): void;
    focus(id: string, zoom?: number): void;
    focusPoint(x: number, y: number, zoom?: number): void;
    resetView(): void;
    /** Cinematic reveal once the boot sequence hands over. */
    reveal(): void;
    randomize(): void;
    getCamera(): {
        x: number;
        y: number;
        zoom: number;
        rot: number;
    };
    restoreView(view: ReturnType<Starfield["getCamera"]>): void;
    getBounds(): {
        minX: number;
        minY: number;
        maxX: number;
        maxY: number;
    };
    getNodesForMap(): {
        id: string;
        x: number;
        y: number;
        c: string;
        v: number;
        r: number;
    }[];
    /** World-space corners of the current viewport, for the sector map. */
    getViewQuad(): {
        x: number;
        y: number;
    }[];
    /** Highlight from the archive list, without a pointer on the canvas. */
    setHover(id: string | null): void;
    pulse(id: string): void;
    neighborsOf(id: string): string[];
    private fitZoom;
    private bind;
    destroy(): void;
    private local;
    private onDown;
    private onMove;
    private onUp;
    private onLeave;
    private onWheel;
    private onDbl;
    private zoomAt;
    private center;
    private toWorld;
    private updateHover;
    private pick;
    resize: () => void;
    start(): void;
    stop(): void;
    private frame;
    private update;
    private render;
    /** A lone traveller crossing the field every so often. */
    private drawComet;
    private drawBackdrop;
    private drawNebula;
    private drawDust;
    private drawGrid;
    private drawHulls;
    private navigationFocus;
    private navigationOpacity;
    private navigationBaseColor;
    private navigationFlow;
    private drawNavigationLinks;
    private drawLinks;
    /** Cheap screen-space rejection so zoomed-in views only draw what is visible. */
    private linkOffscreen;
    private drawRipples;
    private drawNodes;
    private clearLabelMeasurements;
    private measureLabel;
    private drawLabels;
    private drawReticles;
    private drawTooltip;
    exportPNG(): string;
    exportSVG(): string;
}
