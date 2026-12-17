const ACTIONS = new Set(['refresh', 'update', 'host-claude-update']);

/**
 * Owns only the popover process started by this plugin. It starts hidden (`warm`) and stays between
 * clicks, which only show or hide it: starting AppKit for each click took one to two seconds on a
 * busy machine. It is sent each new state while hidden, so a click shows it filled in. `onAction`
 * gets its buttons ("refresh", "update", "host-claude-update"), and "shown" when a click shows it.
 */
export function createPopover(launch, onAction) {
  let child;
  let starting;
  let buffer = '';
  let generation = 0;
  let shown = false;
  // The state to show, kept for a process started later, and the line the running one was last sent.
  let latest;
  let sent;
  // A click came while it was starting: show it once it runs, once however many clicks.
  let wanted = false;

  const send = (line) => { if (child?.stdin?.writable) child.stdin.write(`${line}\n`); };
  const sendState = () => {
    if (latest === undefined) return;
    const line = JSON.stringify({ type: 'state', state: latest });
    if (line === sent) return;
    send(line);
    sent = line;
  };
  const stop = () => {
    generation++;
    shown = false;
    if (!child) return;
    const previous = child;
    child = undefined;
    previous.kill();
  };
  const attach = (started) => {
    child = started;
    buffer = '';
    sent = undefined;
    shown = false;
    const gone = () => { if (child === started) { child = undefined; shown = false; } };
    started.stdin?.on('error', () => {});
    started.on('error', gone);
    started.on('exit', gone);
    started.stdout?.on('data', (chunk) => {
      buffer += String(chunk);
      if (buffer.length > 4096) buffer = '';
      for (let n; (n = buffer.indexOf('\n')) >= 0;) {
        const line = buffer.slice(0, n);
        buffer = buffer.slice(n + 1);
        let said;
        try { said = JSON.parse(line); } catch { continue; }
        if (ACTIONS.has(said?.action)) onAction(said.action);
        else if (said?.event === 'shown' || said?.event === 'hidden') {
          shown = said.event === 'shown';
          if (shown) onAction('shown');
        }
      }
    });
  };
  /** Starts the process, hidden, unless it runs or is starting. */
  const start = () => {
    if (child) return Promise.resolve();
    if (!starting) {
      const startedGeneration = ++generation;
      starting = (async () => {
        try {
          const started = await launch();
          if (startedGeneration !== generation) {
            started.on('error', () => {});
            started.kill();
            return;
          }
          attach(started);
          sendState();
          if (wanted) send(JSON.stringify({ type: 'toggle' }));
        } finally {
          starting = undefined;
          wanted = false;
        }
      })();
    }
    return starting;
  };
  const update = (state) => {
    latest = state;
    sendState();
  };
  const toggle = async (state) => {
    latest = state;
    if (child) {
      sendState();
      send(JSON.stringify({ type: 'toggle' }));
      return;
    }
    // Started by this click, or already starting (ahead of it, or for an earlier click): shown once
    // it runs, and a failure to start is this click's.
    wanted = true;
    await start();
  };
  return { toggle, update, warm: start, stop, isOpen: () => shown };
}
