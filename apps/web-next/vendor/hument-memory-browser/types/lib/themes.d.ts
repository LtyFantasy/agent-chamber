import { type ClusterId } from "../data/graph.ts";
export interface Theme {
    id: string;
    name: string;
    en: string;
    void: string;
    a1: string;
    a2: string;
    a3: string;
    ink: string;
    dim: string;
    line: string;
    panel: string;
    hues: Record<ClusterId, number>;
    nebula: {
        h: number;
        s: number;
        l: number;
        a: number;
    }[];
    dust: string;
}
export type ThemePalette = Partial<Omit<Theme, "id" | "name" | "en">>;
export declare const THEMES: [Theme, ...Theme[]];
export declare const themeById: (id: string) => Theme;
export declare function resolveTheme(preset: string, palette?: ThemePalette): Theme;
export declare function colorForGroup(theme: Theme, id: string): number;
