import * as T from "three";
import { type Star, type Path } from "./layout.ts";
export type SkySelection = {
    selected: string | null;
    group: string | null;
    hidden: ReadonlySet<string>;
    matches: ReadonlySet<string> | null;
};
export declare function tint(star: Star): T.Color;
export declare function lights(stars: Star[], paths: Path[], uniforms: Record<string, T.IUniform>): {
    points: T.Points<T.BufferGeometry<T.NormalBufferAttributes, T.BufferGeometryEventMap>, T.ShaderMaterial, T.Object3DEventMap>;
    lines: T.Mesh<T.BufferGeometry<T.NormalBufferAttributes, T.BufferGeometryEventMap>, T.ShaderMaterial, T.Object3DEventMap>;
    highlight: (state: SkySelection, hover: string | null, detail: number[]) => void;
};
