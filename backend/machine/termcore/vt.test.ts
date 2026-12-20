// Regression and screen-text fidelity tests for VtTracker (special control
// sequences, narrow screens, reflow/scrollback, and real program transcripts).
// Every screen-text expectation here is cross-checked against libghostty-vt
// at identical dimensions in packages/terminal/__tests__/vt.test.ts.
import { afterEach, describe, expect, test } from 'bun:test';
import { VtTracker, isInteractiveShell, parseOsc7501 } from './vt.ts';

const trackers: VtTracker[] = [];
function tracker(cols: number, rows: number) {
  const vt = new VtTracker(cols, rows);
  trackers.push(vt);
  return vt;
}

afterEach(() => {
  for (const vt of trackers.splice(0)) vt.dispose();
});

type Action = string | [number, number];

function run(cols: number, rows: number, actions: readonly Action[], split = false): VtTracker {
  const vt = tracker(cols, rows);
  for (const act of actions) {
    if (typeof act === 'string') {
      const bytes = Buffer.from(act, 'utf8');
      if (split) {
        for (const byte of bytes) vt.feed(Uint8Array.of(byte));
      } else {
        vt.feed(bytes);
      }
    } else {
      vt.resize(act[0], act[1]);
    }
  }
  return vt;
}

describe('VtTracker control sequences and parity', () => {
  test('history captures the shell behind an alternate screen without disturbing its pending escape sequence', () => {
    const vt = run(30, 3, ['older\r\nsaved\r\nshell\r\nprompt\r\nready\x1b[?1049h\x1b[Heditor\x1b[2;']);
    const replay = run(30, 3, [vt.paint(1).toString()]);
    expect(replay.readText(10)).toBe('saved\nshell\nprompt\nready\neditor');
    expect(vt.screenText()).toBe('editor');
    vt.feed(Buffer.from('3H!'));
    expect(vt.screenText()).toBe('editor\n  !');
    vt.feed(Buffer.from('\x1b[?1049l'));
    expect(vt.readText(10)).toBe('older\nsaved\nshell\nprompt\nready');
  });

  test('does not mis-execute CSI sequences with private prefixes or intermediates (Kitty kbd, SL/SR, XTPUSHSGR)', () => {
    for (const split of [false, true]) {
      expect(run(10, 5, ['hello\x1b[>1uworld'], split).screenText()).toBe('helloworld');
      expect(run(10, 5, ['hello\x1b[<1uworld'], split).screenText()).toBe('helloworld');
      expect(run(10, 5, ['hello\x1b[=0;1uworld'], split).screenText()).toBe('helloworld');
      expect(run(10, 5, ['hello\x1b[1G\x1b[#Pworld'], split).screenText()).toBe('world');
      expect(run(10, 5, ['hello\x1b[1G\x1b[ @X'], split).screenText()).toBe('Xello');
      expect(run(10, 5, ['A\r\nB\r\nC\x1b[1;1;1;1;1T'], split).screenText()).toBe('A\nB\nC');
    }
  });

  test('ignores BEL inside DCS/APC/PM/SOS and handles nested ESC / double-ESC cleanly', () => {
    for (const split of [false, true]) {
      expect(run(10, 3, ['A\x1bPfoo\x07bar\x1b\\B'], split).screenText()).toBe('AB');
      expect(run(10, 3, ['A\x1b_foo\x07bar\x1b\\B'], split).screenText()).toBe('AB');
      expect(run(10, 3, ['A\x1b^foo\x07bar\x1b\\B'], split).screenText()).toBe('AB');
      expect(run(10, 3, ['A\x1bXfoo\x07bar\x1b\\B'], split).screenText()).toBe('AB');
      expect(run(10, 3, ['A\x1b]2;hi\x1b\x1b\\B'], split).screenText()).toBe('AB');
      expect(run(10, 3, ['abc\x1b\x1b[1GX'], split).screenText()).toBe('Xbc');
      expect(run(10, 3, ['abc\x1b[1\rGX'], split).screenText()).toBe('Xbc');
    }
  });

  test('supports DECSTBM scroll regions, DECOM origin mode, IL/DL/SU/SD/RI/IND/NEL and DECSTR', () => {
    expect(run(10, 5, ['HDR\r\nL1\r\nL2\r\nL3\r\nFTR\x1b[2;4r\x1b[4;1H\r\nL4']).screenText()).toBe('HDR\nL2\nL3\nL4\nFTR');
    expect(run(10, 5, ['HDR\r\nL1\r\nL2\r\nL3\r\nFTR\x1b[2;4r\x1b[2;1H\x1bMNEW']).screenText()).toBe('HDR\nNEW\nL1\nL2\nFTR');
    expect(run(10, 5, ['HDR\r\nL1\r\nL2\r\nL3\r\nFTR\x1b[2;4r\x1b[2;1H\x1b[1LINS']).screenText()).toBe('HDR\nINS\nL1\nL2\nFTR');
    expect(run(10, 5, ['HDR\r\nL1\r\nL2\r\nL3\r\nFTR\x1b[2;4r\x1b[2;1H\x1b[1M']).screenText()).toBe('HDR\nL2\nL3\n\nFTR');
    expect(run(10, 5, ['HDR\r\nL1\r\nL2\r\nL3\r\nFTR\x1b[2;4r\x1b[1S\x1b[2;1HX']).screenText()).toBe('HDR\nX2\nL3\n\nFTR');
    // IL/DL outside scroll region are no-ops.
    expect(run(10, 5, ['HDR\r\nL1\r\nL2\r\nL3\r\nFTR\x1b[2;4r\x1b[1;1H\x1b[1L']).screenText()).toBe('HDR\nL1\nL2\nL3\nFTR');
    // DECOM clamps CUP relative to scroll region.
    expect(run(10, 5, ['HDR\r\nL1\r\nL2\r\nL3\r\nFTR\x1b[2;4r\x1b[?6h\x1b[1;1HX\x1b[10;1HY']).screenText()).toBe('HDR\nX1\nL2\nY3\nFTR');
    // CUU/CUD clamp at scroll margins when starting inside.
    expect(run(10, 5, ['\x1b[2;4r\x1b[3;1H\x1b[5AX']).screenText()).toBe('\nX');
    expect(run(10, 5, ['\x1b[2;4r\x1b[3;1H\x1b[5BX']).screenText()).toBe('\n\n\nX');
    // Invalid DECSTBM (top >= bottom) is ignored without homing cursor.
    expect(run(10, 5, ['1\r\n2\r\n3\x1b[4;2rX']).screenText()).toBe('1\n2\n3X');
    // Scrolling inside top > 0 does not pollute primary scrollback.
    const vt = run(10, 3, ['A\r\nB\r\nC\x1b[2;3r\x1b[1S']);
    expect(vt.readText(10)).toBe('A\nC');
    // DECSTR resets margins, origin, and auto-wrap while keeping cursor position.
    expect(run(10, 5, ['\x1b[2;4r\x1b[?6h\x1b[?7l\x1b[!p1234567890AB']).screenText()).toBe('\n1234567890\nAB');
    // IND and NEL.
    expect(run(10, 5, ['ab\x1bDc\x1bEd']).screenText()).toBe('ab\n  c\nd');
  });

  test('supports REP, HPA/HPR/VPR, IRM, LNM, tab stops (HTS/TBC/CHT/CBT), and DEC Special Graphics', () => {
    expect(run(10, 3, ['-\x1b[5bX']).screenText()).toBe('------X');
    expect(run(10, 3, ['中\x1b[2bX']).screenText()).toBe('中中中X');
    expect(run(10, 3, ['e\u0301\x1b[3b']).screenText()).toBe('e\u0301eee');
    expect(run(10, 5, ['abcde\x1b[2`X\x1b[2aY\x1b[2eZ']).screenText()).toBe('aXcdY\n\n     Z');
    expect(run(10, 3, ['abcd\x1b[2G\x1b[4hXY\x1b[4l']).screenText()).toBe('aXYbcd');
    expect(run(10, 3, ['\x1b[20hab\ncd']).screenText()).toBe('ab\ncd');
    expect(run(12, 3, ['\x1b[3g\x1b[4G\x1bH\x1b[9G\x1bH\x1b[1Ga\tb\tc\x1b[ZX']).screenText()).toBe('a  b    X');
    expect(run(10, 3, ['\x1b(0lqqk\x1b(B']).screenText()).toBe('┌──┐');
    expect(run(10, 3, ['\x1b)0\x0elqqk\x0flqqk']).screenText()).toBe('┌──┐lqqk');
  });

  test('preserves pending wrap, alt-1049 saved cursor, keycap clusters, and ED/EL wrap flags', () => {
    expect(run(10, 3, ['1234567890\tX']).screenText()).toBe('1234567890\nX');
    expect(run(10, 3, ['L1\r\n1234567890\x1bMX']).screenText()).toBe('L1       X\n1234567890');
    expect(run(10, 3, ['1234567890\x1bDX']).screenText()).toBe('1234567890\n         X');
    expect(run(10, 3, ['ab\x1b7cd\x1b[?1049hX\x1b[?1049l\x1b8Y']).screenText()).toBe('abcdY');
    expect(run(10, 3, ['1️⃣X\x1b[3GY']).screenText()).toBe('1️⃣Y');
    expect(run(10, 3, ['👨‍👩‍👧‍👦X\x1b[3GY']).screenText()).toBe('👨‍👩‍👧‍👦Y');
    expect(run(10, 3, ['🏳️‍🌈X\x1b[3GY']).screenText()).toBe('🏳️‍🌈Y');
    // EL 1 preserves soft-wrap continuation; EL 0 clears it.
    expect(run(6, 3, ['0123456789\x1b[1;3H\x1b[1K', [10, 3]]).screenText()).toBe('   3456789');
    expect(run(6, 3, ['0123456789\x1b[1;3H\x1b[0K', [10, 3]]).screenText()).toBe('01\n6789');
  });
});

describe('VtTracker narrow screens and resize boundaries', () => {
  test('handles wide characters and wrapping on cols=1, 2, 3 and rows=1', () => {
    for (const split of [false, true]) {
      expect(run(1, 5, ['a中b'], split).screenText()).toBe('a\n\nb');
      expect(run(1, 5, ['中b'], split).screenText()).toBe('\nb');
      expect(run(1, 5, ['\x1b[?7la中'], split).screenText()).toBe('');
      expect(run(1, 5, ['\x1b[?7la中b'], split).screenText()).toBe('b');
      expect(run(1, 5, ['abcd'], split).screenText()).toBe('a\nb\nc\nd');
      expect(run(2, 5, ['a中b文c'], split).screenText()).toBe('a\n中\nb\n文\nc');
      expect(run(3, 5, ['ab中文c'], split).screenText()).toBe('ab\n中\n文c');
      expect(run(5, 1, ['hello\r\nworld'], split).screenText()).toBe('world');
      expect(run(5, 1, ['12345678'], split).screenText()).toBe('678');
    }
  });

  test('round-trips resize down to 1x1 and back up, pulling wrapped lines from scrollback', () => {
    expect(run(10, 5, ['hello world', [1, 1], [10, 5]]).screenText()).toBe('hello worl\nd');
    expect(run(10, 5, ['1234567890ABCD', [4, 2], [10, 5]]).screenText()).toBe('1234567890\nABCD');
    expect(run(10, 5, ['L1\r\nL2\r\nL3\r\nL4\r\nL5', [10, 2], [10, 5]]).screenText()).toBe('L1\nL2\nL3\nL4\nL5');
    // When cursor is at top row, growing rows does not pull older scrollback rows.
    expect(run(10, 3, ['L1\r\nL2\r\nL3\r\nL4\r\nL5\x1b[1;1H', [10, 5]]).screenText()).toBe('L3\nL4\nL5');
  });

  test('a drained terminal still answers text reads at every history depth', () => {
    for (const tail of ['end', '\r\n\r\n', '\x1b[2J', '\x1b[?1049h\x1b[Halt']) {
      const vt = run(6, 3, ['0\r\n1234567890\r\n\r\n2\r\n3\r\n4\r\n5\r\n', tail]);
      const read = () => [0, 1, 2, 3, 4, 20].map((lines) => vt.readText(lines));
      const before = read();
      vt.retire();
      expect(read()).toEqual(before);
    }
  });

  test('enforces byte and line scrollback bounds on huge outputs and long lines', () => {
    const vt = tracker(100, 4);
    const longLine = 'x'.repeat(100) + '\r\n';
    for (let i = 0; i < 6000; i++) vt.feed(Buffer.from(longLine));
    const lines = vt.readText(5000).split('\n');
    // At most 2000 scrollback + 4 visible rows.
    expect(lines.length).toBeLessThanOrEqual(2004);
    expect(lines.length).toBeGreaterThan(1000);
    // Passive alt-screen read with lines > 0 still omits primary scrollback.
    vt.feed(Buffer.from('\x1b[?1049h\x1b[HALT'));
    expect(vt.readText(100)).toBe('ALT');
  });
});

describe('VtTracker real program transcripts', () => {
  const transcripts: Array<{ name: string; cols: number; rows: number; actions: Action[]; expected: string }> = [
    {
      name: 'vim/less alt-screen + DECSTBM + RI',
      cols: 20,
      rows: 5,
      actions: [
        '$ vim notes.txt\r\n',
        '\x1b[?1049h\x1b[2J\x1b[1;1H' +
          'line 1\r\nline 2\r\nline 3\r\nline 4\r\n' +
          '\x1b[7m-- NORMAL --\x1b[27m' +
          '\x1b[1;4r\x1b[4;1H\r\nline 5' +
          '\x1b[1;1H\x1bMline 0',
      ],
      expected: 'line 0\nline 2\nline 3\nline 4\n-- NORMAL --',
    },
    {
      name: 'tmux/htop box-drawing + REP + DECSTBM',
      cols: 18,
      rows: 5,
      actions: [
        '\x1b[2J\x1b[1;1H' +
          '\x1b[1;36mCPU\x1b[0m [\x1b[32m|\x1b[4b\x1b[0m   50%]\r\n' +
          '\x1b(0lq\x1b[15bk\x1b(B\r\n' +
          'PID  CMD\r\n' +
          '101  node\r\n' +
          '\x1b[7m[0] main  12:00   \x1b[0m' +
          '\x1b[3;4r\x1b[4;1H\r\n102  bun',
      ],
      expected: 'CPU [|||||   50%]\n┌────────────────┐\n101  node\n102  bun\n[0] main  12:00',
    },
    {
      name: 'git diff ANSI colors + OSC 8 link',
      cols: 18,
      rows: 5,
      actions: [
        '\x1b[1mdiff --git a/x b/x\x1b[0m\r\n' +
          '\x1b[36m@@ -1,2 +1,2 @@\x1b[0m\r\n' +
          '\x1b[31m-old value foo bar\x1b[0m\r\n' +
          '\x1b[32m+new value \x1b]8;;https://example.com\x1b\\baz\x1b]8;;\x1b\\ qux\x1b[0m',
      ],
      expected: 'diff --git a/x b/x\n@@ -1,2 +1,2 @@\n-old value foo bar\n+new value baz qux',
    },
    {
      name: 'codex/claude TUI kitty kbd + sync + OSC 133 + CJK',
      cols: 16,
      rows: 5,
      actions: [
        '\x1b]133;A\x07\x1b[>1u\x1b[?2026h' +
          '╭─\x1b[1mAgent\x1b[0m─\x1b[6b╮\r\n' +
          '│ ⠋ 思考中...\x1b[16G│\r\n' +
          '│ 已完成检查中文显示│\r\n' +
          '╰─\x1b[12b╯' +
          '\x1b[?2026l\x1b[<1u\x1b_app-meta\x07ignored\x1b\\\x1b]133;D;0\x07',
      ],
      expected: '╭─Agent───────╮\n│ ⠋ 思考中...  │\n│ 已完成检查中文\n显示│\n╰─────────────╯',
    },
    {
      name: 'shell readline IRM + ICH/ECH + tabs',
      cols: 20,
      rows: 3,
      actions: ['$ echo helo\x1b[10G\x1b[4hl\x1b[4l\x1b[12G world\x1b[13G\x1b[1@\x1b[13G!\r\na\tb\tc\x1b[1G\x1b[2X'],
      expected: '$ echo hell !world\n        b       c',
    },
  ];

  for (const tc of transcripts) {
    test(tc.name, () => {
      for (const split of [false, true]) {
        expect(run(tc.cols, tc.rows, tc.actions, split).screenText()).toBe(tc.expected);
      }
    });
  }
});

describe('terminal reattachment', () => {
  test('a reset clears the restored title and directory report, even after a split application status', () => {
    const live = tracker(80, 24);
    const next = tracker(1, 1);
    live.feed(Buffer.from('\x1b]0;editor\x07\x1b]7;file://host/tmp/path%20here\x07\x1b]7501;state=w'));
    expect(next.restore(live.snapshot().bytes).delta).toEqual({ titleChanged: 'editor', cwdChanged: '/tmp/path here' });
    expect(next.feed(Buffer.from('orking:app=agent\x07')).statusChanged?.status).toEqual({ state: 'working', app: 'agent' });
    expect(next.cwdReported).toBe(true);
    expect(next.feed(Buffer.from('\x1bc')).titleChanged).toBe('');
    expect(next.cwdReported).toBe(false);
  });

  test('a checkpoint restores both screens and unchanged rows of a TUI', () => {
    const start = '\x1b[?1049h\x1b[?1000;1002;1006h\x1b[?25lHeader';
    const tail = '\x1b[2;1H\x1b[32mDone\x1b[0m';
    const live = run(20, 4, [start, tail], true);
    const paint = live.snapshot();
    const viewer = tracker(20, 4);
    viewer.restore(paint.bytes);
    expect(viewer.screenText()).toBe('Header\nDone');
    viewer.feed(Buffer.from('!'));
    expect(viewer.screenText()).toBe('Header\nDone!');
    viewer.feed(Buffer.from('\x1b[?1049l'));
    expect(viewer.screenText()).toBe('');
  });

  test('the next live write wraps identically after a resized TUI is restored', () => {
    const raw = '\x1b[?1049h12345678\x1b[3;1Habc好';
    const live = run(8, 4, [raw, [5, 4]]);
    const viewer = tracker(5, 4);
    viewer.restore(live.snapshot().bytes);
    expect(viewer.screenText()).toBe(live.screenText());
    for (const vt of [viewer, live]) vt.feed(Buffer.from('!'));
    expect(viewer.screenText()).toBe(live.screenText());
  });

  test('attaching between PTY writes does not interrupt a control sequence or UTF-8 character', () => {
    const bytes = Buffer.from('A\x1b[2;3H好');
    for (let i = 1; i < bytes.length; i++) {
      const live = tracker(10, 3);
      const viewer = tracker(10, 3);
      live.feed(bytes.subarray(0, i));
      viewer.restore(live.snapshot().bytes);
      viewer.feed(bytes.subarray(i));
      expect(viewer.screenText()).toBe('A\n  好');
    }
  });
});

describe('OSC 7501 program status', () => {
  const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

  test('parses Codex colon-separated root and dialog sub-record reports', () => {
    const vt = tracker(80, 24);
    // Startup dialog sub-record does not touch root status.
    const d0 = vt.feed(Buffer.from('\x1b]7501;state=blocked:app=codex:kind=permission:id=startup/trust\x1b\\'));
    expect(d0.statusChanged?.status).toBeNull();
    expect(d0.statusChanged?.records).toEqual({ 'startup/trust': { state: 'blocked', app: 'codex', kind: 'permission' } });
    expect(d0.statusChanged?.reported).toBe(true);
    expect(d0.statusChanged?.turn).toBe(0);

    const d1 = vt.feed(Buffer.from('\x1b]7501;state=clear:id=startup/trust\x1b\\'));
    expect(d1.statusChanged?.status).toBeNull();
    expect(d1.statusChanged?.records).toEqual({});

    const d2 = vt.feed(Buffer.from('\x1b]7501;state=idle:app=codex\x1b\\'));
    expect(d2.statusChanged?.status).toEqual({ state: 'idle', app: 'codex' });
    expect(d2.statusChanged?.turn).toBe(0);

    const d3 = vt.feed(Buffer.from('\x1b]7501;state=working:app=codex\x1b\\'));
    expect(d3.statusChanged?.status).toEqual({ state: 'working', app: 'codex' });
    expect(d3.statusChanged?.turn).toBe(0);

    // Leaving working increments turn on blocked, done, idle, error, and clear.
    const d4 = vt.feed(Buffer.from('\x1b]7501;state=blocked:app=codex:kind=question\x1b\\'));
    expect(d4.statusChanged?.status).toEqual({ state: 'blocked', app: 'codex', kind: 'question' });
    expect(d4.statusChanged?.turn).toBe(1);

    vt.feed(Buffer.from('\x1b]7501;state=working:app=codex\x1b\\'));
    const d5 = vt.feed(Buffer.from('\x1b]7501;state=done:app=codex\x1b\\'));
    expect(d5.statusChanged?.status).toEqual({ state: 'done', app: 'codex' });
    expect(d5.statusChanged?.turn).toBe(2);

    vt.feed(Buffer.from('\x1b]7501;state=working:app=codex\x1b\\'));
    const d6 = vt.feed(Buffer.from('\x1b]7501;state=idle:app=codex\x1b\\'));
    expect(d6.statusChanged?.turn).toBe(3);

    vt.feed(Buffer.from('\x1b]7501;state=working:app=codex\x1b\\'));
    const d7 = vt.feed(Buffer.from('\x1b]7501;state=error:app=codex\x1b\\'));
    expect(d7.statusChanged?.turn).toBe(4);

    vt.feed(Buffer.from('\x1b]7501;state=working:app=codex\x1b\\'));
    const d8 = vt.feed(Buffer.from('\x1b]7501;state=clear\x1b\\'));
    expect(d8.statusChanged?.status).toBeNull();
    expect(d8.statusChanged?.turn).toBe(5);
  });

  test('decodes base64 msg/title, enforces field rules, and clears sub-record trees', () => {
    const vt = tracker(80, 24);
    const unpaddedHello = b64('hello').replace(/=+$/, '');
    const cjkTitle = b64('思考中…');
    const d1 = vt.feed(
      Buffer.from(`\x1b]7501;state=working:app=codex:msg=${unpaddedHello}:title=${cjkTitle}:progress=50:kind=permission\x1b\\`),
    );
    expect(d1.statusChanged?.status).toEqual({ state: 'working', app: 'codex', msg: 'hello', title: '思考中…', progress: 50 });

    // Invalid base64, control characters, out-of-range progress, bad app and bad kind are dropped cleanly.
    const d2 = vt.feed(
      Buffer.from(`\x1b]7501;state=blocked:app=has space:kind=bogus:progress=150:msg=not!b64:title=${b64('hi\n\x1b[31m')}\x1b\\`),
    );
    expect(d2.statusChanged?.status).toEqual({ state: 'blocked' });

    // Hierarchical id clear removes exact id and descendants; root clear wipes all sub-records.
    vt.feed(Buffer.from('\x1b]7501;state=working:id=a/b\x1b\\\x1b]7501;state=working:id=a/c\x1b\\\x1b]7501;state=working:id=other\x1b\\'));
    const d3 = vt.feed(Buffer.from('\x1b]7501;state=clear:id=a\x1b\\'));
    expect(Object.keys(d3.statusChanged?.records ?? {})).toEqual(['other']);
    const d4 = vt.feed(Buffer.from('\x1b]7501;state=clear\x1b\\'));
    expect(d4.statusChanged?.status).toBeNull();
    expect(d4.statusChanged?.records).toEqual({});
  });

  test('rejects malformed reports, queries, semicolon syntax, and invalid ids without setting reported', () => {
    const vt = tracker(80, 24);
    for (const bad of [
      '',
      '?',
      'clear',
      'state=bogus:app=codex',
      'state=working;app=codex',
      'STATE=working',
      'state=WORKING',
      'state=working:id=/leading',
      'state=working:id=trailing/',
      'state=working:id=a//b',
      'state=working:id=',
      '{"state":"working"}',
    ]) {
      expect(parseOsc7501(bad)).toBeNull();
      const d = vt.feed(Buffer.from(`\x1b]7501;${bad}\x1b\\`));
      expect(d.statusChanged).toBeUndefined();
    }
    expect(vt.statusSnapshot()).toEqual({ status: null, status_ms: null, records: {}, reported: false, turn: 0 });
  });

  test('identifies interactive shells vs command/script wrappers', () => {
    expect(isInteractiveShell(['/bin/sh'])).toBe(true);
    expect(isInteractiveShell(['/bin/zsh', '-l'])).toBe(true);
    expect(isInteractiveShell(['-zsh'])).toBe(true);
    expect(isInteractiveShell(['/bin/bash', '--login', '-i'])).toBe(true);
    expect(isInteractiveShell(['/bin/bash', '--rcfile', '/tmp/rc'])).toBe(true);
    expect(isInteractiveShell(['/bin/sh', '-c', 'codex'])).toBe(false);
    expect(isInteractiveShell(['/bin/bash', '-lc', 'codex'])).toBe(false);
    expect(isInteractiveShell(['/bin/sh', '/tmp/script.sh'])).toBe(false);
    expect(isInteractiveShell(['codex', '--remote', 'ws://127.0.0.1:9000'])).toBe(false);
    expect(isInteractiveShell(null)).toBe(false);
  });
});
