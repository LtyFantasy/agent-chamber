import type { RefObject, ReactNode } from "react";
import type { GraphData, InfoNode } from "@/data/graph";
export type GalaxyCamera = {
    position: number[];
    orientation: number[];
};
export interface GalaxyControls {
    cameraView(): GalaxyCamera;
    restoreView(view: GalaxyCamera): void;
    reset(): void;
    dismiss(): void;
    focus(id: string): void;
    hover(id: string | null): void;
}
export interface GalaxyViewProps {
    data: GraphData;
    selected: string | null;
    group: string | null;
    hidden: ReadonlySet<string>;
    matches: InfoNode[] | null;
    controls: RefObject<GalaxyControls | null>;
    onSelect: (id: string | null) => void;
    onUnavailable: () => void;
    spaceBar: ReactNode;
    activityButton: ReactNode;
    activityOpen: boolean;
    directory: ReactNode;
    panel: ReactNode;
    project: string | undefined;
    context: string | undefined;
    query: string;
    searchRef: RefObject<HTMLInputElement | null>;
    setQuery: (text: string) => void;
    onGroup: (id: string) => void;
    onClose: () => void;
    onExit: () => void;
    onHelp: () => void;
    help: boolean;
    muted: boolean;
    onMute: () => void;
    hint: (text: string) => void;
}
