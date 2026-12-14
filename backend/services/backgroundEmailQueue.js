/*
 * Serial background queue for outbound email work.
 * Keeps SMTP off request/worker hot paths without unbounded concurrency:
 * exactly one delivery job runs at a time, the rest wait in FIFO order.
 */
const queue = [];
let draining = false;
let idleWaiters = [];

function enqueue(job) {
  queue.push(job);
  setImmediate(drain);
}

function whenIdle() {
  if (!draining && !queue.length) return Promise.resolve();
  return new Promise(resolve => idleWaiters.push(resolve));
}

async function drain() {
  if (draining) return;
  draining = true;
  try {
    while (queue.length) {
      const job = queue.shift();
      try {
        await job();
      } catch (error) {
        console.error('Background email job failed:', error.message);
      }
    }
  } finally {
    draining = false;
    const waiters = idleWaiters;
    idleWaiters = [];
    waiters.forEach(resolve => resolve());
  }
}

module.exports = { enqueue, whenIdle };
