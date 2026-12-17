// @vitest-environment jsdom
// Desktop density-preference integration with @workspace/ui windowed List.
import { describe, expect, it } from 'vitest';
import { act } from 'react';
import { withTestRoot } from '@test/teardown';
import { List, RowContent } from '@workspace/ui';
import { usePrefs } from '../../core/prefs';
import { useSize } from '../../core/sizes';

interface Item {
  id: string;
  name: string;
}

const ui = withTestRoot();
const row = (key: string) => ui.host.querySelector<HTMLElement>(`[role="row"][data-sel-id="${key}"]`)!;

describe('a windowed list with desktop density preferences', () => {
  it('lays its rows out at the density’s row height', async () => {
    const items: Item[] = ['apple', 'banana', 'cherry'].map((name) => ({ id: name, name }));
    function Sized() {
      return (
        <List
          label="Fruit"
          items={items}
          getKey={(i) => i.id}
          textValue={(i) => i.name}
          renderRow={(i) => <RowContent title={i.name} />}
          windowed={{ rowHeight: useSize('row') }}
        />
      );
    }
    const before = usePrefs.getState().prefs;
    try {
      act(() => usePrefs.setState({ prefs: { ...before, uiFontSize: 13, density: 'compact' } }));
      await ui.renderAsync(<Sized />);
      expect(['apple', 'banana', 'cherry'].map((k) => row(k).style.top)).toEqual(['0px', '24px', '48px']);
      act(() => usePrefs.setState({ prefs: { ...before, uiFontSize: 13, density: 'comfortable' } }));
      expect(['apple', 'banana', 'cherry'].map((k) => row(k).style.top)).toEqual(['0px', '30px', '60px']);
      expect(row('banana').style.height).toBe('30px');
    } finally {
      act(() => usePrefs.setState({ prefs: before }));
    }
  });
});
