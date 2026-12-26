import type { WorkbenchGraph } from "../hument/api.ts";
export type ClusterId = string;
export interface Cluster {
    id: string;
    name: string;
    en: string;
    code: string;
    brief: string;
    synthetic: boolean;
}
export interface InfoNode {
    id: string;
    code: string;
    title: string;
    cluster: string;
    groupIds: string[];
    summaryGroupIds: string[];
    kind: string;
    status: string;
    activeResolution: string;
    availableResolution: string;
    summary: string;
    tags: string[];
    createdAt?: string;
    updatedAt: string;
    updatedText: {
        date: string;
        dateTime: string;
    } | null;
}
export interface InfoLink {
    id: string;
    source: string;
    target: string;
    kind: string;
    weight: number;
}
export interface InfoNavigationLink {
    id: string;
    source: string;
    target: string;
}
export interface GraphGroup {
    group_id: string;
    name: string;
    summary_root_memory_id?: string;
    summary_memory_id?: string;
    membership_revision?: number;
    visible_member_count?: number;
}
export interface GraphMembership {
    group_id: string;
    memory_id: string;
}
export type GraphPage = Pick<WorkbenchGraph, "nodes" | "node_page" | "edge_page" | "omitted_edge_count" | "navigation_edges"> & {
    edges: Pick<WorkbenchGraph["edges"][number], "relation_id" | "from_id" | "to_id" | "type">[];
    groups?: GraphGroup[];
    memberships?: GraphMembership[];
};
export interface GraphData {
    spaceKey: string;
    nodes: InfoNode[];
    clusters: Cluster[];
    links: InfoLink[];
    navigationLinks?: InfoNavigationLink[];
    totalNodes: number;
    totalEdges: number;
    omittedEdges: number;
    partial: boolean;
    reasons: string[];
    nextCursors: string[];
}
export declare const UNGROUPED = "__ungrouped__";
export declare function emptyGraph(spaceKey?: string): GraphData;
/** Stable color and layout decisions depend on identity, never list ordering. */
export declare function groupHue(id: string): number;
export declare function graphIndex(data: GraphData): {
    nodeById: Map<string, InfoNode>;
    degree: Map<string, number>;
    neighbors: Map<string, {
        id: string;
        kind: string;
    }[]>;
};
export declare function projectGraph(spaceKey: string, pages: readonly GraphPage[], extraGroups?: readonly GraphGroup[]): GraphData;
