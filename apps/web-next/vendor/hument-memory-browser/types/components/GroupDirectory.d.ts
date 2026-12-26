import type { Cluster, ClusterId } from "@/data/graph";
import { type Theme } from "@/lib/themes";
interface Props {
    clusters: Cluster[];
    counts: Record<ClusterId, number>;
    theme: Theme;
    selectedId: ClusterId | null;
    hidden: Set<ClusterId>;
    onSelect: (id: ClusterId) => void;
    onToggle: (id: ClusterId) => void;
}
export declare function GroupDirectory({ clusters, counts, theme, selectedId, hidden, onSelect, onToggle, }: Props): import("react/jsx-runtime").JSX.Element;
export {};
