// La libreria non ha tipi: dichiariamo solo cio' che Darkroom usa.
declare module "@mkkellogg/gaussian-splats-3d" {
  import type { Object3D } from "three";
  export const SceneFormat: { Splat: number; KSplat: number; Ply: number; Spz: number };
  export class DropInViewer extends Object3D {
    constructor(options?: Record<string, unknown>);
    addSplatScene(path: string, options?: Record<string, unknown>): Promise<void>;
    dispose(): Promise<void>;
  }
}
