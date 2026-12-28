// DeepSeek Harness：只认得出会话是谁的，别的都还没接。
import path from 'node:path';
import { existing, subdirs } from './common.mjs';

export default {
  id: 'dsh', label: 'DSH',
  sessions: { files: (home, id) => existing(subdirs(path.join(home, 'sessions')).map((dir) => path.join(dir, id))) },
};
