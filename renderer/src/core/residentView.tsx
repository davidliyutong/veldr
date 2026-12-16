import { memo, type ComponentType } from 'react';
import { residentRegistry, type ResidentPlan } from './residentRegistry';
import { create } from 'zustand';

// Layout leaves survive their renderer. An older installer can release
// only its own registration, even when both registered the same component.
export function residentView<Props extends object>(name: string) {
  const useRenderer = create<{ view?: ComponentType<Props> }>(() => ({}));
  const views = residentRegistry<ComponentType<Props>>(name, (values) => useRenderer.setState({ view: values.get('view') }, true));
  const register = (plan: ResidentPlan, view: ComponentType<Props>) => views.register(plan, 'view', view);
  const Renderer = memo(function ResidentView(props: Props) {
    const View = useRenderer((s) => s.view);
    return View ? <View {...props} /> : null;
  });
  return { register, Renderer };
}
