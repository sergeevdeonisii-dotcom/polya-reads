'use strict';

// Bergamot uses instantiateStreaming. Older WebKit versions can instantiate
// the same non-threaded binary from bytes. Also accept static hosts which
// serve WASM as ordinary binary data.
if (typeof WebAssembly !== 'undefined') {
  const streaming = WebAssembly.instantiateStreaming?.bind(WebAssembly);
  WebAssembly.instantiateStreaming = async (input, imports) => {
    const response = await input;
    if (!response.ok) throw new Error('Translation engine download failed');
    const mime = response.headers.get('Content-Type')?.split(';')[0].trim();
    if (streaming && mime === 'application/wasm') return streaming(response, imports);
    return WebAssembly.instantiate(await response.arrayBuffer(), imports);
  };
}
importScripts('translator-worker.js');
