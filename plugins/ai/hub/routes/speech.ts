// GET /api/ui/p/ai/speech/ws: realtime 16 kHz PCM speech dictation WebSocket.
// Remains the sole `.upgrade(` site in plugins/ai/ (ownership.ts).
import { ProviderFail } from '../../../providers/hub/contract.ts';
import { Fail } from '../../../../backend/plugin-api/errors.ts';
import { latencyBucket } from '../stats.ts';
import { utcDay } from '../store.ts';
import type { AiRouteContext } from './context.ts';

export function registerSpeechRoutes(rctx: AiRouteContext): void {
  const { ctx, deps, resolver } = rctx;

  ctx.http.group('/api/ui/p/ai').get('/speech/ws', (c) => {
    if (!c.env.upgrade) throw new Fail('upgrade_required', 426);
    const ready = resolver.speechReady();
    if (!ready.ok && (ready.code === 'not_configured' || ready.code === 'provider_missing' || ready.code === 'provider_disabled')) {
      throw new ProviderFail(ready.code, 400, {}, { message: 'dictation is not set up' });
    }
    const who = c.var.who;
    const speechModels = resolver.resolveSpeechModels();
    return c.env.upgrade(
      (ch) =>
        deps.speech.serveChannel(ch, speechModels, {
          hubSignal: deps.hubSignal(),
          now: deps.now,
          onDone: (info) => {
            ctx.audit.log(who, 'ai.speech', {
              plugin: 'ai',
              provider: 'local_speech',
              model: 'sensevoice-int8',
              duration_ms: info.durationMs,
              audio_ms: info.audioMs,
              chars: info.chars,
              outcome: info.outcome,
              ...(info.errorCode ? { error: info.errorCode } : {}),
            });
            void deps.telemetry.track(
              Promise.resolve(
                deps.store.recordUsage({
                  day: utcDay(deps.now()),
                  task: 'speech',
                  costStatus: 'not_applicable',
                  provider: 'local_speech',
                  model: 'sensevoice-int8',
                  requests: 1,
                  ok: info.outcome === 'ok' ? 1 : 0,
                  error: info.outcome === 'error' ? 1 : 0,
                  cancel: info.outcome === 'cancel' ? 1 : 0,
                  audioMs: info.audioMs,
                  durationMs: info.durationMs,
                }),
              ).catch(() => {}),
            );
            void deps.telemetry.track(
              Promise.resolve(
                deps.store.addCounters({
                  day: utcDay(deps.now()),
                  kind: 'speech',
                  provider: 'local',
                  model: 'sensevoice-int8',
                  counters: {
                    sessions: 1,
                    [info.outcome]: 1,
                    audio_ms: info.audioMs,
                    chars: info.chars,
                    ...(info.finalMs !== undefined ? { [`lat_${latencyBucket(info.finalMs)}`]: 1, final_ms: info.finalMs } : {}),
                  },
                }),
              ).catch(() => {}),
            );
          },
        }),
      { compress: false },
    );
  });
}
