import type { AgentContext, AgentName } from '../types.ts'

export interface AgentObservation {
  name: AgentName
  input: unknown
  result?: unknown
  failed: boolean
  durationMs: number
  model: string
}

// The Node adapter resolves the active trace using request-local storage.
let listener: ((step: AgentObservation) => void) | undefined
export function setAgentObserver(observer: typeof listener) {
  listener = observer
}

export function observed<A extends unknown[], R>(name: AgentName, run: (ctx: AgentContext, ...args: A) => Promise<R>) {
  return async (ctx: AgentContext, ...args: A): Promise<R> => {
    if (!listener) return run(ctx, ...args)
    const start = performance.now()
    let result: R | undefined
    try {
      result = await run(ctx, ...args)
      return result
    } finally {
      try {
        listener({ name, model: ctx.model, input: args[1] == null ? args[0] : { payload: args[0], evaluation: args[1] },
          result, failed: result === undefined, durationMs: Math.round(performance.now() - start) })
      } catch { /* A monitor must never interrupt a workflow. */ }
    }
  }
}
