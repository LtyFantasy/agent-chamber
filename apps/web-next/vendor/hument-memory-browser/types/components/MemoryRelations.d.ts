import type { BrowserMemoryDetail, MemorySceneReaders } from "@/memory-browser-data";
import type { InfoNode } from "@/data/graph";
type Directory = BrowserMemoryDetail["sections"]["relations"];
export declare function MemoryRelations({ memoryId, first, readRelations, nodeById, onSelect, }: {
    memoryId: string;
    first: Directory;
    readRelations: MemorySceneReaders["readRelations"];
    nodeById: ReadonlyMap<string, InfoNode>;
    onSelect: (id: string) => void;
}): import("react/jsx-runtime").JSX.Element | null;
export {};
