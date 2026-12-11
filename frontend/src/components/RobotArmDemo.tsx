"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { AnimatePresence, motion } from "framer-motion";
import type { DemoHandle, PddlAction, PddlGroup, PddlTerm } from "./robot-demo/scene";

type IdleWindow = Window & {
  requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  cancelIdleCallback?: (id: number) => void;
};

/**
 * Hero demo: a UR5e with a Robotiq 2F-85 that picks and places blocks.
 * three.js, Rapier and the robot model load after the page is idle and the
 * render loop only runs while the canvas is on screen.
 */
export function RobotArmDemo({ className = "" }: { className?: string }) {
  const t = useTranslations("home.robotDemo");
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [showHint, setShowHint] = useState(true);
  const [plans, setPlans] = useState<PddlGroup[]>([]);
  const [picked, setPicked] = useState<PddlTerm | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const w = window as IdleWindow;
    let handle: DemoHandle | null = null;
    let cancelled = false;
    let visible = false;
    let io: IntersectionObserver | null = null;

    const sync = () => handle?.setActive(visible && document.visibilityState === "visible");

    const start = async () => {
      try {
        const { createRobotDemo } = await import("./robot-demo/scene");
        if (cancelled) return;
        const h = await createRobotDemo(canvas, {
          modelUrl: "/models/ur5e_2f85.glb",
          dark: document.documentElement.classList.contains("dark"),
          reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
          onInteract: () => setShowHint(false),
          onPlan: (p) => { if (!cancelled) setPlans(p); },
          onSelect: (p) => { if (!cancelled) setPicked(p); },
        });
        if (cancelled) { h.dispose(); return; }
        handle = h;
        setStatus("ready");
        io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; sync(); }, { threshold: 0.05 });
        io.observe(canvas);
        document.addEventListener("visibilitychange", sync);
      } catch (err) {
        console.warn("Robot demo unavailable:", err);
        if (!cancelled) setStatus("failed");
      }
    };

    const useIdle = typeof w.requestIdleCallback === "function" && typeof w.cancelIdleCallback === "function";
    const idleId = useIdle
      ? w.requestIdleCallback!(() => void start(), { timeout: 1500 })
      : window.setTimeout(() => void start(), 300);

    return () => {
      cancelled = true;
      if (useIdle) w.cancelIdleCallback!(idleId);
      else window.clearTimeout(idleId);
      io?.disconnect();
      document.removeEventListener("visibilitychange", sync);
      handle?.dispose();
    };
  }, []);

  if (status === "failed") return null;
  const ready = status === "ready";

  return (
    <div className="min-w-0">
      <div className={`relative select-none ${className}`}>
        <canvas
          ref={canvasRef}
          aria-label={t("aria")}
          className={`block h-full w-full transition-opacity duration-1000 ${ready ? "opacity-100" : "opacity-0"}`}
          style={{ touchAction: "pan-y" }}
        />
        <div
          className={`pointer-events-none absolute bottom-3 left-1/2 w-max max-w-[92%] -translate-x-1/2 text-center rounded-full border border-border bg-background/80 px-3 py-1 text-xs text-muted-foreground backdrop-blur transition-opacity duration-700 ${ready && (showHint || picked) ? "opacity-100" : "opacity-0"}`}
        >
          {picked ? t("placeHint", { name: picked.name }) : t("hint")}
        </div>
        <p
          className={`pointer-events-none absolute left-2 top-2 hidden font-mono text-[10px] uppercase leading-[1.6] tracking-[0.18em] text-muted-foreground/70 transition-opacity duration-700 sm:block ${ready ? "opacity-100" : "opacity-0"}`}
        >
          {t("captionModel")}
          <br />
          {t("captionTech")}
        </p>
        {/* tablet and up: overlay in the top-right corner (the scene is shifted left to make room) */}
        <PlanView plans={plans} title={t("planTitle")} visible={ready} inline={false} />
      </div>
      {/* phones: below the canvas, so it does not cover the arm */}
      <PlanView plans={plans} title={t("planTitle")} visible={ready} inline />
    </div>
  );
}

/** Live PDDL trace: each goal and the pick / place actions planned for it. */
function PlanView({ plans, title, visible, inline }: { plans: PddlGroup[]; title: string; visible: boolean; inline: boolean }) {
  const lines = plans.flatMap((g) => [
    { key: `g${g.id}`, group: g, action: null as PddlAction | null },
    ...g.actions.map((a) => ({ key: `a${a.id}`, group: g, action: a })),
  ]);
  const busy = plans.some((g) => g.actions.some((a) => a.status === "active"));

  return (
    <div
      className={`pointer-events-none flex flex-col transition-opacity duration-700 ${
        inline ? "mt-1 items-stretch sm:hidden" : "absolute right-3 top-2 hidden items-end sm:flex"
      } ${visible ? "opacity-100" : "opacity-0"}`}
      aria-hidden="true"
    >
      <div className="mb-1 flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-[0.18em] text-muted-foreground/70">
        <span className={`h-1.5 w-1.5 rounded-full transition-colors ${busy ? "animate-pulse bg-emerald-500" : "bg-muted-foreground/40"}`} />
        {title}
      </div>
      <div
        className={`flex flex-col justify-end overflow-hidden rounded-lg border border-border/70 bg-background/70 px-2.5 py-1.5 font-mono shadow-sm backdrop-blur-sm ${
          inline ? "h-[78px] w-full text-[10.5px] leading-4" : "h-[136px] w-[252px] text-[11px] leading-[17px]"
        }`}
        style={{ maskImage: "linear-gradient(to bottom, transparent 0, #000 22px)", WebkitMaskImage: "linear-gradient(to bottom, transparent 0, #000 22px)" }}
      >
        <AnimatePresence initial={false}>
          {lines.map((l) => (
            <motion.div
              key={l.key}
              layout="position"
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.25 }}
              className="whitespace-nowrap"
            >
              {l.action ? <ActionLine a={l.action} /> : <GoalLine g={l.group} />}
            </motion.div>
          ))}
        </AnimatePresence>
        {lines.length === 0 && <div className="text-muted-foreground/60">;; waiting for a goal</div>}
      </div>
    </div>
  );
}

function GoalLine({ g }: { g: PddlGroup }) {
  return (
    <div className="mt-1 text-muted-foreground/60 first:mt-0">
      ;; {g.user ? <span className="text-primary/80">you</span> : "auto"} ({g.goal.pred}
      {g.goal.args.map((a) => ` ${a.name}`).join("")})
    </div>
  );
}

const GLYPH = { pending: "·", active: "▸", done: "✓", failed: "✗" } as const;

function ActionLine({ a }: { a: PddlAction }) {
  const tone = {
    pending: "text-muted-foreground/55",
    active: "text-foreground",
    done: "text-muted-foreground",
    failed: "text-muted-foreground/50 line-through",
  }[a.status];
  const glyphTone = {
    pending: "text-muted-foreground/40",
    active: "text-primary animate-pulse",
    done: "text-emerald-600",
    failed: "text-destructive",
  }[a.status];
  return (
    <div className={`flex items-center ${tone}`}>
      <span className={`mr-1.5 inline-block w-2.5 text-center ${glyphTone}`}>{GLYPH[a.status]}</span>
      <span className="opacity-50">(</span>
      <span className={a.status === "active" ? "font-semibold text-primary" : ""}>{a.op}</span>
      {a.args.map((t, i) => <Term key={i} t={t} />)}
      <span className="opacity-50">)</span>
    </div>
  );
}

function Term({ t }: { t: PddlTerm }) {
  return (
    <span className="ml-[0.6ch] inline-flex items-center">
      {t.color && (
        <span className="mr-[3px] inline-block h-[7px] w-[7px] rounded-[2px] ring-1 ring-black/10" style={{ background: t.color }} />
      )}
      {t.name}
    </span>
  );
}
