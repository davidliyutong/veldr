import { FileText } from 'lucide-react';
import type { PluginDef } from '@host/contributions';
import { updatePreviewBody } from '@host/registry';

import { lazy, Suspense, useState } from 'react';
import type { EditorPreview } from '@host/preview';
import { loadMarkdownPackages } from '@workspace/session-views/markdown/packages';
import { isMarkdownPath } from '@workspace/session-views/markdown/links';
import { collectSyncAnchors } from '@workspace/session-views/markdown/scrollSync';
import './preview.css';

// Retain only the initially resolved module as the first rollback
// target. A rejected import is retryable on the next mount.
let initial: typeof import('./previewBody') | undefined;
async function loadDocument() {
  if (initial) return initial;
  const [document] = await Promise.all([import('./previewBody'), loadMarkdownPackages()]);
  return (initial ??= document);
}

export const preview: EditorPreview = {
  language: 'markdown',
  setting: 'files.markdownPreview',
  labels: {
    modes: 'mdpreview.modes',
    preview: 'mdpreview.preview',
    source: 'mdpreview.source',
    split: 'mdpreview.split',
    previewShort: 'mdpreview.previewShort',
    sourceShort: 'mdpreview.sourceShort',
    splitShort: 'mdpreview.splitShort',
  },
  matches: isMarkdownPath,
  ready: (el) => !!el.querySelector('.markdown') && !el.querySelector('.markdown-plain'),
  anchors: collectSyncAnchors,
  Body(props) {
    // Resolve the renderer and its parsers together on first demand. The
    // document mounts with real anchors, without a second lazy fallback.
    const [Document] = useState(() => lazy(loadDocument));
    return (
      <Suspense fallback={<pre className="markdown-plain">{props.text}</pre>}>
        <Document {...props} />
      </Suspense>
    );
  },
};

export let mdpreviewPlugin: PluginDef = {
  id: 'mdpreview',
  title: 'mdpreview.title',
  description: 'mdpreview.description',
  icon: FileText,
  enableSetting: preview.setting,
  editorPreviews: [preview],
};

if (import.meta.hot) {
  import.meta.hot.accept('./previewBody', (next) => {
    updatePreviewBody(mdpreviewPlugin, preview.language, next?.default, (owner) => {
      mdpreviewPlugin = owner;
    });
  });
}
