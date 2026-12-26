import type { GraphData, InfoNode } from "@/data/graph";
import type { BrowserMemoryDetail, MemorySceneReaders } from "@/memory-browser-data";
export declare function MemoryVersions({ detail, links, nodeById, readHistory, readRepresentation, onOpenMemory, }: {
    detail: BrowserMemoryDetail;
    links: GraphData["links"];
    nodeById: ReadonlyMap<string, InfoNode>;
    readHistory: MemorySceneReaders["readHistory"];
    readRepresentation: MemorySceneReaders["readRepresentation"] | undefined;
    onOpenMemory: (id: string) => void;
}): import("react/jsx-runtime").JSX.Element;
