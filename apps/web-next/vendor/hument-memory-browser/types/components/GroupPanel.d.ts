import { type Cluster, type InfoNode } from "@/data/graph";
import type { GroupDetailState } from "@/hument/use-browser";
import { type Theme } from "@/lib/themes";
export declare function GroupPanel({ group, nodeById, theme, state, onBack, onClose, onMemory, onGroup, onMore, }: {
    group: Cluster;
    nodeById: ReadonlyMap<string, InfoNode>;
    theme: Theme;
    state: GroupDetailState;
    onBack: (() => void) | undefined;
    onClose: () => void;
    onMemory: (id: string) => void;
    onGroup: (id: string) => void;
    onMore: () => void;
}): import("react/jsx-runtime").JSX.Element;
