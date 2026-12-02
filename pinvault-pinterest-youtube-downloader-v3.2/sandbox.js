// PinVault — isolated evaluator for YouTube's player cipher code.
// MV3 forbids eval() on normal extension pages, so YouTube.js hands the
// extracted signature / "n" functions to this sandboxed page instead. The
// sandbox has no access to chrome.* APIs or extension storage.

window.addEventListener('message', (event) => {
  const { id, code } = event.data || {};
  if (typeof id !== 'number' || typeof code !== 'string') return;

  let reply;
  try {
    const result = new Function(code)();
    reply = {
      id,
      result: {
        sig: typeof result?.sig === 'string' ? result.sig : undefined,
        n: typeof result?.n === 'string' ? result.n : undefined,
      },
    };
  } catch (err) {
    reply = { id, error: String(err?.message || err) };
  }
  event.source.postMessage(reply, '*');
});
