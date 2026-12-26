import type { InfoNode } from "@/data/graph";
import type { BrowserMemoryDetail } from "@/memory-browser-data";
export declare function CorrectionTimeline({ detail, paths, nodeById, onOpenMemory, }: {
    detail: BrowserMemoryDetail;
    paths: string[][];
    nodeById: ReadonlyMap<string, InfoNode>;
    onOpenMemory: (id: string) => void;
}): import("react/jsx-runtime").JSX.Element | null;
