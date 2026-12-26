import type { GraphData, InfoNode } from "../../data/graph.ts";
import type { GalaxyCamera } from "../../components/galaxy-view";
import { type SkySelection } from "./lights.ts";
import { type Mode } from "./flight";
interface Callbacks {
    select: (id: string | null) => void;
    preview: (node: InfoNode | null) => void;
    group: (id: string) => void;
    mode: (mode: Mode) => void;
    lock: (on: boolean) => void;
    hint: (message: string) => void;
}
export declare function createGalaxy(canvas: HTMLCanvasElement, context: WebGL2RenderingContext, overlay: HTMLDivElement, speed: HTMLSpanElement, callbacks: Callbacks): {
    update: (next: GraphData, state: SkySelection) => void;
    cameraView(): GalaxyCamera;
    restoreView(view: GalaxyCamera): void;
    focus: (id: string) => void;
    hover: (id: string | null) => void;
    reset: () => void;
    stop: () => void;
    pilot: () => void;
    tour: () => void;
    togglePause(): void;
    next(): void;
    destroy(): void;
};
export {};
