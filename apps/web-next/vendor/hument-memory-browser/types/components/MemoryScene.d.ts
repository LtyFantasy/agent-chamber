import { type ReactNode } from "react";
import { type SearchReader } from "@/hument/use-workbench-search";
import { graphIndex } from "@/data/graph";
import { type GraphState } from "@/hument/use-browser";
import type { WorkbenchTarget } from "@/hument/api";
import type { MemorySceneReaders } from "@/memory-browser-data";
import { type ThemePalette } from "@/lib/themes";
type Props = {
    threeD: boolean;
    setThreeD: (on: boolean) => void;
    graph: GraphState;
    readers: MemorySceneReaders | null;
    revision?: number;
    palette?: ThemePalette | undefined;
    standalone?: SearchReader & {
        spaceBar: (action?: ReactNode) => ReactNode;
        activity: (nodes: ReturnType<typeof graphIndex>["nodeById"], onMemory: (id: string) => void, onClose: () => void) => ReactNode;
        target: WorkbenchTarget | null;
        context: string;
        projectName: string | undefined;
        error: string;
        booting: boolean;
    };
};
export declare function MemoryScene({ graph, readers, revision, palette, standalone, threeD, setThreeD, }: Props): import("react/jsx-runtime").JSX.Element;
export {};
