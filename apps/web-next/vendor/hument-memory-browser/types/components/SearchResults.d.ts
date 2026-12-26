import type { InfoNode, Cluster } from "@/data/graph";
import type { WorkbenchSearch } from "@/hument/use-workbench-search";
import { type Theme } from "@/lib/themes";
export declare function Highlight({ text, match }: {
    text: string;
    match: string;
}): import("react/jsx-runtime").JSX.Element;
interface Props {
    result: WorkbenchSearch;
    list: InfoNode[];
    total: number;
    groups: Cluster[];
    context: string;
    theme: Theme;
    onSelect: (id: string) => void;
    onGroup: (id: string) => void;
    onHover: (id: string | null) => void;
}
export declare function SearchResults({ result, list, total, groups, context, theme, onSelect, onGroup, onHover, }: Props): import("react/jsx-runtime").JSX.Element;
export {};
