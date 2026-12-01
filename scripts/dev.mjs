import { spawn } from 'node:child_process';

const command = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const useProcessGroups = process.platform !== 'win32';
const children = [];
let stopping = false;

function stop(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) {
    if (!child.pid) continue;
    try {
      if (useProcessGroups) process.kill(-child.pid, 'SIGTERM');
      else child.kill('SIGTERM');
    } catch (error) {
      if (error.code !== 'ESRCH') console.error('停止开发服务失败:', error.message);
    }
  }
}

for (const script of ['dev:worker', 'dev:web']) {
  const child = spawn(command, ['run', script], { stdio: 'inherit', detached: useProcessGroups });
  children.push(child);
  child.on('error', (error) => {
    console.error(`无法启动 ${script}:`, error.message);
    stop(1);
  });
  child.on('exit', (code) => stop(code ?? 1));
}

process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
