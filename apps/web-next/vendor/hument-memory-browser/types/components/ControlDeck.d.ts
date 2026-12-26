import type { RefObject } from "react";
import { type Settings } from "@/lib/settings";
import { type Theme } from "@/lib/themes";
interface Props {
    id: string;
    panelRef: RefObject<HTMLDivElement | null>;
    settings: Settings;
    set: (patch: Partial<Settings>) => void;
    theme: Theme;
    onReset: () => void;
    onRandomize: () => void;
    onExport: (kind: "png" | "svg" | "json") => void;
}
export declare function ControlDeck({ id, panelRef, settings, set, theme, onReset, onRandomize, onExport, }: Props): import("react/jsx-runtime").JSX.Element;
export {};
