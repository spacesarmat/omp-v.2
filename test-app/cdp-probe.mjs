// Test-only CDP probe: evaluate an expression in the test app's WebView.
// Usage: node cdp-probe.mjs "<expression>"
const expr = process.argv[2] || '1+1';
const listRes = await fetch('http://127.0.0.1:9222/json');
const targets = await listRes.json();
const page = targets.find((t) => t.type === 'page');
if (!page) {
  console.log('NO_PAGE_TARGETS ' + JSON.stringify(targets));
  process.exit(1);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
const send = (id, method, params) =>
  ws.send(JSON.stringify({ id, method, params }));
ws.addEventListener('open', () => {
  send(1, 'Runtime.evaluate', { expression: expr, returnByValue: true });
});
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id === 1) {
    // Runtime.evaluate reports a thrown expression as exceptionDetails
    // (and carries no .result.result). Surface the exception and exit
    // nonzero so shell callers can tell a failed evaluation apart from a
    // successful one (CodeRabbit finding, PR #18).
    const exception = msg.result && msg.result.exceptionDetails;
    if (exception) {
      const detail =
        (exception.exception && exception.exception.description) ||
        exception.text ||
        'unknown exception';
      console.log('EXCEPTION ' + detail);
      ws.close();
      process.exit(1);
    }
    const r = msg.result && msg.result.result;
    console.log('VALUE ' + (r ? (r.value !== undefined ? JSON.stringify(r.value) : JSON.stringify(r)) : JSON.stringify(msg)));
    ws.close();
    process.exit(0);
  }
});
setTimeout(() => {
  console.log('TIMEOUT');
  process.exit(1);
}, 8000);