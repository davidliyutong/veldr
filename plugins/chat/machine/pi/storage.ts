// Pi can append siblings from two writers without reporting a conflict.
// Only reopen a file in this chat's namespace, and hold its exclusive
// lock through the end of the agent's process group.
import { constants, realpathSync } from 'node:fs';
import { lstat, readdir, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { openNoLinksAsync, tryLock, unlock } from '../../../../backend/machine/sys/fs.ts';
import { piHeader } from '../../../../backend/machine/agents/pi.ts';
import { ensurePrivateDirSync } from '../../../../backend/shared/host/hostdirs.ts';
import { validSessionId } from '../../../../backend/shared/agents/kinds.ts';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { bridgeName } from './extension.ts';
import { failure } from './rpc.ts';

export class PiStorage {
  private readonly owners = new Map<string, Promise<void>>();
  private readonly base: string;
  constructor(base: string) {
    this.base = base;
  }

  private dir(chatId: string) {
    if (!chat.validChatID(chatId)) throw failure(chat.Code.BadRequest);
    const root = join(realpathSync(this.base), 'pi-chat');
    ensurePrivateDirSync(root);
    const dir = join(root, chatId);
    ensurePrivateDirSync(dir);
    return dir;
  }

  async acquire(chatId: string, id: string, cwd: string, resume: boolean) {
    if (!validSessionId(id)) throw failure(chat.Code.BadRequest);
    if (this.owners.has(chatId)) throw failure(chat.Code.Busy);
    const dir = this.dir(chatId);
    const file = join(dir, id + '.jsonl');
    const done = Promise.withResolvers<void>();
    this.owners.set(chatId, done.promise);
    const release = () => {
      this.owners.delete(chatId);
      done.resolve();
    };
    try {
      const flags = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      // Seed a v3 header with a private mode. This lets Pi open a known file
      // directly, without an ID-prefix search or a fallback to a new session.
      const fh = await openNoLinksAsync(file, flags | (resume ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600);
      let locked = false;
      const releaseFd = () => {
        if (locked) {
          unlock(fh.fd);
          locked = false;
        }
      };
      try {
        const stat = await fh.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0)
          throw failure(chat.Code.NotAllowed);
        if (!tryLock(fh.fd)) throw failure(chat.Code.Busy);
        locked = true;
        const project = realpathSync(cwd);
        if (resume) {
          const header = await piHeader(fh, id);
          if (header?.version !== 3 || header.cwd !== project) throw failure(chat.Code.Protocol);
        } else {
          if (stat.size !== 0) throw failure(chat.Code.Busy);
          await fh.writeFile(JSON.stringify({ type: 'session', version: 3, id, timestamp: new Date().toISOString(), cwd: project }) + '\n');
        }
        return {
          dir,
          file,
          close: async () => {
            releaseFd();
            await fh.close().finally(release);
          },
        };
      } catch (e) {
        releaseFd();
        await fh.close();
        throw e;
      }
    } catch (e) {
      release();
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw failure(chat.Code.NotFound);
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw failure(chat.Code.Busy);
      throw e;
    }
  }

  async forget(chatId: string) {
    await this.owners.get(chatId);
    const dir = this.dir(chatId);
    for (const name of await readdir(dir)) {
      if (!bridgeName.test(name) && (!name.endsWith('.jsonl') || !validSessionId(name.slice(0, -6)))) continue;
      const file = join(dir, name);
      if (!(await lstat(file)).isFile()) continue;
      await unlink(file);
    }
    await rmdir(dir);
  }
}
