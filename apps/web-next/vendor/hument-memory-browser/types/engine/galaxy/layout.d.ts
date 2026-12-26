import { type GraphData, type InfoNode } from "../../data/graph.ts";
export declare function skyHue(id: string): number;
export declare function visibleInSky(node: InfoNode, hidden: ReadonlySet<string>): boolean;
type Position = [number, number, number];
export interface Star {
    node: InfoNode;
    index: number;
    position: Position;
    neighbors: Set<Star>;
    homes: string[];
}
export interface Path {
    a: Star;
    b: Star;
    local: boolean;
}
export interface StarGroup {
    id: string;
    name: string;
    members: Star[];
    center: Position;
    radius: number;
}
export type Layout = ReturnType<typeof skyLayout>;
export declare function skyLayout(data: GraphData, portrait?: boolean): {
    stars: Star[];
    paths: Path[];
    groups: StarGroup[];
};
export interface Projection {
    x: number;
    y: number;
    depth: number;
}
export declare function projectedDetail(points: Projection[], protectedStars?: ReadonlySet<number>): number[];
export {};
