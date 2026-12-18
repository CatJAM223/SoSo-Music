const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
function createPeer(executable, root, notify = () => {}, timeout = 7000) {
  const child = spawn(executable, [], { cwd: root, windowsHide: true });
  let seq = 0;
  const pending = new Map();
  const events = [];
  child.stderr.resume();
  child.stdin.on('error', () => child.kill());
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.event === 'session') {
      events.push(message.session);
      notify(message.session);
    }
    const task = pending.get(message.id);
    if (!task) return;
    pending.delete(message.id);
    clearTimeout(task.timer);
    if (message.error) task.reject(Error(message.error));
    else task.resolve(message.result);
  });
  child.on('exit', (code) => {
    for (const task of pending.values()) {
      clearTimeout(task.timer);
      task.reject(Error('Native process exited: ' + code));
    }
    pending.clear();
  });
  return {
    child,
    events,
    request(op, payload) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Error('Native command timed out: ' + op));
        }, timeout);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(JSON.stringify({ id, op, payload }) + '\n');
      });
    },
  };
}
module.exports = { createPeer };
