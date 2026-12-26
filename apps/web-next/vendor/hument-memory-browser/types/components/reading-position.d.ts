import type { WorkbenchResolution } from "@/hument/api";
export interface ReadingPosition {
    resolution?: WorkbenchResolution;
    sources?: boolean;
    history?: boolean;
    historyLayer?: WorkbenchResolution;
    revision?: string;
    branch?: string;
    explain?: boolean;
    orbit?: number;
}
export declare const ReadingContext: import("react").Context<{
    position: ReadingPosition;
    change: (patch: ReadingPosition) => void;
}>;
export declare function useReadingPosition(): {
    position: ReadingPosition;
    change: (patch: ReadingPosition) => void;
};
