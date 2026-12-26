/** Ambient WebAudio bed + event tones. Everything audible is tied to something visible. */
declare class AstralAudio {
    private ctx;
    private master;
    private started;
    private muted;
    private nodes;
    private lastPing;
    get isMuted(): boolean;
    get isRunning(): boolean;
    start(): Promise<void>;
    setMuted(m: boolean): void;
    private tone;
    hover(pitch?: number): void;
    select(pitch?: number): void;
    travel(): void;
    blip(up?: boolean): void;
    dispose(): void;
}
export declare const audio: AstralAudio;
export {};
