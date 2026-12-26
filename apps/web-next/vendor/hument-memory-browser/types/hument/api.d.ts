import type { components } from "./generated/openapi";
type Schemas = components["schemas"];
export type BootstrapRequest = Schemas["operator-bootstrap-request.schema"];
export type BootstrapResponse = Schemas["operator-bootstrap-response.schema"];
export type Session = Schemas["operator-session.schema"];
export type Scope = Session["scopes"][number];
export type CellsResponse = Schemas["operator-cells-response.schema"];
export type CellSummary = CellsResponse["cells"][number];
export type MemorySummary = CellSummary["memories"][number];
export type MemoryDetail = Schemas["operator-memory-response.schema"];
export type JournalResponse = Schemas["operator-journal-response.schema"];
export type FormationResponse = Schemas["operator-formation-response.schema"];
export type RecallResponse = Schemas["operator-recall-response.schema"];
export type RecallSimulation = Schemas["operator-recall-simulation-response.schema"];
export type RecallSimulationRequest = Schemas["operator-recall-simulation-request.schema"];
export type BackupRequest = Schemas["operator-backup-request.schema"];
export type RestoreRequest = Schemas["operator-restore-request.schema"];
export type BackupResponse = Schemas["operator-backup-response.schema"];
export type RestoreResponse = Schemas["operator-restore-response.schema"];
export type OwnerBootstrapRequest = Schemas["workbench-bootstrap-request.schema"];
export type OwnerBootstrapResponse = Schemas["workbench-bootstrap-response.schema"];
export type OwnerSession = Schemas["workbench-session.schema"];
export type WorkbenchDirectory = Schemas["workbench-directory-response.schema"];
export type WorkbenchWorkspaceDirectory = Schemas["workbench-workspace-directory-response.schema"];
export type WorkbenchGraph = Schemas["workbench-memory-graph-response.schema"];
export type WorkbenchMemoryDetail = Schemas["workbench-memory-detail-response.schema"];
export type WorkbenchRepresentationHistory = Schemas["workbench-representation-history-response.schema"];
export type WorkbenchRepresentationDetail = Schemas["workbench-representation-detail-response.schema"];
export type WorkbenchRecallRequest = Schemas["workbench-recall-simulation-request.schema"];
export type WorkbenchRecallSimulation = Schemas["workbench-recall-simulation-response.schema"];
export type WorkbenchScope = WorkbenchGraph["target"]["scope"];
export type WorkbenchResolution = WorkbenchGraph["nodes"][number]["active_resolution"];
export type WorkbenchMemoryKind = WorkbenchGraph["nodes"][number]["kind"];
export type WorkbenchMemoryStatus = WorkbenchGraph["nodes"][number]["status"];
export type WorkbenchTarget = {
    workspaceID: string;
    actorID: string;
    profileID: string;
    scope: WorkbenchScope;
};
export type WorkbenchGraphOptions = {
    mode?: "browse" | "neighborhood";
    centerMemoryID?: string;
    kind?: "any" | WorkbenchMemoryKind;
    status?: "any" | WorkbenchMemoryStatus;
    activeResolution?: "any" | WorkbenchResolution;
    availableResolution?: "any" | WorkbenchResolution;
    cursor?: string;
    nodeLimit?: number;
    edgeLimit?: number;
    includeNavigationEdges?: boolean;
    neighborhoodLimit?: number;
    previewScalars?: number;
};
export type LoadState<T> = {
    status: "idle";
} | {
    status: "loading";
} | {
    status: "ready";
    value: T;
} | {
    status: "empty";
    value: T;
} | {
    status: "degraded";
    value: T;
    message: string;
} | {
    status: "error";
    message: string;
};
export declare class RequestError extends Error {
    readonly status: number;
    readonly code: string | undefined;
    readonly reason: string | undefined;
    constructor(status: number, body: unknown);
}
export declare function hasHTTPStatus(error: unknown, status: number): boolean;
export type WorkbenchRequestTiming = {
    operation: string;
    requestMs: number;
    serverTiming: readonly {
        name: string;
        durationMs: number | undefined;
    }[];
    observedAt: string;
};
export declare function getWorkbenchTimings(): readonly WorkbenchRequestTiming[];
export declare function exchangeBootstrap(code: BootstrapRequest["code"]): Promise<BootstrapResponse>;
export declare function getSession(): Promise<Session>;
export declare function logout(): Promise<void>;
export declare function getCells(scope: Scope): Promise<CellsResponse>;
export declare function getMemory(memoryID: string, scope: Scope): Promise<MemoryDetail>;
export declare function getJournal(scope: Scope, limit?: number): Promise<JournalResponse>;
export declare function getFormation(scope: "actor_private"): Promise<FormationResponse>;
export declare function getRecall(recallID: string, scope: Scope): Promise<RecallResponse>;
export declare function simulateRecall(input: RecallSimulationRequest): Promise<RecallSimulation>;
export declare function backup(input: BackupRequest): Promise<BackupResponse>;
export declare function restore(input: RestoreRequest): Promise<RestoreResponse>;
export declare function exchangeOwnerBootstrap(code: OwnerBootstrapRequest["code"]): Promise<OwnerBootstrapResponse>;
export declare function getOwnerSession(): Promise<OwnerSession>;
export declare function createOwnerSession(): Promise<OwnerSession>;
export declare function logoutOwner(): Promise<void>;
export declare function getWorkbenchDirectory(cursor?: string, signal?: AbortSignal, limit?: number): Promise<WorkbenchDirectory>;
export declare function getWorkbenchWorkspaceDirectory(workspaceID: string, cursor?: string, signal?: AbortSignal, limit?: number): Promise<WorkbenchWorkspaceDirectory>;
export declare function getWorkbenchGraph(target: WorkbenchTarget, options?: WorkbenchGraphOptions, signal?: AbortSignal): Promise<WorkbenchGraph>;
export type ActivityPage = Schemas["WorkbenchActivityPage"];
export type ActivityKind = "formation" | "recall" | "all";
export type ModelUsage = Schemas["usage-summary.schema"];
export declare function getWorkbenchActivity(target: WorkbenchTarget, kind: ActivityKind, since: string, cursor: string, signal: AbortSignal): Promise<ActivityPage>;
export declare function getWorkbenchUsage(target: WorkbenchTarget, since: string, signal: AbortSignal): Promise<ModelUsage>;
export type WorkbenchSources = Schemas["memory-sources-response.schema"];
export declare function getWorkbenchMemorySources(target: WorkbenchTarget, memoryID: string, signal: AbortSignal): Promise<WorkbenchSources>;
export declare function getWorkbenchMemoryDetail(target: WorkbenchTarget, memoryID: string, signal?: AbortSignal, relationCursor?: string): Promise<WorkbenchMemoryDetail>;
export declare function getWorkbenchMemoryNavigation(target: WorkbenchTarget, memoryID: string, signal: AbortSignal): Promise<{
    link_id: string;
    origin_job_id: string;
    local_id: string;
    from_memory_id: string;
    to_memory_id: string;
    from_basis_representation_id: string;
    to_basis_representation_id: string;
    predicate: string;
    statement: string;
    applicability: string;
    authority: string;
    record_state: string;
    direction: string;
    neighbor_state: string;
    created_at: string;
    withdrawn_at: string;
    withdrawal_reason: string;
    audit_ref: string;
    judgment_difference?: {
        job_id: string;
        pair_key: string;
        audit_ref: string;
        label: "unrelated";
        decision: "advisory";
        confidence?: number;
        model?: string;
        policy_version: string;
        advisory_only: true;
    };
    basis_changed: boolean;
    followable: boolean;
    evidence: ({
        event_id: string;
        role: string;
        redacted_digest: string;
        quote: string;
        start_byte: number;
        end_byte: number;
        source_time: {
            status: "available" | "unavailable";
            reason: string;
            mentioned_at: {
                literal: string;
                parser_version: string;
                unix_milliseconds: number;
                utc: string;
                input_timezone: "unknown";
                timezone_assumption: "UTC";
            } | null;
        };
        view_text?: string;
        disclosure?: {
            mode: "redacted" | "raw";
            level: "norisk" | "highrisk";
            transformed: boolean;
            content_truncated?: boolean;
            stored_digest: string;
            delivered_digest: string;
            policy_digest: string;
            instruction_omitted: boolean;
            delivery_id: string;
            effective_requirements?: {
                memory_id?: string;
                privacy: {
                    level: "norisk" | "highrisk";
                    instruction: string;
                    origin: "writer_explicit" | "content_intent" | "default";
                    basis?: {
                        source_locator: string;
                        quote: string;
                    }[];
                };
            }[];
        };
    } | {
        derived_representation: {
            memory_id: string;
            representation_id: string;
            representation_digest: string;
            source_type: string;
            source_ref: string;
            source_revision: string;
        };
        quote: string;
        start_byte: number;
        end_byte: number;
        view_text?: string;
        disclosure?: {
            mode: "redacted" | "raw";
            level: "norisk" | "highrisk";
            transformed: boolean;
            content_truncated?: boolean;
            stored_digest: string;
            delivered_digest: string;
            policy_digest: string;
            instruction_omitted: boolean;
            delivery_id: string;
            effective_requirements?: {
                memory_id?: string;
                privacy: {
                    level: "norisk" | "highrisk";
                    instruction: string;
                    origin: "writer_explicit" | "content_intent" | "default";
                    basis?: {
                        source_locator: string;
                        quote: string;
                    }[];
                };
            }[];
        };
    })[];
    neighbor: {
        memory_id: string;
        status: "active" | "superseded" | "archived";
        head_memory_id: string;
        representation_id: string;
        resolution: "R0" | "R1" | "R2" | "R3" | "R4";
        digest: string;
        preview: string;
        preview_original_scalars: number;
        preview_truncated: boolean;
        read_path: string;
        representation_current: true;
        disclosure?: {
            mode: "redacted" | "raw";
            level: "norisk" | "highrisk";
            transformed: boolean;
            content_truncated?: boolean;
            stored_digest: string;
            delivered_digest: string;
            policy_digest: string;
            instruction_omitted: boolean;
            delivery_id: string;
            effective_requirements?: {
                memory_id?: string;
                privacy: {
                    level: "norisk" | "highrisk";
                    instruction: string;
                    origin: "writer_explicit" | "content_intent" | "default";
                    basis?: {
                        source_locator: string;
                        quote: string;
                    }[];
                };
            }[];
        };
    } | null;
    origin_kind: "formation" | "consolidation";
}[]>;
export declare function getWorkbenchRepresentationHistory(target: WorkbenchTarget, memoryID: string, resolution: WorkbenchResolution, signal?: AbortSignal, cursor?: string, limit?: number): Promise<WorkbenchRepresentationHistory>;
export declare function getWorkbenchRepresentation(target: WorkbenchTarget, memoryID: string, representationID: string, signal?: AbortSignal): Promise<WorkbenchRepresentationDetail>;
export declare function searchWorkbenchMemories(target: WorkbenchTarget, query: string, cursor: string, signal: AbortSignal): Promise<{
    hits: {
        memory_id: string;
        resolution: string;
        snippet: string;
        match: string;
    }[];
    next_cursor?: string;
}>;
export declare function simulateWorkbenchRecall(target: Pick<WorkbenchTarget, "workspaceID" | "actorID" | "profileID">, input: WorkbenchRecallRequest, signal?: AbortSignal): Promise<WorkbenchRecallSimulation>;
export type WorkbenchGroups = Schemas["workbench-memory-groups-response.schema"];
export type WorkbenchGroupDetail = Schemas["workbench-memory-group-response.schema"];
export declare function getWorkbenchGroups(target: WorkbenchTarget, cursor?: string, signal?: AbortSignal): Promise<WorkbenchGroups>;
export declare function getWorkbenchGroup(target: WorkbenchTarget, groupID: string, cursor?: string, signal?: AbortSignal): Promise<WorkbenchGroupDetail>;
export {};
