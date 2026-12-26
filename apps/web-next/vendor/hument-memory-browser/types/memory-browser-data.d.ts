import type { GraphData } from "./data/graph";
import type { WorkbenchGroupDetail, WorkbenchMemoryDetail, WorkbenchRepresentationDetail, WorkbenchRepresentationHistory, WorkbenchResolution, WorkbenchSources } from "./hument/api";
export type BrowserMemoryDetail = Pick<WorkbenchMemoryDetail, "memory"> & {
    sections: Pick<WorkbenchMemoryDetail["sections"], "representations" | "anchors" | "relations">;
};
type GroupMember = WorkbenchGroupDetail["members"][number];
export type BrowserGroupDetail = Pick<WorkbenchGroupDetail, "summary" | "support" | "support_status" | "relations" | "visible_member_count" | "next_cursor"> & Partial<Pick<WorkbenchGroupDetail, "name" | "summary_memory_id" | "membership_revision">> & {
    members: (Pick<GroupMember, "memory_id"> & Partial<Pick<GroupMember, "current_head_memory_id" | "qualification" | "reason">>)[];
};
export type BrowserRepresentation = WorkbenchRepresentationDetail["representation"];
export type BrowserRepresentationHistory = Pick<WorkbenchRepresentationHistory, "items" | "page">;
type NavigationItem = WorkbenchMemoryDetail["sections"]["navigation"]["items"][number];
export type BrowserNavigationItem = Pick<NavigationItem, "link_id" | "statement" | "applicability" | "followable"> & Partial<Pick<NavigationItem, "evidence" | "predicate" | "basis_changed" | "from_memory_id">>;
export interface MemoryBrowserDataSource {
    readGraph(projectId: string, signal: AbortSignal): Promise<GraphData>;
    readMemory(projectId: string, memoryId: string, signal: AbortSignal): Promise<BrowserMemoryDetail>;
    readGroup(projectId: string, groupId: string, cursor: string, signal?: AbortSignal): Promise<BrowserGroupDetail>;
    readRepresentation(projectId: string, memoryId: string, representationId: string, signal?: AbortSignal): Promise<BrowserRepresentation>;
    readHistory?(projectId: string, memoryId: string, resolution: WorkbenchResolution, cursor: string, signal: AbortSignal): Promise<BrowserRepresentationHistory>;
    readNavigation?(projectId: string, memoryId: string, signal: AbortSignal): Promise<BrowserNavigationItem[]>;
}
export interface MemorySceneReaders {
    readSources?: (id: string, signal: AbortSignal) => Promise<WorkbenchSources>;
    readRelations?: (id: string, cursor: string, signal: AbortSignal) => Promise<BrowserMemoryDetail["sections"]["relations"]>;
    readMemory: (memoryId: string, signal: AbortSignal) => Promise<BrowserMemoryDetail>;
    readGroup: (groupId: string, cursor: string, signal?: AbortSignal) => Promise<BrowserGroupDetail>;
    readRepresentation: (memoryId: string, representationId: string, signal?: AbortSignal) => Promise<BrowserRepresentation>;
    readHistory?: (memoryId: string, resolution: WorkbenchResolution, cursor: string, signal: AbortSignal) => Promise<BrowserRepresentationHistory>;
    readNavigation?: (memoryId: string, signal: AbortSignal) => Promise<BrowserNavigationItem[]>;
}
export {};
