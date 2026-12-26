import type { Starfield } from "@/engine/starfield";
import { type Theme } from "@/lib/themes";
interface Props {
    engine: Starfield | null;
    theme: Theme;
    selectedId: string | null;
    onJump: (x: number, y: number) => void;
}
export declare function MiniMap({ engine, theme, selectedId, onJump }: Props): import("react/jsx-runtime").JSX.Element;
export {};
