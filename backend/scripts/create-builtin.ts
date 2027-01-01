// Repository contributions use the same descriptor and fixed locations
// as discovery. This tool never loads the new implementation or runs a build.
import { mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { format } from 'prettier';
import { distribution, distributionPath, ordered } from './contributions.ts';

export async function createBuiltin(root: string, id: string, kind: string, write = false) {
  if (kind !== 'command' && kind !== 'panel') throw new Error('Expected command or panel');
  const panel = kind === 'panel';
  const manifest = {
    id,
    order: 100,
    ...(panel ? { panel: 'Blocks' } : {}),
    commands: ['showStatus'],
  };
  ordered([manifest]);
  const base = realpathSync(root);
  const check = () => {
    const target = join(base, 'plugins');
    if (realpathSync(target) !== target) throw new Error('Linked contribution root: plugins');
    if (readdirSync(target).some((name) => name.toLowerCase().replace(/\.tsx?$/, '') === id))
      throw new Error('Occupied contribution name in plugins');
  };
  check();
  const selection = distribution(base);
  selection.linked.push(id);
  selection.linked.sort();
  const policy = await format(JSON.stringify(selection), { parser: 'json', printWidth: 140 });
  const ui = 'plugins/' + id + '/ui';
  const files = new Map<string, string>();
  const add = async (path: string, source: string) => {
    files.set(ui + '/' + path, await format(source, { parser: 'typescript', singleQuote: true, printWidth: 140 }));
  };
  const title = id[0]!.toUpperCase() + id.slice(1);
  for (const zh of [false, true]) {
    const label = zh ? title + ' 示例' : title;
    await add(
      zh ? 'i18n/zh-CN.ts' : 'i18n/en.ts',
      `
      ${zh ? "import type {en} from './en'; export const zhCN:Record<keyof typeof en,string>" : 'export const en'}={
        '${id}.title':'${label}',
        '${id}.description':'${zh ? '显示插件的运行状态。' : 'Show the status of the built-in plugin.'}',
        '${id}.ready':'${zh ? title + ' 已就绪。' : title + ' is ready.'}',
        'command.${id}.showStatus':'${zh ? '显示 ' + title + ' 状态' : 'Show ' + title + ' Status'}',
        ${panel ? "'command.view.panel." + id + "':'" + (zh ? '显示 ' + label : 'Show ' + title) + "'," : ''}
      };
    `,
    );
  }
  await add(
    'commands.ts',
    `
    import { t } from '@host/i18n';
    import { showToast } from '@workspace/ui/toast';
    export const commands={showStatus:()=>{showToast(t('${id}.ready'));}};
  `,
  );
  if (panel)
    await add(
      'index.tsx',
      `
    import { t } from '@host/i18n';
    import { EmptyState } from '@workspace/ui';
    export default function ${title}Panel(){return <EmptyState>{t('${id}.ready')}</EmptyState>;}
  `,
    );
  await add(
    '__tests__/' + id + '.test.ts',
    `
    // @vitest-environment jsdom
    import {expect,it,vi} from 'vitest';
    import {builtins} from '../../../../renderer/src/plugin-host/builtins';
    import {allPlugins,definePlugins,${panel ? 'findPanel,' : ''}pluginCommand} from '../../../../renderer/src/plugin-host/registry';
    import * as toast from '@workspace/ui/toast';

    it('loads ${id} on demand and retires its command on unload', async()=>{
      const saved=[...allPlugins()];
      let delivered!:()=>void;
      const ready=new Promise<void>((resolve)=>{delivered=resolve;});
      const shown=vi.spyOn(toast,'showToast').mockImplementation(()=>{delivered(); return undefined;});
      try{
        definePlugins(builtins);
        const first=pluginCommand('${id}.showStatus')!;
        expect(shown).not.toHaveBeenCalled();
        first.run();
        await ready;
        expect(shown).toHaveBeenCalledTimes(1);
        ${panel ? "expect(findPanel('" + id + "','" + id + "')?.component).toBeDefined();" : ''}
        const active=pluginCommand('${id}.showStatus')!;
        definePlugins([]);
        expect(pluginCommand('${id}.showStatus')).toBeUndefined();
        first.run();
        active.run();
        expect(shown).toHaveBeenCalledTimes(1);
      }finally{
        shown.mockRestore();
        definePlugins(saved);
      }
    });
  `,
  );
  // Publish the descriptor last. If interrupted, partial sources never
  // become runnable. Exclusive creates preserve any concurrent work.
  files.set('plugins/' + id + '/manifest.json', await format(JSON.stringify(manifest), { parser: 'json', printWidth: 140 }));
  if (write) {
    check();
    for (const dir of ['plugins/' + id, ui, ui + '/__tests__', ui + '/i18n']) mkdirSync(join(base, dir));
    for (const [path, body] of files) writeFileSync(join(base, path), body, { flag: 'wx' });
    writeFileSync(join(base, distributionPath), policy);
  }
  return {
    id,
    kind,
    written: write,
    files: [...files.keys(), distributionPath],
    verify: ['make tokens', 'make check', 'pnpm -C renderer test ../plugins/' + id + '/ui/__tests__'],
  };
}
