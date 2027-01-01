import type { AttentionModelReadiness } from '../core/types.js';

export interface ReadinessWatchState {
  fingerprint: string;
  ready: boolean;
  judgeReady: boolean;
  prepareReady: boolean;
  reason?: string;
}

/** Pure snapshot of the A_attn readiness state; carries no key, only provider/model ids and reasons. */
export function readinessWatchSnapshot(model: AttentionModelReadiness): ReadinessWatchState {
  return {
    fingerprint: JSON.stringify({
      ready: model.ready,
      judge: { ready: model.judge.ready, provider: model.judge.provider, modelId: model.judge.modelId, reason: model.judge.reason ?? null },
      prepare: { ready: model.prepare.ready, provider: model.prepare.provider, modelId: model.prepare.modelId, reason: model.prepare.reason ?? null },
    }),
    ready: model.ready,
    judgeReady: model.judge.ready,
    prepareReady: model.prepare.ready,
    ...(model.reason ? { reason: model.reason } : {}),
  };
}

/** A readiness evaluation failure is degradation, never a ready state and never an action. */
export function readinessWatchFailure(error: unknown): ReadinessWatchState {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 200);
  return { fingerprint: 'error', ready: false, judgeReady: false, prepareReady: false, reason: 'readiness check failed' };
}

/**
 * Daemon log notice: only on a state/fingerprint transition. Not ready on first observation warns once;
 * a later recovery is reported once. No config, Frame, source or held state is changed.
 */
export function readinessWatchNotice(previous: Pick<ReadinessWatchState, 'fingerprint' | 'ready'> | undefined, current: ReadinessWatchState): string | undefined {
  if (previous?.fingerprint === current.fingerprint) return undefined;
  if (!current.ready) {
    const stages = [!current.judgeReady ? 'judge' : '', !current.prepareReady ? 'prepare' : ''].filter(Boolean).join('/') || 'readiness';
    return '[attentiond] readiness watch: A_attn not ready (' + stages + '): ' + (current.reason ?? 'unknown reason') + ' — no config/source/held change performed';
  }
  if (previous && previous.ready === false) return '[attentiond] readiness watch: A_attn ready restored (judge/prepare); no held requests were auto-released';
  return undefined;
}
