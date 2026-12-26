import type { BrowserMemoryDetail, BrowserRepresentation } from "@/memory-browser-data";
export declare function MemoryReadout({ detail, body, hue, onOpenMemory, }: {
    detail: BrowserMemoryDetail;
    body: BrowserRepresentation | null;
    hue: number;
    onOpenMemory: (id: string) => void;
}): import("react/jsx-runtime").JSX.Element;
