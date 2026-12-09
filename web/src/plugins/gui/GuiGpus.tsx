// A machine's GPUs for program windows (docs/features/14-gui-windows.md,
// "GPU selection"): the one chosen for the machine (setting gui.gpuChoice),
// a display of another kind or GPU that waits for programs (Switch now),
// and what overrides the machine's settings for now: pausing, no GPU,
// GPUs blocked. Overrides live in the hub's memory until restored or the
// hub restarts.

import { useCallback, useRef, useState } from 'react';
import { Badge, Select, Switch, type SelectItem } from '../../ui';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import { setSetting, useSettings } from '../../settings';
import { confirmDialog } from '../../dialog';
import { codeText, errorText, failureCode, jsonBody, jsonInit, request } from '../../lib/api';
import { useDismiss } from '../../components/useDismiss';
import { useGui, type GuiGpu, type GuiOverrides as Overrides, type GuiState } from './state';
import './gui.css';

/** The setting of the GPU a machine's windows draw with. */
export const GPU_CHOICE = 'gui.gpuChoice';
const AUTO = 'auto';
const GUI_ERRORS = 'gui.error';

/** A GPU as people know it: its index (as nvidia-smi counts) and model. */
export const gpuLabel = (g: Pick<GuiGpu, 'index' | 'model'>) =>
  g.model ? t('gui.gpu.label', { n: g.index, model: g.model }) : t('gui.gpu.index', { n: g.index });

/** Whether any override is in force. */
export const overridden = (o?: Overrides) => !!(o?.paused || o?.no_gpu || o?.blocked?.length);

/** Changes what overrides machine m's settings for now. */
export async function setGuiOverrides(m: string, patch: { paused?: boolean; noGPU?: boolean; blockedGPUs?: string[] }): Promise<void> {
  const s = useStore.getState();
  try {
    const r = await request(`/api/m/${encodeURIComponent(m)}/gui/override`, jsonInit('POST', patch));
    const j = await jsonBody(r);
    if (!r.ok) {
      s.toast(t('gui.overrideFailed', { error: codeText(failureCode(r, j), GUI_ERRORS) }), undefined, undefined, 'error');
      return;
    }
    useGui.getState().setState(j as unknown as GuiState);
  } catch (e) {
    s.toast(t('gui.overrideFailed', { error: errorText(e) }), undefined, undefined, 'error');
  }
}

/** Switch now: after confirming (the programs listed lose their windows),
 * restarts machine m's display with the kind and GPU asked for. */
export async function switchDisplayNow(m: string, st: GuiState): Promise<void> {
  const procs = st.pending?.procs ?? [];
  const ok = await confirmDialog({
    title: t('gui.switchNow.title'),
    message: t('gui.switchNow.message', {
      programs: procs.map((p) => `${p.comm || '?'} (${p.pid})`).join(', ') || t('gui.switchNow.unknown'),
    }),
    confirm: t('gui.switchNow'),
    danger: true,
  });
  if (!ok) return;
  const s = useStore.getState();
  try {
    const r = await request(`/api/m/${encodeURIComponent(m)}/gui/restart`, jsonInit('POST', {}));
    const j = await jsonBody(r);
    if (!r.ok) {
      s.toast(t('gui.switchFailed', { error: codeText(failureCode(r, j), GUI_ERRORS) }), undefined, undefined, 'error');
      return;
    }
    useGui.getState().setState(j as unknown as GuiState);
  } catch (e) {
    s.toast(t('gui.switchFailed', { error: errorText(e) }), undefined, undefined, 'error');
  }
}

/** The GPU machine m's windows draw with (gui.gpuChoice): auto or one of
 * its GPUs; on a machine with one GPU or none, nothing to choose. */
export function GuiGpuChoice({ m, disabled }: { m: string; disabled?: boolean }) {
  const st = useGui((g) => g.machines[m]);
  const value = useSettings((s) => s.values[GPU_CHOICE]);
  const own = value?.machines?.[m];
  const current = typeof own === 'string' ? own : typeof value?.value === 'string' ? value.value : AUTO;
  const gpus = st?.gpus ?? [];
  if (gpus.length < 2) return null;
  const items: SelectItem[] = [
    { value: AUTO, label: t('gui.gpu.auto') },
    ...gpus.map((g) => ({ value: g.uuid, label: gpuLabel(g), description: g.uuid })),
  ];
  if (!items.some((i) => i.value === current)) items.push({ value: current, label: t('gui.gpu.missing'), description: current });
  return (
    <div className="setting gui-gpu-choice">
      <div className="setting-head">
        <span className="setting-title">{t('gui.gpu.choice')}</span>
        <span className="setting-desc">{t('gui.gpu.choice.desc')}</span>
      </div>
      <div className="setting-control">
        <Select
          items={items}
          value={current}
          disabled={disabled}
          aria-label={t('gui.gpu.choice')}
          onChange={(v) => {
            void setSetting(GPU_CHOICE, v, m).then((err) => err && useStore.getState().toast(err, undefined, undefined, 'error'));
          }}
        />
        {st?.choice_blocked && <span className="gui-gpu-note">{t('gui.gpu.choiceBlocked')}</span>}
      </div>
    </div>
  );
}

/** What waits for programs (another kind or GPU asked for), with Switch
 * now. */
export function GuiPendingNote({ m, disabled }: { m: string; disabled?: boolean }) {
  const st = useGui((g) => g.machines[m]);
  const p = st?.pending;
  if (!st || !p) return null;
  const gpu = st.gpus?.find((g) => g.uuid === p.gpu);
  const target = gpu ? gpuLabel(gpu) : p.kind === 'xvfb' ? t('gui.pending.plain') : t('gui.state.gpuDisplay');
  return (
    <div className="gui-pending" data-pending={p.kind}>
      <span>{t('gui.pending', { target, n: p.procs.length })}</span>
      <button disabled={disabled} onClick={() => void switchDisplayNow(m, st)}>
        {t('gui.switchNow')}
      </button>
    </div>
  );
}

/** Machine m's overrides for now: pause, no GPU, each GPU blocked, and
 * Restore all; a Temporary badge while any is in force. */
export function GuiOverridesPanel({ m, disabled }: { m: string; disabled?: boolean }) {
  const st = useGui((g) => g.machines[m]);
  if (!st || st.phase === 'off' || st.phase === 'local' || st.phase === 'unsupported') return null;
  const o = st.overrides ?? {};
  const blocked = o.blocked ?? [];
  const row = (label: string, desc: string, on: boolean, set: (on: boolean) => void, key: string) => (
    <div className="gui-override" key={key} data-override={key}>
      <span className="gui-override-label" title={desc}>
        {label}
      </span>
      <Switch checked={on} disabled={disabled} aria-label={label} title={desc} onChange={set} />
    </div>
  );
  return (
    <div className="gui-overrides">
      <div className="gui-overrides-head">
        <span>{t('gui.override.title')}</span>
        {overridden(o) && (
          <>
            <Badge tone="warning" title={t('gui.override.temporary.desc')}>
              {t('gui.override.temporary')}
            </Badge>
            <button disabled={disabled} onClick={() => void setGuiOverrides(m, { paused: false, noGPU: false, blockedGPUs: [] })}>
              {t('gui.override.restore')}
            </button>
          </>
        )}
      </div>
      {row(t('gui.override.pause'), t('gui.override.pause.desc'), !!o.paused, (on) => void setGuiOverrides(m, { paused: on }), 'paused')}
      {row(t('gui.override.noGpu'), t('gui.override.noGpu.desc'), !!o.no_gpu, (on) => void setGuiOverrides(m, { noGPU: on }), 'no_gpu')}
      {(st.gpus ?? []).map((g) =>
        row(
          t('gui.override.block', { gpu: gpuLabel(g) }),
          t('gui.override.block.desc'),
          blocked.includes(g.uuid),
          (on) => void setGuiOverrides(m, { blockedGPUs: on ? [...blocked, g.uuid] : blocked.filter((u) => u !== g.uuid) }),
          g.uuid,
        ),
      )}
    </div>
  );
}

/** The status bar's note of a machine with overrides in force: its menu
 * has them. */
export function GuiOverridesNote({ m, label }: { m: string; label: string }) {
  const temporary = useGui((g) => overridden(g.machines[m]?.overrides));
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, ref, close);
  const viewOnly = useStore((s) => s.viewOnly);
  return (
    <span className="gui-menu-anchor" ref={ref}>
      <button className="gui-note temporary" aria-expanded={open} onClick={() => setOpen(!open)}>
        {t(temporary ? 'gui.override.note' : 'gui.pending.note', { m: label })}
      </button>
      {open && (
        <div className="gui-menu" data-float="" role="dialog" aria-label={t('gui.override.title')}>
          <GuiOverridesPanel m={m} disabled={viewOnly} />
          <GuiPendingNote m={m} disabled={viewOnly} />
        </div>
      )}
    </span>
  );
}
