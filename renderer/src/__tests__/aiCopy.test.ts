// What the AI assistant, Settings › AI and chats say to people: what they
// get, without the product's internals (the hub, its database, engines and
// model formats, environment variables, checksums, the isolation gate) or
// absolute promises. Codes and keys may name internals; the text may not.

import { describe, expect, it } from 'vitest';
import { en as aiEn } from '../../../plugins/ai/ui/i18n/en';
import { zhCN as aiZh } from '../../../plugins/ai/ui/i18n/zh-CN';
import { en as sharedEn } from '../i18n/providers/en';
import { zhCN as sharedZh } from '../i18n/providers/zh-CN';
import { en as regEn } from '../../../plugins/providers/ui/i18n/en';
import { zhCN as regZh } from '../../../plugins/providers/ui/i18n/zh-CN';
import { en as chatEn } from '../../../plugins/chat/ui/i18n/en';
import { zhCN as chatZh } from '../../../plugins/chat/ui/i18n/zh-CN';

const INTERNALS =
  /\bHub\b|SQLite|SenseVoice|Silero|sherpa|\bFIM\b|SHA-256|_API_KEY|environment variable|环境变量|isolation|隔离|BCP-47|settings\.json/;
const ABSOLUTE = /绝不|绝对不|\bnever\b|\bstrictly\b|严格/i;

/** The endpoints a user may point an API provider at are named on purpose. */
const NAMES_SERVERS = new Set(['providers.fim.completions-suffix']);

describe('AI and chat copy', () => {
  for (const [name, dict] of Object.entries({ aiEn, aiZh, regEn, regZh, sharedEn, sharedZh, chatEn, chatZh })) {
    it(`${name} names no internals and makes no absolute promises`, () => {
      for (const [k, v] of Object.entries(dict as Record<string, string>)) {
        if (NAMES_SERVERS.has(k)) continue;
        expect(v, k).not.toMatch(INTERNALS);
        expect(v, k).not.toMatch(ABSOLUTE);
        if (!k.startsWith('providers.fim.')) expect(v, k).not.toMatch(/llama\.cpp/);
      }
    });
  }
});
