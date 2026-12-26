import { type PerspectiveCamera } from "three";
import { type Layout, type Projection, type Star } from "./layout.ts";
import { type SkySelection } from "./lights.ts";
export declare function skyLabels(host: HTMLDivElement, layout: Layout, onGroup: (id: string) => void): {
    points: Projection[];
    update: (camera: PerspectiveCamera, w: number, h: number, state: SkySelection, hover: string | null, locked: boolean) => void;
    pick: (x: number, y: number, detail: number[]) => Star | null;
};
