import type { InfoLink } from "./graph";
import type { BrowserMemoryDetail } from "../memory-browser-data";
type CorrectionRelation = Pick<BrowserMemoryDetail["sections"]["relations"]["items"][number], "from_id" | "to_id" | "type" | "neighbor_state"> & {
    neighbor: {
        memory_id: string;
    } | null;
};
export declare function correctionPaths(selectedId: string, headId: string, links: readonly Pick<InfoLink, "source" | "target" | "kind">[], relations: readonly CorrectionRelation[]): string[][];
export {};
