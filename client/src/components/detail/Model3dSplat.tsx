import { useEffect, useRef } from "react";
import * as THREE from "three";
import { DropInViewer, SceneFormat } from "@mkkellogg/gaussian-splats-3d";
import type { Model3dOptics } from "../../api/types";

/**
 * Il modello 3D disegnato davvero, con la stessa ottica della versione: camera con la focale
 * stimata e nella posa stimata (OpenCV R, t), sfondo trasparente. Trascinando (modo «ruota»)
 * il modello gira attorno al centro della testa; `resetKey` lo rimette nella posa stimata.
 * Modulo caricato a richiesta: three e il viewer pesano, e servono solo col modello acceso.
 */
export default function Model3dSplat({
  splatUrl,
  optics,
  center,
  rotating,
  resetKey,
  onReady,
  onFail,
}: {
  splatUrl: string;
  optics: Model3dOptics;
  center: number[];
  rotating: boolean;
  resetKey: number;
  onReady: () => void;
  onFail: (why: string) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const live = useRef<{ pivot: THREE.Group; camera: THREE.PerspectiveCamera } | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current!;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: false, premultipliedAlpha: true });
    } catch (e) {
      onFail("WebGL non disponibile");
      return;
    }
    // Risoluzione della versione, con un tetto: oltre 1600 px non si vede di piu' sotto la foto.
    const cap = Math.min(1, 1600 / Math.max(optics.w, optics.h));
    renderer.setPixelRatio(1);
    renderer.setSize(Math.round(optics.w * cap), Math.round(optics.h * cap), false);
    renderer.setClearColor(0x000000, 0);

    // Camera OpenCV (x destra, y giu', z avanti; Xc = R·X + t) -> camera three (y su, guarda -z).
    const fovY = (2 * Math.atan(optics.h / 2 / optics.f_px) * 180) / Math.PI;
    const camera = new THREE.PerspectiveCamera(fovY, optics.w / optics.h, 0.01, 100);
    const R = optics.R, t = optics.t;
    const Rt = new THREE.Matrix3().set(R[0]!, R[1]!, R[2]!, R[3]!, R[4]!, R[5]!, R[6]!, R[7]!, R[8]!).transpose();
    const pos = new THREE.Vector3(t[0], t[1], t[2]).applyMatrix3(Rt).multiplyScalar(-1);
    const e = Rt.elements; // colonne di R^T = assi della camera nel mondo
    const m = new THREE.Matrix4().set(
      e[0]!, -e[3]!, -e[6]!, pos.x,
      e[1]!, -e[4]!, -e[7]!, pos.y,
      e[2]!, -e[5]!, -e[8]!, pos.z,
      0, 0, 0, 1,
    );
    m.decompose(camera.position, camera.quaternion, camera.scale);
    camera.updateMatrixWorld(true);

    const scene = new THREE.Scene();
    const pivot = new THREE.Group();
    pivot.position.set(center[0]!, center[1]!, center[2]!);
    const splats = new DropInViewer({ sharedMemoryForWorkers: false, gpuAcceleratedSort: false, showLoadingUI: false });
    splats.position.set(-center[0]!, -center[1]!, -center[2]!);
    pivot.add(splats);
    scene.add(pivot);
    live.current = { pivot, camera };

    let alive = true;
    splats
      .addSplatScene(splatUrl, { format: SceneFormat.Splat, showLoadingUI: false, progressiveLoad: false, splatAlphaRemovalThreshold: 5 })
      .then(() => alive && onReady())
      .catch((err: unknown) => alive && onFail(String(err)));
    let raf = 0;
    const loop = () => {
      renderer.render(scene, camera);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      live.current = null;
      void splats.dispose().catch(() => {});
      renderer.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [splatUrl, optics, center]);

  useEffect(() => {
    live.current?.pivot.quaternion.identity();
  }, [resetKey]);

  // Orbita: orizzontale attorno all'asse verticale della camera, verticale attorno al suo asse x.
  const drag = useRef<{ x: number; y: number } | null>(null);
  const turn = (dx: number, dy: number) => {
    const l = live.current;
    if (!l) return;
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(l.camera.quaternion);
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(l.camera.quaternion);
    const q = new THREE.Quaternion()
      .setFromAxisAngle(up, dx * 0.008)
      .multiply(new THREE.Quaternion().setFromAxisAngle(right, dy * 0.008));
    l.pivot.quaternion.premultiply(q);
  };
  return (
    <canvas
      ref={canvasRef}
      data-testid="model3d-canvas"
      data-no-zoom={rotating ? "" : undefined}
      className={"absolute inset-0 h-full w-full " + (rotating ? "pointer-events-auto cursor-grab active:cursor-grabbing" : "pointer-events-none")}
      style={{ touchAction: rotating ? "none" : undefined }}
      onPointerDown={(ev) => {
        if (!rotating) return;
        ev.currentTarget.setPointerCapture(ev.pointerId);
        drag.current = { x: ev.clientX, y: ev.clientY };
      }}
      onPointerMove={(ev) => {
        const d = drag.current;
        if (!d) return;
        turn(ev.clientX - d.x, ev.clientY - d.y);
        drag.current = { x: ev.clientX, y: ev.clientY };
      }}
      onPointerUp={() => (drag.current = null)}
      onPointerCancel={() => (drag.current = null)}
    />
  );
}
