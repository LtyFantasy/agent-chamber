import { type RefObject } from "react";
import type { Theme } from "@/lib/themes";
import type { EngineStats } from "@/engine/starfield";
interface Props {
    context: string;
    theme: Theme;
    stats: EngineStats;
    nodeCount: number;
    linkCount: number;
    query: string;
    setQuery: (v: string) => void;
    matches: number;
    muted: boolean;
    onToggleMute: () => void;
    onHelp: () => void;
    onFit: () => void;
    onSwitchView: () => void;
    appearanceId: string;
    searchRef: RefObject<HTMLInputElement | null>;
    compact: boolean;
}
export declare function TopBar({ context, theme, stats, nodeCount, linkCount, query, setQuery, matches, muted, onToggleMute, onHelp, onFit, onSwitchView, appearanceId, searchRef, compact, }: Props): import("react/jsx-runtime").JSX.Element;
export {};
