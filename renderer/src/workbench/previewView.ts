import { residentView } from '../core/residentView';

export interface PreviewPaneProps {
  m: string;
  pane: string;
  path: string;
  focused?: boolean;
  shown?: boolean;
  onActivate?(): void;
}

export const { register: registerPreviewRenderer, Renderer: PreviewPane } = residentView<PreviewPaneProps>('preview renderer');
