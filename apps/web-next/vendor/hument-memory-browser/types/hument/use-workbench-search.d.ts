import type { InfoNode } from "@/data/graph";
import type { searchWorkbenchMemories, simulateWorkbenchRecall, WorkbenchTarget } from "./api";
export type SearchReader = {
    target: WorkbenchTarget | null;
    search: typeof searchWorkbenchMemories;
    simulate: typeof simulateWorkbenchRecall;
};
type Page = Awaited<ReturnType<typeof searchWorkbenchMemories>>;
export type BodyHit = Page["hits"][number];
export type WorkbenchSearch = ReturnType<typeof useWorkbenchSearch>;
export declare function useWorkbenchSearch(reader: SearchReader | undefined, query: string, previews: InfoNode[] | null, nodes: ReadonlyMap<string, InfoNode>): {
    q: string;
    matches: InfoNode[] | null;
    hits: Map<string, {
        memory_id: string;
        resolution: string;
        snippet: string;
        match: string;
    }>;
    simulation: {
        schema_version: "workbench-recall-simulation-v1";
        request_id: string;
        auth_kind: "owner_browser_session";
        authority: "installation_read";
        target: {
            target_id: string;
            workspace_id: string;
            workspace_name: string;
            actor_id: string;
            actor_name: string;
            profile_id: string;
            profile_name: string;
        };
        query_digest: string;
        context: {
            identity: string;
            epoch: number;
            freshness: "fresh_isolated";
        };
        range: {
            preset: "private" | "workspace_shared" | "owner_shared" | "project" | "all_visible";
            source_scopes: ("owner_shared" | "workspace_shared" | "actor_private")[];
        };
        budget: {
            preset: "standard" | "expanded";
            max_items: number;
            max_bytes: number;
            max_tokens: number;
        };
        provider: {
            requested_mode: "core_only" | "active_policy";
            effective_mode: "core_only" | "active_policy";
            status: "disabled" | "not_needed" | "unavailable" | "observed" | "fallback";
            configured_policy_version?: string;
            logical_calls: number;
            fallback_reason?: "active_policy_unavailable" | "identity_scope" | "corpus_read" | "corpus_limit" | "feedback_read" | "provider_invalid" | "provider_timeout" | "provider_transport" | "provider_status" | "provider_response" | "provider_model" | "provider_dimensions" | "provider_usage" | "provider_receipt" | "provider_rank";
        };
        latency: {
            core_ms: number;
            provider_ms: number;
            e2e_ms: number;
        };
        recall: import("./generated/openapi").components["schemas"]["recall-response.schema"];
        graph_highlight_memory_ids: string[];
        effects: {
            recall_created: false;
            presentation_created: false;
            presentation_acknowledgement_created: false;
            feedback_created: false;
            validation_created: false;
            mutation_created: false;
            memory_changed: false;
            formation_changed: false;
            active_resolution_changed: false;
            verification: "read_only_pipeline_and_conformance_v1";
        };
        redaction: "workbench-recall-simulation-safe-v1";
    } | undefined;
    position: import("react").RefObject<{
        query: string;
        top: number;
    } | null>;
    limit: number;
    simulating: boolean | undefined;
    loading: boolean | undefined;
    error: string | undefined;
    next: string | undefined;
    restart: () => void;
    more: () => Promise<void>;
    simulate: (budget: "standard" | "expanded") => Promise<void>;
};
export {};
