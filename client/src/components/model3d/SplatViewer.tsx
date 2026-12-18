import { useEffect, useRef } from "react";
import * as THREE from "three";
import { DropInViewer, SceneFormat } from "@mkkellogg/gaussian-splats-3d";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { Model3dCoverage, Model3dOptics } from "../../api/types";
import { fovFromOptics, placeCamera } from "./opticsCamera";
import { allowed, modelViewAngles, pivotForView, type ViewAngles } from "./viewAngles";

/**
 * The head model, hand-turnable, filling its box. The camera sits exactly where `optics`
 * says (pose and focal of a real photo, or of the frontal frame); dragging turns the model
 * around the head centre, wheel or pinch zooms without moving the camera, and every time
 * `poseKey` changes the view goes back to `optics` untouched. With the box at the photo's
 * aspect ratio, the render lines up pixel for pixel with the photo.
 *
 * With `meshUrl` it shows a textured mesh (glTF) instead of the splat: a surface cannot fall
 * apart into holes and fog away from the photo angles. With `coverage` the drag stops where the
 * real photos stop (`onLimit` tells the page), and `view` turns the model to a given yaw/pitch.
 */
export default function SplatViewer({
  splatUrl,
  meshUrl,
  center,
  headCenter,
  optics,
  poseKey,
  coverage,
  view,
  onReady,
  onFail,
  onDoubleTap,
  onAngles,
  onLimit,
}: {
  splatUrl: string;
  meshUrl?: string | null;
  center: number[];
  /** Dove ruota il modello: il centro della testa, non quello dei punti del viso (vedi splatHeadCenter nel server). */
  headCenter?: number[] | null;
  optics: Model3dOptics;
  poseKey: string;
  coverage?: Model3dCoverage | null;
  view?: ViewAngles | null;
  onReady: () => void;
  onFail: (why: string) => void;
  onDoubleTap: () => void;
  onAngles?: (a: ViewAngles) => void;
  onLimit?: (blocked: boolean) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const live = useRef<{ pivot: THREE.Group; camera: THREE.PerspectiveCamera } | null>(null);
  const opticsRef = useRef(optics);
  opticsRef.current = optics;
  const viewRef = useRef(view);
  viewRef.current = view;
  const coverageRef = useRef(coverage);
  coverageRef.current = coverage;
  const cb = useRef({ onAngles, onLimit });
  cb.current = { onAngles, onLimit };

  useEffect(() => {
    const canvas = canvasRef.current!;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: false, premultipliedAlpha: true });
    } catch {
      onFail("WebGL non disponibile");
      return;
    }
    renderer.setClearColor(0x000000, 0);
    const camera = new THREE.PerspectiveCamera(fovFromOptics(opticsRef.current), 1, 0.01, 100);
    const resize = () => {
      const w = canvas.clientWidth, h = canvas.clientHeight;
      if (!w || !h) return;
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);
    resize();

    const scene = new THREE.Scene();
    const pivot = new THREE.Group();
    const pc = headCenter ?? center;
    pivot.position.set(pc[0]!, pc[1]!, pc[2]!);
    scene.add(pivot);
    live.current = { pivot, camera };
    applyPose();

    let alive = true;
    let dispose: () => void;
    if (meshUrl) {
      // Unlit vertex colours: the light is already in the photos the colours come from.
      const holder = new THREE.Group();
      holder.position.set(-pc[0]!, -pc[1]!, -pc[2]!);
      pivot.add(holder);
      new GLTFLoader().load(
        meshUrl,
        (gltf) => {
          if (!alive) return;
          gltf.scene.traverse((o) => {
            const m = o as THREE.Mesh;
            if (m.isMesh) m.material = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.FrontSide });
          });
          holder.add(gltf.scene);
          onReady();
        },
        undefined,
        (err) => alive && onFail(String(err)),
      );
      dispose = () =>
        holder.traverse((o) => {
          const m = o as THREE.Mesh;
          if (m.isMesh) {
            m.geometry.dispose();
            (m.material as THREE.Material).dispose();
          }
        });
    } else {
      const splats = new DropInViewer({ sharedMemoryForWorkers: false, gpuAcceleratedSort: false, showLoadingUI: false });
      splats.position.set(-pc[0]!, -pc[1]!, -pc[2]!);
      pivot.add(splats);
      splats
        .addSplatScene(splatUrl, { format: SceneFormat.Splat, showLoadingUI: false, progressiveLoad: false, splatAlphaRemovalThreshold: 5 })
        .then(() => alive && onReady())
        .catch((err: unknown) => alive && onFail(String(err)));
      dispose = () => void splats.dispose().catch(() => {});
    }
    let raf = 0;
    const loop = () => {
      renderer.render(scene, camera);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      ro.disconnect();
      live.current = null;
      dispose();
      renderer.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [splatUrl, meshUrl, center, headCenter]);

  const angles = () => {
    const l = live.current;
    return l ? modelViewAngles(l.pivot.quaternion, l.camera.position, l.pivot.position) : null;
  };

  function applyPose() {
    const l = live.current;
    if (!l) return;
    const o = opticsRef.current;
    l.pivot.quaternion.identity();
    l.camera.fov = fovFromOptics(o);
    l.camera.zoom = 1;
    placeCamera(l.camera, o);
    l.camera.updateProjectionMatrix();
    const v = viewRef.current;
    if (v) l.pivot.quaternion.copy(pivotForView(v, l.camera.position, l.pivot.position));
    const a = angles();
    if (a) cb.current.onAngles?.(a);
    cb.current.onLimit?.(false);
  }
  useEffect(applyPose, [poseKey]);

  // Orbit: horizontal drag turns around the camera's vertical axis, vertical around its x axis.
  // Each axis is tried on its own, so at the edge of the coverage the view slides along it.
  const turn = (dx: number, dy: number) => {
    const l = live.current;
    if (!l) return;
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(l.camera.quaternion);
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(l.camera.quaternion);
    let blocked = false;
    for (const q of [new THREE.Quaternion().setFromAxisAngle(up, dx * 0.008), new THREE.Quaternion().setFromAxisAngle(right, dy * 0.008)]) {
      const from = modelViewAngles(l.pivot.quaternion, l.camera.position, l.pivot.position);
      const next = l.pivot.quaternion.clone().premultiply(q);
      const to = modelViewAngles(next, l.camera.position, l.pivot.position);
      if (allowed(from, to, coverageRef.current ?? null)) l.pivot.quaternion.copy(next);
      else if (Math.abs(to.yaw - from.yaw) + Math.abs(to.pitch - from.pitch) > 1e-9) blocked = true;
    }
    const a = angles();
    if (a) cb.current.onAngles?.(a);
    cb.current.onLimit?.(blocked);
  };
  const zoomBy = (k: number) => {
    const l = live.current;
    if (!l) return;
    l.camera.zoom = Math.min(8, Math.max(0.3, l.camera.zoom * k));
    l.camera.updateProjectionMatrix();
  };

  // Wheel needs a non-passive listener to stop the page from scrolling.
  useEffect(() => {
    const c = canvasRef.current!;
    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      zoomBy(Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0015)));
    };
    c.addEventListener("wheel", onWheel, { passive: false });
    return () => c.removeEventListener("wheel", onWheel);
  }, []);

  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<number | null>(null);
  const lastTap = useRef(0);
  const spread = () => {
    const [a, b] = [...pointers.current.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  };

  return (
    <canvas
      ref={canvasRef}
      data-testid="model3d-viewer-canvas"
      className="absolute inset-0 h-full w-full cursor-grab touch-none active:cursor-grabbing"
      onDoubleClick={onDoubleTap}
      onPointerDown={(ev) => {
        ev.currentTarget.setPointerCapture(ev.pointerId);
        pointers.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
        if (pointers.current.size === 2) pinch.current = spread();
        if (ev.pointerType === "touch" && pointers.current.size === 1) {
          const now = performance.now();
          if (now - lastTap.current < 300) onDoubleTap();
          lastTap.current = now;
        }
      }}
      onPointerMove={(ev) => {
        const prev = pointers.current.get(ev.pointerId);
        if (!prev) return;
        const next = { x: ev.clientX, y: ev.clientY };
        pointers.current.set(ev.pointerId, next);
        if (pointers.current.size >= 2) {
          const s = spread();
          if (pinch.current && s) zoomBy(s / pinch.current);
          pinch.current = s;
        } else {
          turn(next.x - prev.x, next.y - prev.y);
        }
      }}
      onPointerUp={(ev) => {
        pointers.current.delete(ev.pointerId);
        pinch.current = pointers.current.size === 2 ? spread() : null;
      }}
      onPointerCancel={(ev) => {
        pointers.current.delete(ev.pointerId);
        pinch.current = null;
      }}
    />
  );
}
