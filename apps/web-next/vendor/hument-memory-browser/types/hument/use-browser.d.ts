import type { BrowserGroupDetail, BrowserMemoryDetail, MemorySceneReaders } from "../memory-browser-data";
import { type GraphData } from "../data/graph.ts";
import { type WorkbenchDirectory, type WorkbenchTarget, type WorkbenchScope } from "./api.ts";
export declare const scopeNames: Record<WorkbenchScope, string>;
export declare function readError(error: unknown): string;
export declare function profileName(profile: {
    display_name: string;
    profile_id: string;
    adapter: string;
}, index: number): string;
export declare const targetKey: (target: WorkbenchTarget | null) => string;
type Project = WorkbenchDirectory["projects"][number];
export type DetailState<T> = {
    key: string;
    phase: "idle" | "loading" | "ready" | "error";
    value?: T;
    error?: string;
};
export type GraphState = {
    key: string;
    phase: "idle" | "loading" | "ready" | "error";
    data: GraphData;
    error: string;
};
export declare function useBrowser(): {
    directory: {
        phase: string;
        projects: Project[];
        total: number;
        error: string;
    };
    revision: number;
    selection: WorkbenchTarget;
    actors: {
        actor_id: string;
        display_name: string;
        status: "active";
        visible_scopes: ("owner_shared" | "workspace_shared" | "actor_private")[];
        profile_total: number;
        profile_loaded: number;
        profiles_partial: boolean;
        profiles: import("./generated/openapi.ts").components["schemas"]["workbench-view-profile.schema"][];
    }[];
    profiles: {
        actorID: string;
        actorName: string;
        profile_id: string;
        display_name: string;
        adapter: string;
        profile_kind: "agent" | "system";
        status: "active" | "revoked";
        eligible: boolean;
        source_scopes: ("owner_shared" | "workspace_shared" | "actor_private")[];
        disabled_reason: string;
    }[];
    profile: {
        actorID: string;
        actorName: string;
        profile_id: string;
        display_name: string;
        adapter: string;
        profile_kind: "agent" | "system";
        status: "active" | "revoked";
        eligible: boolean;
        source_scopes: ("owner_shared" | "workspace_shared" | "actor_private")[];
        disabled_reason: string;
    } | undefined;
    target: WorkbenchTarget | null;
    graph: GraphState;
    workspacePhase: string;
    workspaceError: string;
    refresh: () => void;
    chooseWorkspace: (workspaceID: string) => void;
    chooseProfile: (profileID: string) => void;
    chooseScope: (scope: WorkbenchScope) => void;
};
export declare function useMemoryDetail(spaceKey: string, readMemory: MemorySceneReaders["readMemory"] | undefined, memoryID: string | null, revision?: number): DetailState<BrowserMemoryDetail>;
export type GroupDetailState = DetailState<BrowserGroupDetail> & {
    loadingMore?: boolean;
};
export declare function useGroupDetail(spaceKey: string, readGroup: MemorySceneReaders["readGroup"] | undefined, groupID: string | null, revision?: number): {
    loadMore: () => void;
    key: string;
    phase: "idle" | "loading" | "ready" | "error";
    value?: BrowserGroupDetail;
    error?: string;
    loadingMore?: boolean;
};
export {};
