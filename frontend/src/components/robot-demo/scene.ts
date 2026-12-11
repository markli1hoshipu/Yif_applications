// Interactive UR5e + Robotiq 2F-85 pick-and-place demo.
// three.js renders the real Menagerie meshes, Rapier simulates the objects,
// and the arm follows top-down Cartesian paths through damped least-squares IK.
// Everything below `world` is in MuJoCo coordinates (Z up, metres).

import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import RAPIER from "@dimforge/rapier3d-compat";
import {
  newFrames, forward, solveIK, topDownRotation, fingerPose, fingerFrames,
  driverForWidth, GRIPPER_MAX_WIDTH, HOME_Q, BASE_FRAME,
} from "./kinematics";

export type PddlStatus = "pending" | "active" | "done" | "failed";
/** An object (or the table) with the colour used to tag it in the plan view. */
export interface PddlTerm { name: string; color: string | null }
/** `(pick obj)` or `(place obj at)`. */
export interface PddlAction { id: number; op: "pick" | "place"; args: PddlTerm[]; status: PddlStatus }
export interface PddlGoal { pred: "holding" | "on"; args: PddlTerm[] }
/** One goal, `(holding obj)` or `(on obj at)`, and the actions planned to reach it. */
export interface PddlGroup { id: number; user: boolean; goal: PddlGoal; actions: PddlAction[] }

export interface DemoOptions {
  modelUrl: string;
  dark?: boolean;
  reducedMotion?: boolean;
  /** Called the first time the visitor interacts with an object. */
  onInteract?: () => void;
  /** Called with the recent symbolic plans whenever one of them changes. */
  onPlan?: (plans: PddlGroup[]) => void;
  /** Called with the object the visitor picked and has not placed yet, or null. */
  onSelect?: (picked: PddlTerm | null) => void;
}

export interface DemoHandle {
  setActive(active: boolean): void;
  dispose(): void;
}

// ── Workspace (robot base at the origin, arm reaches toward +y) ─────────────
const WS = { xmin: -0.36, xmax: 0.36, ymin: 0.27, ymax: 0.64 };
const READY = new THREE.Vector3(0.0, 0.36, 0.30);
const MAX_STACK_CENTER = 0.3;
const SPEED = 0.55;      // m/s along transit paths
const SLOW = 0.22;       // m/s when approaching an object
const JOINT_VMAX = 3.2;  // rad/s joint speed cap
const FOLLOW_R = [0.24, 0.76] as const; // radial range the free gripper may hover in
const HOLD_MAX = 12;     // s without pointer activity before a held object is put down

type Kind = "box" | "cyl";
interface ObjSpec {
  name: string; // PDDL object name
  kind: Kind;
  size: [number, number, number]; // box: full x,y,z; cyl: radius, height, unused
  color: string;
  at: [number, number];
  yaw?: number;
  rough?: number;
  metal?: number;
}

const OBJECTS: ObjSpec[] = [
  { name: "red-cube", kind: "box", size: [0.05, 0.05, 0.05], color: "#e0583a", at: [-0.17, 0.40], yaw: 0.3 },
  { name: "orange-cube", kind: "box", size: [0.05, 0.05, 0.05], color: "#f0a830", at: [0.03, 0.34], yaw: -0.2 },
  { name: "blue-cube", kind: "box", size: [0.05, 0.05, 0.05], color: "#3f7fc4", at: [0.19, 0.47], yaw: 0.6 },
  { name: "green-cube", kind: "box", size: [0.042, 0.042, 0.042], color: "#5aa66b", at: [-0.03, 0.53], yaw: 0.1 },
  { name: "wood-bar", kind: "box", size: [0.036, 0.036, 0.1], color: "#d8bf98", at: [-0.29, 0.53], yaw: 0.9, rough: 0.7 },
  { name: "steel-can", kind: "cyl", size: [0.031, 0.095, 0], color: "#c8ccd2", at: [0.29, 0.33], rough: 0.28, metal: 0.85 },
  { name: "purple-can", kind: "cyl", size: [0.027, 0.07, 0], color: "#8c6cc0", at: [-0.27, 0.32] },
];

interface Obj {
  spec: ObjSpec;
  mesh: THREE.Mesh;
  mat: THREE.MeshPhysicalMaterial;
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  held: boolean;
  busy: boolean; // part of a queued or running task
}

interface Pose { pos: THREE.Vector3; yaw: number }

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const minJerk = (t: number) => t * t * t * (10 + t * (-15 + 6 * t));
const wrapPi = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
/** Equivalent angle mod `period` closest to `ref`. */
const nearestMod = (a: number, ref: number, period: number) =>
  a + Math.round((ref - a) / period) * period;
const naturalYaw = (x: number, y: number) => Math.atan2(y, x) - Math.PI / 2;

export async function createRobotDemo(canvas: HTMLCanvasElement, opts: DemoOptions): Promise<DemoHandle> {
  await RAPIER.init();

  // ── Renderer, scene, camera ──────────────────────────────────────────────
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap; // soft by default since r180
  renderer.setClearColor(0x000000, 0);

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = envTex;
  scene.environmentIntensity = 0.55;

  // camera framing, given in MuJoCo coordinates and converted to three.js (x, z, -y)
  const mj = (x: number, y: number, z: number) => new THREE.Vector3(x, z, -y);
  const camera = new THREE.PerspectiveCamera(28, 1, 0.05, 20);
  const camTarget = mj(0.02, 0.26, 0.24);
  // orbit state around camTarget: azimuth in the MuJoCo xy plane, elevation above it
  const AZ0 = Math.atan2(1.0, 0.7), EL0 = Math.atan2(0.62, Math.hypot(0.7, 1.0));
  const EL_MIN = 0.06, EL_MAX = 1.45;
  const view = { az: AZ0, el: EL0, zoom: 1, vAz: 0, vEl: 0, reset: false };
  const CAM_DIST = 2.35;
  let camDist = CAM_DIST;

  const world = new THREE.Group();
  world.rotation.x = -Math.PI / 2; // MuJoCo Z-up -> three Y-up
  scene.add(world);

  const sun = new THREE.DirectionalLight(0xffffff, 2.4);
  sun.position.set(-0.5, 1.6, 0.9);
  sun.target.position.set(0, 0, -0.4);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  const sc = sun.shadow.camera;
  sc.left = -0.75; sc.right = 0.75; sc.top = 0.75; sc.bottom = -0.75; sc.near = 0.3; sc.far = 4;
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.015;
  scene.add(sun, sun.target);
  scene.add(new THREE.HemisphereLight(0xffffff, opts.dark ? 0x202020 : 0xd8d4cc, 0.55));

  // ── Ground: shadow catcher + a faint grid that fades out ────────────────
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(4, 4),
    new THREE.ShadowMaterial({ opacity: opts.dark ? 0.45 : 0.2 }),
  );
  ground.receiveShadow = true;
  world.add(ground);

  const grid = new THREE.Mesh(
    new THREE.CircleGeometry(0.95, 96),
    new THREE.MeshBasicMaterial({ map: gridTexture(opts.dark), transparent: true, depthWrite: false }),
  );
  grid.position.set(0, 0.32, 0.0005);
  world.add(grid);

  const wsOutline = workspaceOutline(opts.dark);
  world.add(wsOutline);

  // ── Robot ────────────────────────────────────────────────────────────────
  const gltf = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).loadAsync(opts.modelUrl);
  const parts = new Map<string, THREE.Mesh[]>();
  gltf.scene.updateMatrixWorld(true);
  const meshes: THREE.Mesh[] = [];
  gltf.scene.traverse((o) => { if (o instanceof THREE.Mesh) meshes.push(o); });
  for (const o of meshes) {
    // gltfpack -kn keeps the named node and hangs the (quantised) mesh under it
    const name = o.name.includes("__") ? o.name : o.parent?.name ?? "";
    if (!name.includes("__")) continue;
    o.userData.local = o.matrixWorld.clone(); // includes the dequantisation transform
    const [part, matName] = name.split("__");
    o.material = robotMaterial(matName);
    o.castShadow = true;
    o.receiveShadow = true;
    const list = parts.get(part) ?? [];
    list.push(o);
    parts.set(part, list);
  }

  const linkGroup = (meshPart: string | string[], clone = false) => {
    const g = new THREE.Group();
    g.matrixAutoUpdate = false;
    for (const name of Array.isArray(meshPart) ? meshPart : [meshPart]) {
      for (const m of parts.get(name) ?? []) {
        const mesh = clone ? m.clone() : m;
        mesh.matrixAutoUpdate = false;
        mesh.matrix.copy(m.userData.local as THREE.Matrix4);
        g.add(mesh);
      }
    }
    world.add(g);
    return g;
  };

  const baseG = linkGroup("base");
  const armG = ["shoulder", "upperarm", "forearm", "wrist1", "wrist2", "wrist3"].map((n) => linkGroup(n));
  const mountG = linkGroup("g_mount");
  const gripperG = linkGroup("g_base");
  const fingers = [false, true].map((mirror) => ({
    mirror,
    driver: linkGroup("g_driver", mirror),
    coupler: linkGroup("g_coupler", mirror),
    spring: linkGroup("g_spring", mirror),
    follower: linkGroup("g_follower", mirror),
    pad: linkGroup(["g_pad", "g_silicone"], mirror),
  }));
  baseG.matrix.copy(BASE_FRAME);

  const frames = newFrames();
  const q = HOME_Q.slice();     // joints actually shown
  const qIK = HOME_Q.slice();   // IK warm start / target joints
  let grip = 0;                 // driver angle shown
  let gripTarget = 0;

  const applyRobot = () => {
    forward(q, frames);
    for (let i = 0; i < 6; i++) armG[i].matrix.copy(frames.links[i]);
    mountG.matrix.copy(frames.mount);
    gripperG.matrix.copy(frames.gripper);
    const fp = fingerPose(grip);
    for (const f of fingers) {
      const fr = fingerFrames(fp, f.mirror);
      f.driver.matrix.multiplyMatrices(frames.gripper, fr.driver);
      f.coupler.matrix.multiplyMatrices(frames.gripper, fr.coupler);
      f.spring.matrix.multiplyMatrices(frames.gripper, fr.spring);
      f.follower.matrix.multiplyMatrices(frames.gripper, fr.follower);
      f.pad.matrix.multiplyMatrices(frames.gripper, fr.pad);
    }
  };

  // ── Physics ──────────────────────────────────────────────────────────────
  const physics = new RAPIER.World({ x: 0, y: 0, z: -9.81 });
  physics.timestep = 1 / 120;
  const fixed = (desc: RAPIER.ColliderDesc, x: number, y: number, z: number) => {
    const b = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(x, y, z));
    physics.createCollider(desc.setFriction(0.9), b);
  };
  fixed(RAPIER.ColliderDesc.cuboid(2, 2, 0.05), 0, 0, -0.05);
  // invisible fence a little outside the workspace, plus the robot base
  const fx = (WS.xmax - WS.xmin) / 2 + 0.07, fy = (WS.ymax - WS.ymin) / 2 + 0.07;
  const fcx = (WS.xmax + WS.xmin) / 2, fcy = (WS.ymax + WS.ymin) / 2;
  fixed(RAPIER.ColliderDesc.cuboid(0.01, fy, 0.3), fcx - fx, fcy, 0.3);
  fixed(RAPIER.ColliderDesc.cuboid(0.01, fy, 0.3), fcx + fx, fcy, 0.3);
  fixed(RAPIER.ColliderDesc.cuboid(fx, 0.01, 0.3), fcx, fcy - fy, 0.3);
  fixed(RAPIER.ColliderDesc.cuboid(fx, 0.01, 0.3), fcx, fcy + fy, 0.3);
  fixed(RAPIER.ColliderDesc.cylinder(0.09, 0.08).setRotation(quatX90()), 0, 0, 0.09);

  const objects: Obj[] = OBJECTS.map((spec) => {
    const mat = new THREE.MeshPhysicalMaterial({
      color: spec.color,
      roughness: spec.rough ?? 0.42,
      metalness: spec.metal ?? 0.0,
      clearcoat: spec.metal ? 0 : 0.35,
      clearcoatRoughness: 0.35,
      emissive: new THREE.Color(spec.color),
      emissiveIntensity: 0,
    });
    let geo: THREE.BufferGeometry;
    let col: RAPIER.ColliderDesc;
    let rest: THREE.Quaternion;
    let z: number;
    if (spec.kind === "box") {
      const [sx, sy, sz] = spec.size;
      geo = new RoundedBoxGeometry(sx, sy, sz, 3, Math.min(sx, sy, sz) * 0.09);
      col = RAPIER.ColliderDesc.cuboid(sx / 2, sy / 2, sz / 2);
      rest = new THREE.Quaternion();
      z = sz / 2;
    } else {
      const [r, h] = spec.size;
      geo = new THREE.CylinderGeometry(r, r, h, 40);
      col = RAPIER.ColliderDesc.cylinder(h / 2, r);
      rest = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);
      z = h / 2;
    }
    const yawQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), spec.yaw ?? 0);
    const q0 = yawQ.multiply(rest);
    const body = physics.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(spec.at[0], spec.at[1], z + 0.001)
        .setRotation({ x: q0.x, y: q0.y, z: q0.z, w: q0.w })
        .setCcdEnabled(true)
        .setLinearDamping(0.05)
        .setAngularDamping(0.3),
    );
    const collider = physics.createCollider(col.setFriction(0.85).setRestitution(0.02).setDensity(500), body);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    world.add(mesh);
    return { spec, mesh, mat, body, collider, held: false, busy: false };
  });

  const syncObjects = () => {
    for (const o of objects) {
      const t = o.body.translation(), r = o.body.rotation();
      o.mesh.position.set(t.x, t.y, t.z);
      o.mesh.quaternion.set(r.x, r.y, r.z, r.w);
    }
  };

  // geometry helpers on current physics state
  const objMatrix = (o: Obj, out = new THREE.Matrix4()) => {
    const t = o.body.translation(), r = o.body.rotation();
    return out.compose(new THREE.Vector3(t.x, t.y, t.z), new THREE.Quaternion(r.x, r.y, r.z, r.w), new THREE.Vector3(1, 1, 1));
  };
  /** Half extent along world Z for an object with world rotation matrix M. */
  const halfZ = (o: Obj, M: THREE.Matrix4) => {
    const e = M.elements;
    if (o.spec.kind === "box") {
      const [sx, sy, sz] = o.spec.size;
      return Math.abs(e[2]) * sx / 2 + Math.abs(e[6]) * sy / 2 + Math.abs(e[10]) * sz / 2;
    }
    const [r, h] = o.spec.size;
    const az = Math.abs(e[6]); // local y (cylinder axis) . world z
    return az * h / 2 + r * Math.sqrt(Math.max(0, 1 - az * az));
  };
  const topZ = (o: Obj) => {
    const M = objMatrix(o);
    return M.elements[14] + halfZ(o, M);
  };
  const hasSomethingOnTop = (o: Obj) => {
    const p = o.body.translation();
    const top = topZ(o);
    return objects.some((u) => {
      if (u === o) return false;
      const t = u.body.translation();
      return Math.hypot(t.x - p.x, t.y - p.y) < 0.05 && t.z > top - 0.01;
    });
  };

  // ── Grasp and place planning ────────────────────────────────────────────
  interface Grasp { pinch: THREE.Vector3; yaw: number; width: number }

  const planGrasp = (o: Obj, refYaw: number): Grasp | null => {
    const M = objMatrix(o);
    const e = M.elements;
    const p = new THREE.Vector3(e[12], e[13], e[14]);
    const hz = halfZ(o, M);
    const nat = naturalYaw(p.x, p.y);
    let yaw = nat;
    let width: number;
    if (o.spec.kind === "box") {
      const axes = [0, 1, 2].map((k) => new THREE.Vector3(e[k * 4], e[k * 4 + 1], e[k * 4 + 2]));
      const up = axes.reduce((best, a, k) => (Math.abs(a.z) > Math.abs(axes[best].z) ? k : best), 0);
      let best: { yaw: number; width: number; cost: number } | null = null;
      for (let k = 0; k < 3; k++) {
        if (k === up) continue;
        const w = o.spec.size[k];
        if (w > GRIPPER_MAX_WIDTH - 0.012) continue;
        const y = nearestMod(Math.atan2(axes[k].y, axes[k].x), refYaw, Math.PI);
        const cost = Math.abs(wrapPi(2 * (y - nat))) + w * 4;
        if (!best || cost < best.cost) best = { yaw: y, width: w, cost };
      }
      if (!best) return null;
      yaw = best.yaw;
      width = best.width;
    } else {
      const [r] = o.spec.size;
      const ax = new THREE.Vector3(e[4], e[5], e[6]);
      width = 2 * r;
      if (Math.abs(ax.z) < 0.75) yaw = Math.atan2(ax.y, ax.x) + Math.PI / 2; // lying: close across it
      yaw = nearestMod(yaw, refYaw, Math.PI);
    }
    const height = 2 * hz;
    const depth = clamp(height - 0.012, 0.008, 0.03);
    const pinchZ = Math.max(p.z + hz - depth, 0.011);
    return { pinch: new THREE.Vector3(p.x, p.y, pinchZ), yaw, width };
  };

  const castDown = (o: Obj, center: THREE.Vector3, rotQ: THREE.Quaternion) => {
    const hit = physics.castShape(
      { x: center.x, y: center.y, z: 0.7 },
      { x: rotQ.x, y: rotQ.y, z: rotQ.z, w: rotQ.w },
      { x: 0, y: 0, z: -1 },
      o.collider.shape,
      0.001,
      0.7,
      true,
      undefined, undefined, o.collider, o.body,
    );
    return hit ? 0.7 - hit.time_of_impact : null;
  };

  // ── Symbolic state for the plan view ────────────────────────────────────
  /** Object resting at (x, y) with its bottom at `bottomZ`, or null for the table. */
  const supportUnder = (x: number, y: number, bottomZ: number, except: Obj): Obj | null => {
    if (bottomZ < 0.012) return null;
    let best: Obj | null = null;
    let bestD = 0.02;
    for (const u of objects) {
      if (u === except || u.held) continue;
      const t = u.body.translation();
      if (Math.hypot(t.x - x, t.y - y) > 0.06) continue;
      const d = Math.abs(topZ(u) - bottomZ);
      if (d < bestD) { best = u; bestD = d; }
    }
    return best;
  };
  const supportOf = (o: Obj) => {
    const M = objMatrix(o);
    const e = M.elements;
    return supportUnder(e[12], e[13], e[14] - halfZ(o, M), o);
  };
  /** Objects stacked above `o`, highest first. */
  const blockersOf = (o: Obj) => {
    const p = o.body.translation();
    const top = topZ(o);
    return objects
      .filter((u) => {
        if (u === o || u.held) return false;
        const t = u.body.translation();
        return Math.hypot(t.x - p.x, t.y - p.y) < 0.05 && t.z > top - 0.01;
      })
      .sort((a, b) => b.body.translation().z - a.body.translation().z);
  };
  /** Highest object in the column `u` belongs to, ignoring `except`. */
  const columnTop = (u: Obj, except: Obj) => {
    const t = u.body.translation();
    let best = u;
    for (const v of objects) {
      if (v === except || v.held) continue;
      const s = v.body.translation();
      if (Math.hypot(s.x - t.x, s.y - t.y) < 0.05 && s.z > best.body.translation().z) best = v;
    }
    return best;
  };

  const TABLE: PddlTerm = { name: "table", color: null };
  const term = (o: Obj | null): PddlTerm => (o ? { name: o.spec.name, color: o.spec.color } : TABLE);
  let planLog: PddlGroup[] = [];
  let planSeq = 0;
  let actSeq = 0;
  const emitPlan = () => {
    if (disposed || !opts.onPlan) return;
    opts.onPlan(planLog.map((g) => ({
      ...g,
      goal: { pred: g.goal.pred, args: g.goal.args.slice() },
      actions: g.actions.map((a) => ({ ...a, args: a.args.slice() })),
    })));
  };

  // ── Motion primitives (promises resolved by the frame loop) ─────────────
  const cmd: Pose = { pos: new THREE.Vector3(), yaw: 0 };
  type Motion = { from: Pose; to: Pose; t: number; T: number; cyl: boolean; done: () => void };
  let motion: Motion | null = null;
  let gripMotion: { from: number; to: number; t: number; T: number; done: () => void } | null = null;
  // between tasks the gripper is free: it follows the pointer, or sways near READY
  let free = false;
  let idleTimer: { t: number; T: number; done: () => void } | null = null;
  const freeVel = new THREE.Vector3();
  let disposed = false;

  const moveTo = (pos: THREE.Vector3, yaw: number, speed = SPEED, cyl = true) =>
    new Promise<void>((done) => {
      free = false;
      const from = { pos: cmd.pos.clone(), yaw: cmd.yaw };
      const to = { pos: pos.clone(), yaw };
      const dist = from.pos.distanceTo(to.pos) + Math.abs(yaw - from.yaw) * 0.12;
      motion = { from, to, t: 0, T: Math.max(0.3, dist / speed), cyl, done };
    });
  const gripTo = (a: number, T = 0.35) =>
    new Promise<void>((done) => { gripMotion = { from: gripTarget, to: a, t: 0, T, done }; });
  const wait = (s: number) => new Promise<void>((done) => {
    free = false;
    motion = { from: { pos: cmd.pos.clone(), yaw: cmd.yaw }, to: { pos: cmd.pos.clone(), yaw: cmd.yaw }, t: 0, T: s, cyl: false, done };
  });
  /** Let the gripper roam freely for `s` seconds. */
  const idle = (s: number) => new Promise<void>((done) => {
    if (!free) freeVel.set(0, 0, 0);
    free = true;
    motion = null;
    idleTimer = { t: 0, T: s, done };
  });

  const stepMotion = (dt: number) => {
    if (motion) {
      const m = motion;
      m.t += dt;
      const s = minJerk(clamp(m.t / m.T, 0, 1));
      if (m.cyl) {
        // interpolate in cylindrical coordinates so transits stay clear of the base
        const r0 = Math.hypot(m.from.pos.x, m.from.pos.y), r1 = Math.hypot(m.to.pos.x, m.to.pos.y);
        const a0 = Math.atan2(m.from.pos.y, m.from.pos.x);
        const a1 = a0 + wrapPi(Math.atan2(m.to.pos.y, m.to.pos.x) - a0);
        const r = r0 + (r1 - r0) * s, a = a0 + (a1 - a0) * s;
        cmd.pos.set(r * Math.cos(a), r * Math.sin(a), m.from.pos.z + (m.to.pos.z - m.from.pos.z) * s);
      } else {
        cmd.pos.lerpVectors(m.from.pos, m.to.pos, s);
      }
      cmd.yaw = m.from.yaw + (m.to.yaw - m.from.yaw) * s;
      if (m.t >= m.T) { motion = null; m.done(); }
    } else if (free) {
      stepFree(dt);
      const it = idleTimer;
      if (it) {
        it.t += dt;
        if (it.t >= it.T) { idleTimer = null; it.done(); }
      }
    }
    if (gripMotion) {
      const g = gripMotion;
      g.t += dt;
      gripTarget = g.from + (g.to - g.from) * minJerk(clamp(g.t / g.T, 0, 1));
      if (g.t >= g.T) { gripMotion = null; g.done(); }
    }
  };

  const _R = new THREE.Matrix4();
  const trackIK = (dt: number) => {
    solveIK(qIK, cmd.pos, topDownRotation(cmd.yaw, _R), 12);
    const lim = JOINT_VMAX * dt;
    for (let i = 0; i < 6; i++) q[i] += clamp(qIK[i] - q[i], -lim, lim);
    grip += clamp(gripTarget - grip, -2.5 * dt, 2.5 * dt);
  };

  // ── Free gripper: follow the pointer ────────────────────────────────────
  const goal = READY.clone();
  const _acc = new THREE.Vector3();
  let hoverZ = 0.2;

  const clampReach = (p: THREE.Vector3) => {
    let a = Math.atan2(p.y, p.x);
    // stay in front of the base, wrapping a little around its sides
    if (a < -0.4 && a > -Math.PI + 0.4) a = a > -Math.PI / 2 ? -0.4 : -Math.PI + 0.4;
    const r = clamp(Math.hypot(p.x, p.y), FOLLOW_R[0], FOLLOW_R[1]);
    p.x = r * Math.cos(a);
    p.y = r * Math.sin(a);
  };

  const updateGoal = () => {
    // travel height: clear of every object, plus whatever the gripper is carrying
    const safeZ = held
      ? clamp(highestTop(held.o) + held.below + 0.05, 0.2, 0.42)
      : clamp(highestTop() + 0.09, 0.17, 0.32);
    hoverZ = safeZ > hoverZ ? safeZ : hoverZ + (safeZ - hoverZ) * 0.05; // rise at once, settle slowly
    if (orbit?.moved) return; // keep still while the view turns
    if (pointerInside && clock - lastPointerMove < 6 && (ghost.visible || aimOk)) {
      // hover over the spot under the cursor: where a carried object would land, else what it points at
      if (ghost.visible) goal.set(ghost.position.x, ghost.position.y, hoverZ);
      else goal.set(aim.x, aim.y, hoverZ);
    } else {
      goal.set(
        READY.x + 0.05 * Math.sin(clock * 0.42),
        READY.y + 0.03 * Math.sin(clock * 0.67 + 1),
        Math.max(hoverZ, READY.z + 0.02 * Math.sin(clock * 0.53 + 2)),
      );
    }
    clampReach(goal);
  };

  const stepFree = (dt: number) => {
    updateGoal();
    // critically damped spring toward the goal, with a speed cap
    const w = 7;
    _acc.subVectors(goal, cmd.pos).multiplyScalar(w * w).addScaledVector(freeVel, -2 * w);
    freeVel.addScaledVector(_acc, dt);
    if (freeVel.lengthSq() > 1.2) freeVel.setLength(Math.sqrt(1.2));
    cmd.pos.addScaledVector(freeVel, dt);
    const r = Math.hypot(cmd.pos.x, cmd.pos.y);
    if (r < FOLLOW_R[0]) {
      const s = FOLLOW_R[0] / Math.max(r, 1e-4);
      cmd.pos.x *= s;
      cmd.pos.y *= s;
    }
    const yawGoal = nearestMod(naturalYaw(cmd.pos.x, cmd.pos.y), cmd.yaw, Math.PI);
    cmd.yaw += (yawGoal - cmd.yaw) * (1 - Math.exp(-8 * dt));
  };

  // ── Holding objects ─────────────────────────────────────────────────────
  /** `below`: how far the object hangs below the pinch point. */
  let held: { o: Obj; offset: THREE.Matrix4; below: number } | null = null;
  const _pinch = new THREE.Matrix4();
  const _objM = new THREE.Matrix4();
  const _p = new THREE.Vector3(), _qt = new THREE.Quaternion(), _s = new THREE.Vector3();

  const attach = (o: Obj) => {
    forward(q, frames);
    const M = objMatrix(o);
    held = {
      o,
      offset: _pinch.copy(frames.pinch).invert().multiply(M).clone(),
      below: frames.pinch.elements[14] - (M.elements[14] - halfZ(o, M)),
    };
    o.held = true;
    o.body.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
  };
  const detach = () => {
    if (!held) return;
    const o = held.o;
    o.body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
    o.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    o.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    o.held = false;
    held = null;
  };
  const driveHeld = () => {
    if (!held) return;
    forward(q, frames);
    _objM.multiplyMatrices(frames.pinch, held.offset).decompose(_p, _qt, _s);
    held.o.body.setNextKinematicTranslation({ x: _p.x, y: _p.y, z: _p.z });
    held.o.body.setNextKinematicRotation({ x: _qt.x, y: _qt.y, z: _qt.z, w: _qt.w });
  };

  // ── Tasks ───────────────────────────────────────────────────────────────
  /** Where an object goes: onto `onto` (wherever it is by then), else at `xy`, else a free spot nearby. */
  interface Dest { xy: THREE.Vector2 | null; onto: Obj | null }
  interface Step {
    o: Obj;
    /** Null for a visitor's pick until they click where the object goes. */
    dest: Dest | null;
    /** Where the object was picked from, to put it back if the visitor changes their mind. */
    from?: Dest;
    pick: PddlAction;
    place: PddlAction | null;
  }
  interface Task {
    o: Obj;
    dest: Dest | null;
    user: boolean;
    group?: PddlGroup;
    steps?: Step[];
    /** True while the arm is on its way to an object, when the task can still be dropped cleanly. */
    cancellable?: boolean;
    cancelled?: boolean;
  }
  const queue: Task[] = [];
  let current: Task | null = null;
  /** The visitor's pick that still waits for a place click. */
  let sel: Task | null = null;
  let lastUser = -1e9;
  let clock = 0;

  const action = (op: "pick" | "place", ...args: (Obj | null)[]): PddlAction =>
    ({ id: ++actSeq, op, args: args.map(term), status: "pending" });
  const goalOf = (task: Task): PddlGoal => task.dest
    ? { pred: "on", args: [term(task.o), term(task.dest.onto)] }
    : { pred: "holding", args: [term(task.o)] };
  /** A group no queued or running task still works on. */
  const finished = (g: PddlGroup) => current?.group !== g && !queue.some((t) => t.group === g);

  /** Blocksworld-style plan: clear whatever sits on the object, pick it, and place it once a destination is known. */
  const plan = (task: Task) => {
    const chain: { o: Obj; dest: Dest | null }[] = [
      ...blockersOf(task.o).map((b) => ({ o: b, dest: { xy: null, onto: null } })),
      { o: task.o, dest: task.dest },
    ];
    task.steps = chain.map((c) => ({
      ...c,
      pick: action("pick", c.o),
      place: c.dest ? action("place", c.o, c.dest.onto) : null,
    }));
    const actions = task.steps.flatMap((s) => (s.place ? [s.pick, s.place] : [s.pick]));
    if (task.group) {
      task.group.actions = actions;
      task.group.goal = goalOf(task);
    } else {
      task.group = { id: ++planSeq, user: task.user, goal: goalOf(task), actions };
      if (planLog.length >= 4) {
        const i = planLog.findIndex(finished);
        planLog.splice(i >= 0 ? i : 0, 1);
      }
      planLog.push(task.group);
    }
    emitPlan();
  };
  const dropPlan = (task: Task) => {
    planLog = planLog.filter((g) => g !== task.group);
    emitPlan();
  };

  const setSel = (task: Task | null) => {
    if (sel === task) return;
    sel = task;
    opts.onSelect?.(task ? term(task.o) : null);
  };

  /** The destination of a picked object is known: add the place action. */
  const setDest = (task: Task, dest: Dest) => {
    task.dest = dest;
    if (sel === task) setSel(null);
    const s = task.steps?.[task.steps.length - 1];
    if (s && s.o === task.o && !s.place) {
      s.dest = dest;
      s.place = action("place", task.o, dest.onto);
      task.group!.actions.push(s.place);
    }
    task.group!.goal = goalOf(task);
    emitPlan();
    if (task.user && dest.xy) {
      markerAt.copy(dest.xy);
      markerTask = task;
    }
  };
  /** Put a picked object back where it came from. */
  const putBack = (task: Task) => {
    const s = task.steps?.[task.steps.length - 1];
    setDest(task, s?.from ?? { xy: null, onto: null });
  };

  const highestTop = (except?: Obj) =>
    objects.reduce((m, u) => (u === except || u.held ? m : Math.max(m, topZ(u))), 0);

  const pickUp = async (s: Step, task: Task): Promise<Grasp | null> => {
    if (task.cancelled) return null;
    const { o } = s;
    s.pick.status = "active";
    emitPlan();
    const g0 = planGrasp(o, cmd.yaw);
    if (!g0) return null;
    const clearZ = clamp(highestTop(o) + 0.12, 0.2, 0.36);
    // auto tasks give way to the cursor only until the arm is over the object;
    // the visitor can call off their own pick until the fingers close
    task.cancellable = true;
    await moveTo(new THREE.Vector3(g0.pinch.x, g0.pinch.y, Math.max(clearZ, g0.pinch.z + 0.1)), g0.yaw);
    if (!task.user) task.cancellable = false;
    if (task.cancelled) { task.cancellable = false; return null; }
    const p = o.body.translation();
    s.from = { xy: new THREE.Vector2(p.x, p.y), onto: supportOf(o) };
    void gripTo(driverForWidth(Math.min(GRIPPER_MAX_WIDTH, g0.width + 0.03)), 0.3);
    // re-plan from the latest physics state right before descending
    const g = planGrasp(o, cmd.yaw) ?? g0;
    await moveTo(new THREE.Vector3(g.pinch.x, g.pinch.y, g.pinch.z + 0.07), g.yaw, SLOW, false);
    if (!task.cancelled) await moveTo(g.pinch, g.yaw, SLOW * 0.7, false);
    task.cancellable = false;
    if (task.cancelled) {
      await moveTo(new THREE.Vector3(cmd.pos.x, cmd.pos.y, Math.max(clearZ, g.pinch.z + 0.1)), cmd.yaw, SLOW * 1.4, false);
      return null;
    }
    await gripTo(driverForWidth(g.width - 0.003), 0.32);
    attach(o);
    s.pick.status = "done";
    emitPlan();
    await wait(0.08);
    const liftZ = clamp(highestTop(o) + held!.below + 0.05, 0.2, 0.42);
    await moveTo(new THREE.Vector3(cmd.pos.x, cmd.pos.y, liftZ), g.yaw, SLOW * 1.6, false);
    return g;
  };

  const putDown = async (s: Step, task: Task, g: Grasp) => {
    const { o } = s;
    const d = s.dest!, act = s.place!;
    const marked = task === markerTask && o === task.o;
    act.status = "active";
    emitPlan();

    // resolve the destination now: a stacking goal follows the object it names
    const dest = new THREE.Vector2(cmd.pos.x, cmd.pos.y);
    if (d.onto && !d.onto.held) {
      const t = d.onto.body.translation();
      dest.set(t.x, t.y);
    } else if (d.xy) {
      dest.copy(d.xy);
    } else {
      const spot = freeSpotNear(o, cmd.pos.x, cmd.pos.y);
      if (spot) dest.copy(spot);
    }

    // where will it land? keep the wrist-to-base relation while carrying
    const placeYaw = cmd.yaw + wrapPi(Math.atan2(dest.y, dest.x) - Math.atan2(cmd.pos.y, cmd.pos.x));
    const Rp = topDownRotation(placeYaw);
    const off = held!.offset;
    const objRot = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().multiplyMatrices(Rp, off));
    const c = new THREE.Vector3().setFromMatrixPosition(off).applyMatrix4(new THREE.Matrix4().extractRotation(Rp));
    const centerXY = new THREE.Vector3(dest.x, dest.y, 0);
    let centerZ = castDown(o, centerXY, objRot) ?? halfZ(o, objMatrix(o));
    if (centerZ > MAX_STACK_CENTER) {
      // tower too tall to reach over: put it down next to it instead
      const spot = freeSpotNear(o, dest.x, dest.y);
      if (spot) {
        centerXY.set(spot.x, spot.y, 0);
        centerZ = castDown(o, centerXY, objRot) ?? centerZ;
      }
    }
    if (marked) markerAt.set(centerXY.x, centerXY.y);
    const rotM = new THREE.Matrix4().makeRotationFromQuaternion(objRot);
    act.args[1] = term(supportUnder(centerXY.x, centerXY.y, centerZ - halfZ(o, rotM), o));
    emitPlan();
    const place = new THREE.Vector3(centerXY.x - c.x, centerXY.y - c.y, centerZ - c.z + 0.004);
    const carryZ = clamp(Math.max(highestTop(o), centerZ) + held!.below + 0.05, 0.2, 0.42);

    if (cmd.pos.z < carryZ) await moveTo(new THREE.Vector3(cmd.pos.x, cmd.pos.y, carryZ), cmd.yaw, SLOW * 1.6, false);
    await moveTo(new THREE.Vector3(place.x, place.y, carryZ), placeYaw);
    await moveTo(new THREE.Vector3(place.x, place.y, place.z + 0.05), placeYaw, SLOW, false);
    await moveTo(place, placeYaw, SLOW * 0.6, false);
    detach();
    act.status = "done";
    emitPlan();
    await gripTo(driverForWidth(Math.min(GRIPPER_MAX_WIDTH, g.width + 0.025)), 0.25);
    await moveTo(new THREE.Vector3(place.x, place.y, Math.max(place.z + 0.1, 0.18)), placeYaw, SLOW * 1.4, false);
  };

  const runStep = async (s: Step, task: Task): Promise<boolean> => {
    const g = await pickUp(s, task);
    if (!g) return false;
    if (!s.dest && task.cancelled) putBack(task); // the cancel came after the gripper had closed
    // a visitor's pick: carry it under the cursor until they click where it goes
    const t0 = clock;
    while (!s.dest) {
      if (disposed) return false;
      await idle(0.1);
      if (!s.dest && clock - t0 > HOLD_MAX && clock - lastPointerMove > HOLD_MAX) putBack(task);
    }
    await putDown(s, task, g);
    return true;
  };

  const isFree = (o: Obj, x: number, y: number) =>
    objects.every((u) => {
      if (u === o || u.held) return true;
      const t = u.body.translation();
      return Math.hypot(t.x - x, t.y - y) > 0.11;
    });
  const randomSpot = () => new THREE.Vector2(
    WS.xmin + 0.04 + Math.random() * (WS.xmax - WS.xmin - 0.08),
    WS.ymin + 0.03 + Math.random() * (WS.ymax - WS.ymin - 0.06),
  );
  const freeSpot = (o: Obj): THREE.Vector2 | null => {
    for (let i = 0; i < 40; i++) {
      const p = randomSpot();
      if (isFree(o, p.x, p.y)) return p;
    }
    return null;
  };
  /** The closest clear spot to (x, y) among a few random tries. */
  const freeSpotNear = (o: Obj, x: number, y: number): THREE.Vector2 | null => {
    let best: THREE.Vector2 | null = null;
    let bestD = Infinity;
    for (let i = 0; i < 80; i++) {
      const p = randomSpot();
      const d = Math.hypot(p.x - x, p.y - y);
      if (d < bestD && isFree(o, p.x, p.y)) { best = p; bestD = d; }
    }
    return best;
  };

  const inWorkspace = (x: number, y: number, m = 0) =>
    x > WS.xmin - m && x < WS.xmax + m && y > WS.ymin - m && y < WS.ymax + m;

  let lastMoved: Obj | null = null;
  const autoTask = (): Task | null => {
    const candidates = objects.filter((o) => {
      const t = o.body.translation();
      return !o.busy && o !== lastMoved && !hasSomethingOnTop(o) && inWorkspace(t.x, t.y, 0.06);
    });
    if (!candidates.length) return null;
    const stackCount = (o: Obj) => {
      const t = o.body.translation();
      return objects.filter((u) => {
        const s = u.body.translation();
        return Math.hypot(s.x - t.x, s.y - t.y) < 0.05;
      }).length;
    };
    const tall = candidates.find((o) => stackCount(o) >= 3 && o.body.translation().z > 0.06);
    if (tall) {
      const spot = freeSpot(tall);
      if (spot) return { o: tall, dest: { xy: spot, onto: null }, user: false };
    }
    const flatTop = (o: Obj) => {
      if (o.spec.kind === "cyl" && Math.abs(objMatrix(o).elements[6]) < 0.9) return false;
      if (o.spec.kind === "box" && o.spec.size[2] > 0.06) return false;
      return topZ(o) < MAX_STACK_CENTER - 0.08;
    };
    const shuffled = candidates.slice().sort(() => Math.random() - 0.5);
    if (Math.random() < 0.6) {
      for (const a of shuffled) {
        if (a.spec.kind === "box" && a.spec.size[2] > 0.06) continue;
        const b = shuffled.find((u) => u !== a && flatTop(u) && u.body.translation().z < 0.08);
        if (b) return { o: a, dest: { xy: null, onto: b }, user: false };
      }
    }
    const a = shuffled[0];
    const spot = freeSpot(a);
    return spot ? { o: a, dest: { xy: spot, onto: null }, user: false } : null;
  };

  const execute = async (task: Task) => {
    plan(task); // re-plan from the current state; the scene may have changed while queued
    const steps = task.steps!;
    for (const s of steps) s.o.busy = true;
    current = task;
    try {
      for (const s of steps) {
        if (await runStep(s, task)) continue;
        const g = task.group!;
        if (task.cancelled) {
          // dropped on the way: forget the actions that never ran
          g.actions = g.actions.filter((a) => a.status === "done");
          if (g.actions.length) emitPlan();
          else dropPlan(task);
        } else {
          for (const a of g.actions) if (a.status !== "done") a.status = "failed";
          emitPlan();
        }
        break;
      }
    } finally {
      current = null;
      if (sel === task) setSel(null);
      if (held) detach();
      for (const s of steps) s.o.busy = false;
      if (task === markerTask) markerTask = null;
      lastMoved = task.o;
      // let the visitor look at what they built before auto mode resumes
      if (task.user) lastUser = clock;
    }
  };

  const runTasks = async () => {
    await wait(1.2);
    while (!disposed) {
      let task = queue.shift() ?? null;
      if (!task && clock > 2.5 && clock - lastUser > 8 && clock - lastPointerMove > 5) task = autoTask();
      if (!task) {
        await idle(0.1);
        continue;
      }
      await execute(task);
      if (!task.user && !task.cancelled) await idle(0.5 + Math.random() * 0.8);
    }
  };

  /** End the current motion early; its promise resolves right away. */
  const interrupt = () => {
    const m = motion;
    if (m) { motion = null; m.done(); }
  };
  /** The visitor is active: abandon an auto task that has not reached its object yet. */
  const cancelAuto = () => {
    const t = current;
    if (!t || t.user || !t.cancellable || t.cancelled) return;
    t.cancelled = true;
    interrupt();
  };
  /** The visitor clicked their pick again before the gripper had it: never mind. */
  const cancelPick = (task: Task) => {
    task.cancelled = true;
    if (sel === task) setSel(null);
    const i = queue.indexOf(task);
    if (i >= 0) {
      queue.splice(i, 1);
      dropPlan(task);
    } else if (current === task && task.cancellable) {
      interrupt();
    }
  };

  // ── Interaction: click an object to pick it, click again to place it ────
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  let hovered: Obj | null = null;
  let orbit: { id: number; x: number; y: number; lx: number; ly: number; t: number; moved: boolean } | null = null;
  let pointerInside = false;
  let lastPointerMove = -1e9;
  let lastClick = -1e9; // performance.now() of the last click that did something
  let interacted = false;
  /** Table point the free gripper hovers over: the object under the cursor, else the floor there. */
  const aim = new THREE.Vector2();
  let aimOk = false;

  const ringColor = opts.dark ? 0xf2c46d : 0x2f5fa8;
  const markerMat = new THREE.MeshBasicMaterial({ color: ringColor, transparent: true, opacity: 0.85, depthWrite: false });
  const marker = new THREE.Mesh(new THREE.RingGeometry(0.034, 0.042, 48), markerMat);
  marker.visible = false;
  world.add(marker);
  const selRing = new THREE.Mesh(new THREE.RingGeometry(0.045, 0.05, 48), markerMat);
  selRing.visible = false;
  world.add(selRing);
  const ghostMat = new THREE.MeshBasicMaterial({ color: ringColor, transparent: true, opacity: 0.22, depthWrite: false });
  const ghost = new THREE.Mesh(undefined, ghostMat);
  ghost.visible = false;
  world.add(ghost);
  const ghostRing = new THREE.Mesh(new THREE.RingGeometry(0.034, 0.042, 48), new THREE.MeshBasicMaterial({ color: ringColor, transparent: true, opacity: 0.5, depthWrite: false }));
  ghostRing.visible = false;
  world.add(ghostRing);
  /** Confirmed destination of the visitor's latest placement. */
  const markerAt = new THREE.Vector2();
  let markerTask: Task | null = null;

  const setNdc = (e: MouseEvent) => {
    const r = canvas.getBoundingClientRect();
    ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
  };
  const meshOf = (list: Obj[]) => list.map((o) => o.mesh);
  /** Object under the cursor, ignoring whatever the gripper holds. */
  const pickObj = (): Obj | null => {
    const hits = raycaster.intersectObjects(meshOf(objects.filter((o) => !o.held)), false);
    return hits.length ? objects.find((o) => o.mesh === hits[0].object) ?? null : null;
  };
  const groundPoint = (inside = true): THREE.Vector2 | null => {
    const p = raycaster.ray.intersectPlane(groundPlane, new THREE.Vector3());
    if (!p) return null;
    world.worldToLocal(p);
    return inside
      ? new THREE.Vector2(clamp(p.x, WS.xmin, WS.xmax), clamp(p.y, WS.ymin, WS.ymax))
      : new THREE.Vector2(p.x, p.y);
  };
  /** Where `o` goes if the visitor clicks now: on top of the stack under the cursor, else the table. */
  const dropTarget = (o: Obj): Dest | null => {
    const under = raycaster.intersectObjects(meshOf(objects.filter((u) => u !== o && !u.held)), false);
    if (under.length) {
      const u = columnTop(objects.find((v) => v.mesh === under[0].object)!, o);
      const t = u.body.translation();
      return { xy: new THREE.Vector2(t.x, t.y), onto: u };
    }
    const g = groundPoint();
    return g ? { xy: g, onto: null } : null;
  };

  const markInteracted = () => {
    if (!interacted) { interacted = true; opts.onInteract?.(); }
    lastUser = clock;
  };

  const requestPick = (o: Obj) => {
    // a newer request for the same object replaces the old one; keep at most two waiting
    const discard = (t: Task) => {
      dropPlan(t);
      if (markerTask === t) markerTask = null;
    };
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].o === o) discard(queue.splice(i, 1)[0]);
    if (queue.length >= 2) discard(queue.shift()!);
    const task: Task = { o, dest: null, user: true };
    queue.push(task);
    plan(task); // show it right away, even while the arm is still busy
    setSel(task);
    cancelAuto();
  };

  /** First click picks an object up, the next one puts it down where it lands. */
  const click = () => {
    if (opts.reducedMotion) return;
    const hit = pickObj();
    if (sel) {
      if (hit === sel.o) {
        cancelPick(sel);
      } else {
        const t = dropTarget(sel.o);
        if (!t) return;
        setDest(sel, t);
      }
    } else if (hit) {
      requestPick(hit);
    } else {
      return;
    }
    lastClick = performance.now();
    markInteracted();
  };

  const showGhost = (o: Obj, xy: THREE.Vector2) => {
    ghost.geometry = o.mesh.geometry;
    const M = objMatrix(o);
    const rotQ = new THREE.Quaternion().setFromRotationMatrix(M);
    const z = castDown(o, new THREE.Vector3(xy.x, xy.y, 0), rotQ) ?? halfZ(o, M);
    ghost.position.set(xy.x, xy.y, z);
    ghost.quaternion.copy(rotQ);
    ghost.visible = true;
  };

  /** Per frame: what the cursor points at, the landing preview and the cursor style. */
  const updatePointer = () => {
    const live = pointerInside && !orbit?.moved;
    hovered = null;
    aimOk = false;
    ghost.visible = false;
    if (live) {
      raycaster.setFromCamera(ndc, camera);
      hovered = pickObj();
      if (sel && hovered !== sel.o) {
        const t = dropTarget(sel.o);
        if (t?.xy) showGhost(sel.o, t.xy);
      }
      if (hovered) {
        const p = hovered.body.translation();
        aim.set(p.x, p.y);
        aimOk = true;
      } else {
        const g = groundPoint(false);
        if (g) { aim.copy(g); aimOk = true; }
      }
    }
    ghostRing.visible = ghost.visible;
    ghostRing.position.set(ghost.position.x, ghost.position.y, 0.0011);
    const cur = orbit?.moved ? "grabbing"
      : !live ? ""
      : sel ? (hovered === sel.o ? "pointer" : "crosshair")
      : hovered ? "pointer" : "";
    if (canvas.style.cursor !== cur) canvas.style.cursor = cur;
  };

  const onDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    setNdc(e);
    pointerInside = true;
    // a press is either a click (pick / place) or, once it moves, a drag that turns the view
    orbit = { id: e.pointerId, x: e.clientX, y: e.clientY, lx: e.clientX, ly: e.clientY, t: performance.now(), moved: false };
    view.vAz = view.vEl = 0;
    view.reset = false;
    canvas.setPointerCapture(e.pointerId);
  };
  const onMove = (e: PointerEvent) => {
    setNdc(e);
    pointerInside = true;
    lastPointerMove = clock;
    cancelAuto(); // the gripper should come to the cursor rather than finish an auto task
    if (!orbit || e.pointerId !== orbit.id) return;
    const dx = e.clientX - orbit.lx, dy = e.clientY - orbit.ly;
    orbit.lx = e.clientX;
    orbit.ly = e.clientY;
    if (!orbit.moved && Math.hypot(e.clientX - orbit.x, e.clientY - orbit.y) > 5) orbit.moved = true;
    if (!orbit.moved) return;
    const now = performance.now();
    const dts = Math.max(8, now - orbit.t) / 1000;
    orbit.t = now;
    const dAz = -dx * 0.008, dEl = dy * 0.006;
    view.az += dAz;
    view.el = clamp(view.el + dEl, EL_MIN, EL_MAX);
    view.vAz = clamp(0.5 * view.vAz + 0.5 * dAz / dts, -6, 6);
    view.vEl = clamp(0.5 * view.vEl + 0.5 * dEl / dts, -4, 4);
    if (opts.reducedMotion) render();
  };
  const onUp = (e: PointerEvent) => {
    if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    if (!orbit || e.pointerId !== orbit.id) return;
    const o = orbit;
    orbit = null;
    if (o.moved) {
      if (performance.now() - o.t > 90) view.vAz = view.vEl = 0; // released after holding still: no fling
      return;
    }
    view.vAz = view.vEl = 0;
    setNdc(e);
    click();
  };
  const onEnter = () => { pointerInside = true; };
  const onLeave = () => { pointerInside = false; };
  const onCancel = () => { orbit = null; };
  const onDbl = (e: MouseEvent) => {
    setNdc(e);
    // only a double-click on empty space that did nothing else resets the view
    if (pickObj() || sel || performance.now() - lastClick < 600) return;
    view.az = AZ0 + wrapPi(view.az - AZ0);
    view.vAz = view.vEl = 0;
    if (opts.reducedMotion) {
      Object.assign(view, { az: AZ0, el: EL0, zoom: 1 });
      render();
    } else {
      view.reset = true;
    }
  };
  const onWheel = (e: WheelEvent) => {
    if (!e.ctrlKey) return; // a plain wheel scrolls the page; pinch / ctrl+wheel zooms
    e.preventDefault();
    view.zoom = clamp(view.zoom * Math.exp(e.deltaY * 0.01), 0.55, 1.6);
    view.reset = false;
    if (opts.reducedMotion) render();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !sel) return;
    if (sel.o.held) putBack(sel);
    else cancelPick(sel);
  };

  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerup", onUp);
  canvas.addEventListener("pointerenter", onEnter);
  canvas.addEventListener("pointerleave", onLeave);
  canvas.addEventListener("pointercancel", onCancel);
  canvas.addEventListener("dblclick", onDbl);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  window.addEventListener("keydown", onKey);

  // ── Layout and camera ───────────────────────────────────────────────────
  const resize = () => {
    const w = canvas.clientWidth || 1, h = canvas.clientHeight || 1;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    // pull back on narrow canvases so the whole workspace stays in frame
    camDist = CAM_DIST * clamp(1.1 / camera.aspect, 1, 1.5);
    // from the `sm` breakpoint the plan panel overlays the top-right corner: shift the scene left
    const shift = window.matchMedia("(min-width: 640px)").matches ? Math.min(60, w * 0.09) : 0;
    if (shift) camera.setViewOffset(w, h, shift, 0, w, h);
    else camera.clearViewOffset();
    camera.updateProjectionMatrix();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(canvas);
  resize();

  const placeCamera = () => {
    const ce = Math.cos(view.el), d = camDist * view.zoom;
    camera.position.set(
      camTarget.x + d * ce * Math.cos(view.az),
      camTarget.y + d * Math.sin(view.el),
      camTarget.z - d * ce * Math.sin(view.az),
    );
    camera.lookAt(camTarget);
  };
  const stepView = (dt: number) => {
    if (view.reset) {
      const k = 1 - Math.exp(-6 * dt);
      view.az += (AZ0 - view.az) * k;
      view.el += (EL0 - view.el) * k;
      view.zoom += (1 - view.zoom) * k;
      if (Math.abs(AZ0 - view.az) + Math.abs(EL0 - view.el) + Math.abs(1 - view.zoom) < 1e-3) view.reset = false;
    } else if (!orbit) {
      // a little inertia after a fling
      view.az += view.vAz * dt;
      view.el = clamp(view.el + view.vEl * dt, EL_MIN, EL_MAX);
      const k = Math.exp(-5 * dt);
      view.vAz *= k;
      view.vEl *= k;
    }
  };

  // ── Main loop ───────────────────────────────────────────────────────────
  // settle the arm and the objects before the first frame
  cmd.pos.copy(READY);
  cmd.yaw = naturalYaw(READY.x, READY.y);
  for (let i = 0; i < 20; i++) solveIK(qIK, cmd.pos, topDownRotation(cmd.yaw, _R), 30);
  q.splice(0, 6, ...qIK);
  grip = gripTarget = driverForWidth(0.07);
  for (let i = 0; i < 60; i++) physics.step();
  syncObjects();
  applyRobot();

  let active = false;
  let raf = 0;
  let last = 0;
  let acc = 0;

  const render = () => {
    for (const o of objects) {
      const target = o.held ? 0 : o === hovered ? 0.18 : o === sel?.o ? 0.1 : 0;
      o.mat.emissiveIntensity += (target - o.mat.emissiveIntensity) * 0.25;
    }
    const ringed = sel && !sel.o.held ? sel.o : null;
    selRing.visible = !!ringed;
    if (ringed) {
      const t = ringed.body.translation();
      selRing.position.set(t.x, t.y, 0.0012);
    }
    marker.visible = markerTask !== null;
    marker.position.set(markerAt.x, markerAt.y, 0.001);
    placeCamera();
    renderer.render(scene, camera);
  };

  const frame = (now: number) => {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(1 / 30, last ? (now - last) / 1000 : 1 / 60);
    last = now;
    clock += dt;
    stepView(dt);
    updatePointer();
    stepMotion(dt);
    trackIK(dt);
    acc += dt;
    while (acc >= physics.timestep) {
      driveHeld();
      physics.step();
      acc -= physics.timestep;
    }
    syncObjects();
    applyRobot();
    render();
  };

  if (!opts.reducedMotion) void runTasks();
  render();
  emitPlan();

  return {
    setActive(a: boolean) {
      if (a === active || disposed) return;
      active = a;
      if (opts.reducedMotion) { render(); return; }
      if (a) { last = 0; raf = requestAnimationFrame(frame); }
      else cancelAnimationFrame(raf);
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointerenter", onEnter);
      canvas.removeEventListener("pointerleave", onLeave);
      canvas.removeEventListener("pointercancel", onCancel);
      canvas.removeEventListener("dblclick", onDbl);
      canvas.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKey);
      scene.traverse((o) => {
        if (o instanceof THREE.Mesh) {
          o.geometry.dispose();
          const mats = Array.isArray(o.material) ? o.material : [o.material];
          mats.forEach((m) => { (m as THREE.MeshBasicMaterial).map?.dispose(); m.dispose(); });
        }
      });
      envTex.dispose();
      pmrem.dispose();
      physics.free();
      renderer.dispose();
    },
  };
}

// ── Materials and textures ────────────────────────────────────────────────

const robotMats = new Map<string, THREE.Material>();
function robotMaterial(name: string): THREE.Material {
  const hit = robotMats.get(name);
  if (hit) return hit;
  const spec: Record<string, THREE.MeshPhysicalMaterialParameters> = {
    urblue: { color: "#86b2d1", roughness: 0.36, metalness: 0.05, clearcoat: 0.45, clearcoatRoughness: 0.25 },
    linkgray: { color: "#d3d6da", roughness: 0.3, metalness: 0.65 },
    jointgray: { color: "#4b4d51", roughness: 0.42, metalness: 0.3 },
    black: { color: "#141516", roughness: 0.55, metalness: 0.1 },
    gblack: { color: "#1d1e20", roughness: 0.5, metalness: 0.2 },
    ggray: { color: "#7a7c80", roughness: 0.38, metalness: 0.55 },
    gmetal: { color: "#a2a5a9", roughness: 0.28, metalness: 0.85 },
    gpad: { color: "#2a2b2d", roughness: 0.85, metalness: 0 },
  };
  const m = new THREE.MeshPhysicalMaterial(spec[name] ?? { color: "#888888" });
  robotMats.set(name, m);
  return m;
}

function gridTexture(dark?: boolean) {
  const size = 1024;
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const g = c.getContext("2d")!;
  const line = dark ? "255,236,205" : "28,40,64";
  const step = size / 38; // ~5 cm cells on a 1.9 m disc
  for (let i = 0; i <= 38; i++) {
    const major = i % 2 === 0;
    g.strokeStyle = `rgba(${line},${major ? 0.16 : 0.07})`;
    g.lineWidth = major ? 1.4 : 1;
    g.beginPath(); g.moveTo(i * step, 0); g.lineTo(i * step, size); g.stroke();
    g.beginPath(); g.moveTo(0, i * step); g.lineTo(size, i * step); g.stroke();
  }
  // radial fade
  g.globalCompositeOperation = "destination-in";
  const r = g.createRadialGradient(size / 2, size / 2, size * 0.08, size / 2, size / 2, size / 2);
  r.addColorStop(0, "rgba(0,0,0,1)");
  r.addColorStop(0.55, "rgba(0,0,0,0.7)");
  r.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = r;
  g.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function workspaceOutline(dark?: boolean) {
  const w = WS.xmax - WS.xmin + 0.06, h = WS.ymax - WS.ymin + 0.06, r = 0.03;
  const s = new THREE.Shape();
  const x0 = -w / 2, y0 = -h / 2;
  s.moveTo(x0 + r, y0);
  s.lineTo(x0 + w - r, y0); s.quadraticCurveTo(x0 + w, y0, x0 + w, y0 + r);
  s.lineTo(x0 + w, y0 + h - r); s.quadraticCurveTo(x0 + w, y0 + h, x0 + w - r, y0 + h);
  s.lineTo(x0 + r, y0 + h); s.quadraticCurveTo(x0, y0 + h, x0, y0 + h - r);
  s.lineTo(x0, y0 + r); s.quadraticCurveTo(x0, y0, x0 + r, y0);
  const pts = s.getPoints(12).map((p) => new THREE.Vector3(p.x, p.y, 0));
  const line = new THREE.LineLoop(
    new THREE.BufferGeometry().setFromPoints(pts),
    new THREE.LineDashedMaterial({ color: dark ? 0xf2e6cf : 0x30405e, transparent: true, opacity: 0.28, dashSize: 0.015, gapSize: 0.012 }),
  );
  line.computeLineDistances();
  line.position.set((WS.xmin + WS.xmax) / 2, (WS.ymin + WS.ymax) / 2, 0.0008);
  return line;
}

function quatX90() {
  const s = Math.SQRT1_2;
  return { x: s, y: 0, z: 0, w: s };
}
