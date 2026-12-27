import { createWorkflowWorker } from '../agent/worker.js';
import type { AgentEngine, FormRepository, WorkflowRepository } from '../agent/ports.js';

// Each worker owns one lease at a time. Another worker starts looking for work
// after the claim commits, so siblings are not skipped behind a locked parent.
export function createWorkerGroup(
  repo: WorkflowRepository,
  engine: AgentEngine,
  forms: FormRepository,
  count: number,
  windowMs = 120_000,
) {
  const workers = Array.from({ length: count }, () =>
    createWorkflowWorker(repo, engine, {
      forms,
      timeoutMs: 45_000,
      report: () => console.warn('Worker lease requires recovery'),
    }),
  );
  let running: Promise<void> | undefined;
  let startIdle: (() => void) | undefined;
  let dirty = false;
  let until = 0;
  async function drain() {
    const active = new Set<Promise<void>>();
    const idle = [...workers];
    function next() {
      if (!idle.length || Date.now() >= until) return;
      const worker = idle.pop()!;
      const job = worker
        .runOnce(next)
        .then((worked) => {
          idle.push(worker);
          if (worked) next();
        })
        .catch(() => {
          idle.push(worker);
          console.warn('Worker database unavailable');
        })
        .finally(() => {
          active.delete(job);
        });
      active.add(job);
    }
    do {
      dirty = false;
      await repo.expireResponses?.(new Date());
      startIdle = next;
      next();
      while (active.size) await Promise.race(active);
      startIdle = undefined;
    } while (dirty && Date.now() < until);
  }
  function wake(): Promise<void> {
    // Only a new request can open another window while older leases finish.
    const now = Date.now();
    if (!running || now >= until) until = now + windowMs;
    dirty = true;
    if (running) {
      startIdle?.();
      return running;
    }
    running = drain()
      .catch(() => {
        console.warn('Workflow scheduler unavailable');
      })
      .then(() => {
        running = undefined;
        startIdle = undefined;
        if (dirty && Date.now() < until) return wake();
      });
    return running;
  }
  return { wake };
}
