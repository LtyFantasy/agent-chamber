import type { Theme } from "@/lib/themes";
import type { EngineStats } from "@/engine/starfield";
export declare function Boot({ theme, onDone }: {
    theme: Theme;
    onDone: () => void;
}): import("react/jsx-runtime").JSX.Element;
export declare function HelpOverlay({ theme, onClose, threeD, }: {
    theme: Theme;
    onClose: () => void;
    threeD: boolean;
}): import("react/jsx-runtime").JSX.Element;
export declare function Toast({ msg, theme }: {
    msg: string | null;
    theme: Theme;
}): import("react/jsx-runtime").JSX.Element | null;
export declare function StatusBar({ stats, theme, compact, context, }: {
    context: string;
    stats: EngineStats;
    theme: Theme;
    compact: boolean;
}): import("react/jsx-runtime").JSX.Element;
export declare function Frame({ theme }: {
    theme: Theme;
}): import("react/jsx-runtime").JSX.Element;
