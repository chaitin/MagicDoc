// All deadlines use the same monotonic clock. A read, cursor update or
// heartbeat must never consume the write deadline, even on a slow connection.
const quiet = 80, maxWait = 180, cursorInterval = 120;

export function scheduleSync({dirty, request, exchange, connected = () => false, receive, pollDelay, wait, status, conflict, disconnected}) {
  let shared = false, patch;
  let timer, running = false, stopped = false, composing = false;
  let writeAt = Infinity, firstEdit = Infinity, cursorAt = Infinity, lastSent = -Infinity;
  let readAt = 0, retryAt = 0, retry, resumeComposition, flushDone;
  const now = () => performance.now();

  function arm() {
    clearTimeout(timer);
    if (stopped || running || composing) return;
    // A buffered write already carries the cursor. A separate presence poll
    // could still be in flight when the write deadline arrives.
    const next = patch ? retryAt : Math.max(retryAt, Math.min(writeAt, readAt, writeAt === Infinity ? cursorAt : Infinity));
    timer = setTimeout(run, Math.max(0, Math.ceil(next - now())));
  }
  function changed(urgent = false) {
    if (stopped) return;
    const t = now();
    firstEdit = Math.min(firstEdit, t);
    if (urgent || flushDone) writeAt = 0;
    else if (writeAt > t) writeAt = Math.min(firstEdit + maxWait, t + quiet);
    status('正在保存');
    arm();
  }
  function cursor() {
    cursorAt = Math.min(cursorAt, lastSent + cursorInterval);
    arm();
  }
  function wake(reason) {
    if (reason === 'presence') {
      cursorAt = Math.min(cursorAt, Math.max(now() + 40, lastSent + cursorInterval));
      return arm();
    }
    // Keep one authenticated push even if a read or write is in flight.
    // Its base is checked after the reply and never overrides a lost ACK.
    if (reason?.body) patch = reason;
    else readAt = 0; // Reconnect and bare hints require an authenticated read.
    arm();
  }
  function composition(active) {
    composing = active;
    if (!active) {
      resumeComposition?.();
      resumeComposition = null;
    }
    arm();
  }
  function finish(ok) {
    flushDone?.resolve(ok);
    flushDone = null;
  }
  function stop() {
    stopped = true;
    clearTimeout(timer);
    resumeComposition?.();
    finish(false);
  }
  function flush() {
    if (stopped || composing) return Promise.resolve(false);
    retryAt = 0;
    if (!dirty()) {
      wake();
      return Promise.resolve(true);
    }
    if (!flushDone) {
      let resolve;
      const promise = new Promise(done => { resolve = done; });
      flushDone = {resolve, promise};
    }
    writeAt = 0;
    // Start before returning to the browser on pagehide/beforeunload.
    if (!running) run();
    return flushDone.promise;
  }
  async function run() {
    if (stopped || running || composing) return;
    running = true;
    try {
      await wait();
      if (stopped || composing) return;
      const t = now();
      const write = retry != null || (dirty() && writeAt <= t);
      const incoming = readAt > t && !retry ? patch : null;
      patch = null;
      readAt = Infinity;
      let body, result;
      if (incoming && !write) {
        body = request(false);
        if (incoming.from === body.version) result = incoming.body;
      }
      if (!result) {
        // For simultaneous writers, catch up in FIFO order before serializing
        // the document. Rebuild from the editor after applying the delta.
        if (write && !retry && shared && connected() && !flushDone) {
          const poll = request(false);
          const fresh = await exchange({...poll, turn:true});
          if (composing || stopped) {
            readAt = 0;
            return;
          }
          shared = !!fresh.shared;
          const state = receive(fresh, poll);
          if (state.behind || !dirty()) {
            readAt = 0;
            return;
          }
        }
        if (!retry && (write || !dirty())) writeAt = firstEdit = Infinity;
        cursorAt = Infinity;
        lastSent = now();
        body = retry ?? request(write);
        if (write) retry = body;
        result = await exchange(body);
      }
      // Another preedit can start after compositionend resolves the waiter
      // but before its continuation runs. Keep the same reply until idle.
      while (composing && !stopped) await new Promise(done => { resumeComposition = done; });
      if (stopped) return;
      retry = null;
      retryAt = 0;
      shared = !!result.shared;
      const {behind, remote} = receive(result, body);
      if (behind) readAt = 0;
      else {
        if (patch && patch.body.version <= result.version) patch = null;
        if (remote) {
          // Coalesce cursor remaps from a burst of remote edits. Local moves
          // still use cursor() and the next write always wins.
          cursorAt = Math.min(cursorAt, Math.max(now() + 80, lastSent + cursorInterval));
        }
      }
      if (!dirty()) {
        writeAt = firstEdit = Infinity;
        status('已保存');
        finish(true);
      } else {
        status('正在保存');
        // A stale base or a capped batch leaves previously due edits pending.
        if (writeAt === Infinity || flushDone) writeAt = 0;
      }
      readAt = Math.min(readAt, now() + pollDelay());
    } catch (error) {
      if (stopped) return;
      const code = error.status;
      if (code === 403 || code === 404 || code === 409) {
        stop();
        conflict(code);
        return;
      }
      if (code === 400 || code === 413) retry = null;
      finish(false);
      disconnected();
      status(code === 413 ? '文档过大，未保存' : dirty() ? '未保存' : '正在重连');
      retryAt = now() + 2000;
      readAt = retryAt;
      if (dirty()) writeAt = retryAt;
    } finally {
      running = false;
      arm();
    }
  }
  arm();
  return {changed, cursor, wake, flush, composition, stop};
}
