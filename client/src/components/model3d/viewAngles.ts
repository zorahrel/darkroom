import * as THREE from "three";
import type { Model3dCoverage } from "../../api/types";

/**
 * Where the camera looks at the head from, in the model's own frame (OpenCV world: x right,
 * y down, the face looks towards -z). yaw = atan2(dx, -dz), pitch = atan2(-dy, |dxz|), the same
 * formula head3d_surface.py uses to write the coverage file, so the two always agree.
 */
export type ViewAngles = { yaw: number; pitch: number };

const DEG = 180 / Math.PI;

export function anglesOf(d: THREE.Vector3): ViewAngles {
  return { yaw: Math.atan2(d.x, -d.z) * DEG, pitch: Math.atan2(-d.y, Math.hypot(d.x, d.z)) * DEG };
}

/** Camera direction seen from the model, once the model is turned by `pivot`. */
export function modelViewAngles(pivot: THREE.Quaternion, cameraPos: THREE.Vector3, center: THREE.Vector3): ViewAngles {
  return anglesOf(cameraPos.clone().sub(center).applyQuaternion(pivot.clone().invert()));
}

/** Rotation taking the frontal direction (0,0,-1) to the one of (yaw, pitch), with no roll. */
function noRoll(a: ViewAngles): THREE.Quaternion {
  const y = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -a.yaw / DEG);
  return y.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -a.pitch / DEG));
}

/** Model rotation that makes the (fixed) camera see the head from `target`. */
export function pivotForView(target: ViewAngles, cameraPos: THREE.Vector3, center: THREE.Vector3): THREE.Quaternion {
  const cam = anglesOf(cameraPos.clone().sub(center));
  return noRoll(cam).multiply(noRoll(target).invert());
}

/** Clamps a drag to the coverage (no wrap): the grid stops at the edge like the splat does. */
export function clampToCoverage(a: ViewAngles, c: Model3dCoverage | null): { angles: ViewAngles; blocked: boolean } {
  if (!c) return { angles: a, blocked: false };
  const yaw = Math.max(c.yaw[0], Math.min(c.yaw[1], a.yaw));
  const pitch = Math.max(c.pitch[0], Math.min(c.pitch[1], a.pitch));
  return { angles: { yaw, pitch }, blocked: yaw !== a.yaw || pitch !== a.pitch };
}

/** How far outside the coverage a view is, in degrees (0 inside). */
export function outside(a: ViewAngles, c: Model3dCoverage): number {
  const over = (v: number, [lo, hi]: [number, number]) => Math.max(0, lo - v, v - hi);
  return Math.hypot(over(a.yaw, c.yaw), over(a.pitch, c.pitch));
}

/**
 * Whether a drag may take the view from `from` to `to`: always inside the coverage, and outside
 * it only when the step brings the view back towards it (a photo pose beyond the coverage must
 * not leave the model stuck).
 */
export function allowed(from: ViewAngles, to: ViewAngles, c: Model3dCoverage | null): boolean {
  if (!c) return true;
  const o = outside(to, c);
  return o === 0 || o < outside(from, c) - 1e-6;
}
