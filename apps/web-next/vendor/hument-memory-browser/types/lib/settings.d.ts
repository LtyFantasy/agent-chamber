export type Quality = "eco" | "std" | "ultra";
export interface Settings {
    flow: number;
    density: number;
    bloom: number;
    breath: number;
    turbulence: number;
    linkGlow: number;
    nodeScale: number;
    parallax: number;
    rotation: number;
    dust: number;
    labels: boolean;
    grid: boolean;
    rings: boolean;
    scanlines: boolean;
    autopilot: boolean;
    quality: Quality;
    theme: string;
}
export declare const DEFAULTS: Settings;
export interface SliderSpec {
    key: keyof Settings;
    label: string;
    en: string;
    min: number;
    max: number;
    step: number;
    unit?: string;
    fmt?: (v: number) => string;
}
export declare const SLIDERS: SliderSpec[];
