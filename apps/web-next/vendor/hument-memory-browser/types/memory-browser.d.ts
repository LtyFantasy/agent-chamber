import { projectGraph } from "./data/graph";
import type { ThemePalette } from "./lib/themes";
import type { MemoryBrowserDataSource } from "./memory-browser-data";
export { projectGraph };
export type { GraphData, GraphGroup, GraphPage } from "./data/graph";
export type { ThemePalette } from "./lib/themes";
export type { BrowserGroupDetail, BrowserMemoryDetail, BrowserNavigationItem, BrowserRepresentation, BrowserRepresentationHistory, MemoryBrowserDataSource, } from "./memory-browser-data";
export interface MemoryBrowserProps {
    projectId: string;
    theme?: ThemePalette;
    source: MemoryBrowserDataSource;
    /** URL prefix for the packaged assets directory, with a trailing slash. */
    assetBase?: string;
}
export declare function MemoryBrowser(props: MemoryBrowserProps): import("react/jsx-runtime").JSX.Element;
