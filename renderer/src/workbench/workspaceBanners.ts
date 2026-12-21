import { createElement, Fragment, memo, type ComponentType } from 'react';
import { create } from 'zustand';
import { residentRegistry, type ResidentPlan } from '../core/residentRegistry';

const useWorkspaceBanners = create(() => new Map<string, ComponentType>());
const banners = residentRegistry<ComponentType>('workspace banner', (views) => useWorkspaceBanners.setState(new Map(views), true));

export function registerWorkspaceBanner(plan: ResidentPlan, id: string, view: ComponentType): undefined {
  return banners.register(plan, id, view);
}

export const WorkspaceBanners = memo(function WorkspaceBanners() {
  const views = useWorkspaceBanners();
  if (!views.size) return null;
  return createElement(
    Fragment,
    null,
    Array.from(views, ([id, View]) => createElement(View, { key: id })),
  );
});
