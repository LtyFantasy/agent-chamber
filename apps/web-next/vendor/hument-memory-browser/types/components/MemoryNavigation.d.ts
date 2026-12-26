import type { InfoNavigationLink, InfoNode } from "@/data/graph";
import { type Theme } from "@/lib/themes";
import type { MemorySceneReaders } from "@/memory-browser-data";
export declare function MemoryNavigation({ node, links, nodeById, theme, readNavigation, onSelect, }: {
    node: InfoNode;
    links: readonly InfoNavigationLink[] | undefined;
    nodeById: ReadonlyMap<string, InfoNode>;
    theme: Theme;
    readNavigation: MemorySceneReaders["readNavigation"];
    onSelect: (id: string) => void;
}): import("react/jsx-runtime").JSX.Element | null;
