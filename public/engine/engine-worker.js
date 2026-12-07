/*
 * Thin wrapper worker for Stockfish (GPL-3.0, see Copying.txt).
 * Usage: new Worker('engine/engine-worker.js#' + encodeURIComponent(absoluteWasmUrl))
 * stockfish.js reads the wasm URL from self.location.hash (this worker's hash).
 * The patch below falls back to ArrayBuffer instantiation when streaming compile
 * fails (e.g. the host serves .wasm without the application/wasm MIME type).
 */
(function () {
  var streaming = WebAssembly.instantiateStreaming;
  WebAssembly.instantiateStreaming = function (source, imports) {
    return Promise.resolve(source).then(function (response) {
      var copy = response.clone();
      var viaBuffer = function () {
        return copy.arrayBuffer().then(function (buf) {
          return WebAssembly.instantiate(buf, imports);
        });
      };
      if (typeof streaming !== 'function') return viaBuffer();
      return streaming.call(WebAssembly, response, imports).catch(viaBuffer);
    });
  };
})();
// When the worker script comes from a service-worker cache its location loses the #hash, and stockfish.js
// would fall back to '<this script>.wasm' (engine-worker.wasm). Point that fallback at the real file.
(function () {
  var f = self.fetch;
  self.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : input && input.url;
    if (url && /engine-worker\.wasm(?:[?#]|$)/.test(url)) input = new URL('./stockfish-18-lite-single.wasm', self.location.href).href;
    return f.call(self, input, init);
  };
})();
importScripts('./stockfish-18-lite-single.js');
