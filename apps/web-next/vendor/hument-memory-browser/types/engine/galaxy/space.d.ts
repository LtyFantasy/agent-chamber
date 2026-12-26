import * as T from "three";
import type { Star } from "./layout.ts";
export declare function deepSpace(scene: T.Scene, renderer: T.WebGLRenderer, uniforms: Record<string, T.IUniform>): {
    setSources(stars: Star[]): void;
    draw(camera: T.PerspectiveCamera, moving: boolean): void;
    dispose(): void;
};
