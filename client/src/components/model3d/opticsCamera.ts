import * as THREE from "three";
import type { Model3dOptics } from "../../api/types";

/** Vertical field of view (degrees) of a photo of height h shot with focal f_px. */
export function fovFromOptics(o: Pick<Model3dOptics, "h" | "f_px">): number {
  return (2 * Math.atan(o.h / 2 / o.f_px) * 180) / Math.PI;
}

/**
 * Places a three camera where the photo's camera was: OpenCV convention (x right, y down,
 * z forward; Xc = R·X + t) turned into three's (y up, looking down -z).
 */
export function placeCamera(camera: THREE.PerspectiveCamera, o: Pick<Model3dOptics, "R" | "t">): void {
  const R = o.R, t = o.t;
  const Rt = new THREE.Matrix3().set(R[0]!, R[1]!, R[2]!, R[3]!, R[4]!, R[5]!, R[6]!, R[7]!, R[8]!).transpose();
  const pos = new THREE.Vector3(t[0], t[1], t[2]).applyMatrix3(Rt).multiplyScalar(-1);
  const e = Rt.elements; // columns of R^T = camera axes in world space
  const m = new THREE.Matrix4().set(
    e[0]!, -e[3]!, -e[6]!, pos.x,
    e[1]!, -e[4]!, -e[7]!, pos.y,
    e[2]!, -e[5]!, -e[8]!, pos.z,
    0, 0, 0, 1,
  );
  m.decompose(camera.position, camera.quaternion, camera.scale);
  camera.updateMatrixWorld(true);
}
