declare const __OFFICEDEX_LIVE_STAGE_TRACE__: boolean;

export type LiveStageMark =
  | "task.start"
  | "prewarm.requested"
  | "prewarm.ready"
  | "first_real_content"
  | "first_native_frame"
  | "skeleton.hidden"
  | "task.completed"
  | "handoff.start"
  | "handoff.done"
  | "stage.recovered"
  | "stage.frozen";

export interface LiveStageTaskTrace {
  taskId: string;
  /** Epoch milliseconds for comparing the renderer clock with fixture timestamps. */
  startedAt: number;
  marks: Array<{ name: LiveStageMark; ms: number }>;
}

const maxRetainedTasks = 16;
const documentTraces = new WeakMap<Document, ReturnType<typeof createLiveStageTrace>>();

export function liveStageTraceFor(doc: Document) {
  let trace = documentTraces.get(doc);
  if (!trace) {
    trace = createLiveStageTrace(doc, { consoleEnabled: __OFFICEDEX_LIVE_STAGE_TRACE__ });
    documentTraces.set(doc, trace);
  }
  return trace;
}

export function createLiveStageTrace(
  doc: Document,
  {
    clock = doc.defaultView?.performance ?? performance,
    consoleEnabled = false,
    log = console.info,
  }: {
    clock?: Pick<Performance, "now" | "timeOrigin">;
    consoleEnabled?: boolean;
    log?: typeof console.info;
  } = {},
) {
  const tasks = new Map<string, { origin: number; trace: LiveStageTaskTrace; skeletonShown?: boolean }>();

  function publish(trace: LiveStageTaskTrace) {
    doc.documentElement.dataset.liveStageTrace = JSON.stringify(Array.from(tasks.values(), task => task.trace));
    if (consoleEnabled) log("[live-stage-trace]", JSON.stringify(trace));
  }

  function mark(taskId: string, name: Exclude<LiveStageMark, "task.start">) {
    const task = tasks.get(taskId);
    if (!task || task.trace.marks.some(mark => mark.name === name)) return;
    task.trace.marks.push({ name, ms: clock.now() - task.origin });
    publish(task.trace);
  }

  return {
    start(taskId: string) {
      if (tasks.has(taskId)) return;
      const origin = clock.now();
      const trace: LiveStageTaskTrace = {
        taskId,
        startedAt: clock.timeOrigin + origin,
        marks: [{ name: "task.start", ms: 0 }],
      };
      tasks.set(taskId, { origin, trace });
      if (tasks.size > maxRetainedTasks) {
        const oldest = tasks.keys().next();
        if (!oldest.done) tasks.delete(oldest.value);
      }
      publish(trace);
    },
    mark,
    observeSkeleton(taskId: string, state: "shown" | "exited") {
      const task = tasks.get(taskId);
      if (!task) return;
      if (state === "shown") task.skeletonShown = true;
      else if (task.skeletonShown) mark(taskId, "skeleton.hidden");
    },
  };
}
