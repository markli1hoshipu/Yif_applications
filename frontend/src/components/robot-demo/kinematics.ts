// UR5e + Robotiq 2F-85 kinematics, taken from the MuJoCo Menagerie models
// (universal_robots_ur5e/ur5e.xml and robotiq_2f85/2f85.xml).
// All frames are MuJoCo-style: Z up, metres, radians.

import { Matrix4, Quaternion, Vector3 } from "three";

const X = new Vector3(1, 0, 0);
const Y = new Vector3(0, 1, 0);
const Z = new Vector3(0, 0, 1);

/** MuJoCo quaternion order is (w, x, y, z). */
const mq = (w: number, x: number, y: number, z: number) =>
  new Quaternion(x, y, z, w).normalize();

const tr = (x: number, y: number, z: number) => new Matrix4().makeTranslation(x, y, z);
const rot = (q: Quaternion) => new Matrix4().makeRotationFromQuaternion(q);
const rotAxis = (axis: Vector3, a: number) => new Matrix4().makeRotationAxis(axis, a);

interface Link {
  name: string;
  offset: Matrix4; // parent body -> this body, before the joint rotation
  axis: Vector3;   // joint axis in this body's frame
  lo: number;
  hi: number;
}

const TWO_PI = 2 * Math.PI;

export const ARM_LINKS: Link[] = [
  { name: "shoulder", offset: tr(0, 0, 0.163), axis: Z, lo: -TWO_PI, hi: TWO_PI },
  { name: "upperarm", offset: tr(0, 0.138, 0).multiply(rot(mq(1, 0, 1, 0))), axis: Y, lo: -TWO_PI, hi: TWO_PI },
  { name: "forearm", offset: tr(0, -0.131, 0.425), axis: Y, lo: -Math.PI, hi: Math.PI },
  { name: "wrist1", offset: tr(0, 0, 0.392).multiply(rot(mq(1, 0, 1, 0))), axis: Y, lo: -TWO_PI, hi: TWO_PI },
  { name: "wrist2", offset: tr(0, 0.127, 0), axis: Z, lo: -TWO_PI, hi: TWO_PI },
  { name: "wrist3", offset: tr(0, 0, 0.1), axis: Y, lo: -TWO_PI, hi: TWO_PI },
];

/** World -> UR base body (base is rotated 180 deg about Z in the MJCF). */
export const BASE_FRAME = rot(mq(0, 0, 0, -1));

/** wrist3 -> Robotiq base (attachment_site, base_mount, base). */
export const WRIST3_TO_GRIPPER = tr(0, 0.1, 0)
  .multiply(rot(mq(-1, 1, 0, 0)))
  .multiply(tr(0, 0, 0.007))
  .multiply(tr(0, 0, 0.0038))
  .multiply(rot(mq(1, 0, 0, -1)));

/** wrist3 -> base_mount, used to place the mount mesh. */
export const WRIST3_TO_MOUNT = tr(0, 0.1, 0)
  .multiply(rot(mq(-1, 1, 0, 0)))
  .multiply(tr(0, 0, 0.007));

/** Gripper base -> pinch point between the finger pads. */
export const PINCH_OFFSET = 0.145;

export const HOME_Q = [-1.5708, -1.5708, 1.5708, -1.5708, -1.5708, 0];

export interface ArmFrames {
  links: Matrix4[];  // world frame of each of the 6 moving links
  mount: Matrix4;
  gripper: Matrix4;  // Robotiq base frame
  pinch: Matrix4;
}

export function newFrames(): ArmFrames {
  return {
    links: ARM_LINKS.map(() => new Matrix4()),
    mount: new Matrix4(),
    gripper: new Matrix4(),
    pinch: new Matrix4(),
  };
}

const _m = new Matrix4();

export function forward(q: number[], out: ArmFrames): ArmFrames {
  let parent = BASE_FRAME;
  for (let i = 0; i < ARM_LINKS.length; i++) {
    const L = ARM_LINKS[i];
    out.links[i].multiplyMatrices(parent, L.offset).multiply(_m.makeRotationAxis(L.axis, q[i]));
    parent = out.links[i];
  }
  out.mount.multiplyMatrices(parent, WRIST3_TO_MOUNT);
  out.gripper.multiplyMatrices(parent, WRIST3_TO_GRIPPER);
  out.pinch.multiplyMatrices(out.gripper, _m.makeTranslation(0, 0, PINCH_OFFSET));
  return out;
}

// ── Inverse kinematics (damped least squares on the pinch frame) ────────────

const _frames = newFrames();
const _p = new Vector3();
const _o = new Vector3();
const _a = new Vector3();
const _v = new Vector3();
const _cols = [new Vector3(), new Vector3(), new Vector3()];
const _tcols = [new Vector3(), new Vector3(), new Vector3()];
const ROT_W = 0.35; // metres per radian when mixing position and orientation error

function solve6(A: number[][], b: number[]): number[] {
  const n = 6;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    [M[c], M[piv]] = [M[piv], M[c]];
    const d = M[c][c] || 1e-12;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / d;
      if (f === 0) continue;
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / (row[i] || 1e-12));
}

/**
 * Solve for joint angles that put the pinch point at `pos` with rotation `R`
 * (only the rotation part of R is used). Warm-starts from `q` and writes the
 * result back into it. Returns the remaining error (position in metres plus
 * orientation scaled by ROT_W), measured before the last update.
 */
export function solveIK(q: number[], pos: Vector3, R: Matrix4, iters = 30): number {
  R.extractBasis(_tcols[0], _tcols[1], _tcols[2]);
  let err = Infinity;
  for (let it = 0; it < iters; it++) {
    forward(q, _frames);
    _p.setFromMatrixPosition(_frames.pinch);
    _frames.pinch.extractBasis(_cols[0], _cols[1], _cols[2]);

    const e = [pos.x - _p.x, pos.y - _p.y, pos.z - _p.z, 0, 0, 0];
    for (let k = 0; k < 3; k++) {
      _v.crossVectors(_cols[k], _tcols[k]).multiplyScalar(0.5 * ROT_W);
      e[3] += _v.x; e[4] += _v.y; e[5] += _v.z;
    }
    // position error plus orientation error expressed in metres
    err = Math.hypot(e[0], e[1], e[2]) + Math.hypot(e[3], e[4], e[5]);
    if (err < 3e-4) break;

    // geometric Jacobian, 6 x 6, columns per joint
    const J: number[][] = [[], [], [], [], [], []];
    for (let i = 0; i < 6; i++) {
      const F = _frames.links[i];
      _o.setFromMatrixPosition(F);
      _a.copy(ARM_LINKS[i].axis).transformDirection(F);
      _v.subVectors(_p, _o);
      const lin = new Vector3().crossVectors(_a, _v);
      J[0][i] = lin.x; J[1][i] = lin.y; J[2][i] = lin.z;
      J[3][i] = _a.x * ROT_W; J[4][i] = _a.y * ROT_W; J[5][i] = _a.z * ROT_W;
    }
    const lambda2 = 0.0004;
    const A: number[][] = [];
    for (let r = 0; r < 6; r++) {
      A.push([]);
      for (let c = 0; c < 6; c++) {
        let s = r === c ? lambda2 : 0;
        for (let k = 0; k < 6; k++) s += J[r][k] * J[c][k];
        A[r].push(s);
      }
    }
    const x = solve6(A, e);
    for (let i = 0; i < 6; i++) {
      let dq = 0;
      for (let r = 0; r < 6; r++) dq += J[r][i] * x[r];
      dq = Math.max(-0.35, Math.min(0.35, dq));
      const L = ARM_LINKS[i];
      q[i] = Math.max(L.lo, Math.min(L.hi, q[i] + dq));
    }
  }
  return err;
}

/** Rotation for a top-down grasp whose fingers close along world direction yaw. */
export function topDownRotation(yaw: number, out = new Matrix4()): Matrix4 {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  // columns: x = (-s, c, 0), y = closing direction (c, s, 0), z = approach (0, 0, -1)
  return out.set(
    -s, c, 0, 0,
    c, s, 0, 0,
    0, 0, -1, 0,
    0, 0, 0, 1,
  );
}

// ── Robotiq 2F-85 four-bar linkage ──────────────────────────────────────────
// The MJCF closes the loop with an equality constraint, which a pure
// kinematic viewer has to solve itself. In free motion the finger pads stay
// parallel (follower = -spring_link), so the loop reduces to one unknown.

const DRIVER_POS = new Vector3(0, 0.0306011, 0.054904);
const COUPLER_OFF = new Vector3(0, 0.0315, -0.0041);
const SPRING_POS = new Vector3(0, 0.0132, 0.0609);
const FOLLOWER_OFF = new Vector3(0, 0.055, 0.0375);
const FOLLOWER_JOINT = new Vector3(0, -0.018, 0.0065);
const PAD_OFF = new Vector3(0, -0.0189, 0.01352);
const PAD_INNER_Y = -0.0066; // silicone face, in the pad frame

const rx = (v: Vector3, a: number) => v.clone().applyAxisAngle(X, a);

function followerOrigin(s: number) {
  // S + Rx(s) (L + j) - j, valid when follower = -s
  return SPRING_POS.clone().add(rx(FOLLOWER_OFF.clone().add(FOLLOWER_JOINT), s)).sub(FOLLOWER_JOINT);
}
function couplerJoint(a: number) {
  return DRIVER_POS.clone().add(rx(COUPLER_OFF, a));
}
// coupler-frame point that the follower origin is pinned to (from qpos0)
const PC = followerOrigin(0).sub(couplerJoint(0));
const PC_LEN = PC.length();

export interface FingerPose {
  driver: number;
  coupler: number;
  spring: number;
  follower: number;
  width: number; // gap between the silicone pads, metres
}

function solveFinger(a: number, sGuess: number): FingerPose {
  let s = sGuess;
  const g = (t: number) => followerOrigin(t).distanceTo(couplerJoint(a)) - PC_LEN;
  for (let i = 0; i < 30; i++) {
    const f = g(s);
    if (Math.abs(f) < 1e-9) break;
    const d = (g(s + 1e-6) - f) / 1e-6;
    if (Math.abs(d) < 1e-12) break;
    s -= f / d;
  }
  const v = rx(followerOrigin(s).sub(couplerJoint(a)), -a);
  const c = Math.atan2(v.z, v.y) - Math.atan2(PC.z, PC.y);
  const pad = SPRING_POS.clone()
    .add(rx(FOLLOWER_OFF.clone().add(FOLLOWER_JOINT), s))
    .sub(FOLLOWER_JOINT)
    .add(PAD_OFF);
  return { driver: a, coupler: c, spring: s, follower: -s, width: 2 * (pad.y + PAD_INNER_Y) };
}

const FINGER_TABLE: FingerPose[] = (() => {
  const out: FingerPose[] = [];
  let s = 0;
  for (let i = 0; i <= 80; i++) {
    const p = solveFinger((0.8 * i) / 80, s);
    s = p.spring;
    out.push(p);
  }
  return out;
})();

export const GRIPPER_MAX_WIDTH = FINGER_TABLE[0].width;

/** Linkage pose for a driver angle in [0, 0.8]. */
export function fingerPose(a: number): FingerPose {
  const t = (Math.max(0, Math.min(0.8, a)) / 0.8) * 80;
  const i = Math.min(79, Math.floor(t));
  const f = t - i;
  const A = FINGER_TABLE[i], B = FINGER_TABLE[i + 1];
  const mix = (x: number, y: number) => x + (y - x) * f;
  return {
    driver: mix(A.driver, B.driver),
    coupler: mix(A.coupler, B.coupler),
    spring: mix(A.spring, B.spring),
    follower: mix(A.follower, B.follower),
    width: mix(A.width, B.width),
  };
}

/** Driver angle that leaves a pad gap of `width`. */
export function driverForWidth(width: number): number {
  if (width >= FINGER_TABLE[0].width) return 0;
  for (let i = 1; i < FINGER_TABLE.length; i++) {
    const A = FINGER_TABLE[i - 1], B = FINGER_TABLE[i];
    if (B.width <= width) {
      const f = (A.width - width) / (A.width - B.width);
      return A.driver + (B.driver - A.driver) * f;
    }
  }
  return 0.8;
}

/** Local frames for one finger chain (right side), relative to the gripper base. */
export function fingerFrames(p: FingerPose, mirror: boolean) {
  const side = mirror ? rot(mq(0, 0, 0, 1)) : new Matrix4();
  const flip = (v: Vector3) => (mirror ? new Vector3(v.x, -v.y, v.z) : v);
  const driver = tr(flip(DRIVER_POS).x, flip(DRIVER_POS).y, flip(DRIVER_POS).z)
    .multiply(side).multiply(rotAxis(X, p.driver));
  const coupler = driver.clone().multiply(tr(COUPLER_OFF.x, COUPLER_OFF.y, COUPLER_OFF.z))
    .multiply(rotAxis(X, p.coupler));
  const spring = tr(flip(SPRING_POS).x, flip(SPRING_POS).y, flip(SPRING_POS).z)
    .multiply(side).multiply(rotAxis(X, p.spring));
  const follower = spring.clone()
    .multiply(tr(FOLLOWER_OFF.x, FOLLOWER_OFF.y, FOLLOWER_OFF.z))
    .multiply(tr(FOLLOWER_JOINT.x, FOLLOWER_JOINT.y, FOLLOWER_JOINT.z))
    .multiply(rotAxis(X, p.follower))
    .multiply(tr(-FOLLOWER_JOINT.x, -FOLLOWER_JOINT.y, -FOLLOWER_JOINT.z));
  const pad = follower.clone().multiply(tr(PAD_OFF.x, PAD_OFF.y, PAD_OFF.z));
  return { driver, coupler, spring, follower, pad };
}
