/**
 * Typed wrapper around a UCI engine (Stockfish 18 lite single-threaded WASM).
 *
 * - The message transport is injectable (`EngineTransport`), so the class can be
 *   unit-tested with a fake and driven in Node with the real engine.
 * - All commands run through a serial job queue: one `go` at a time, options and
 *   `position` are never interleaved with another job's search.
 * - Scores are normalised to WHITE's point of view (cp > 0 / mate > 0 = good for White).
 */

export interface EngineTransport {
  post(command: string): void;
  /** Register the single line listener. */
  onLine(listener: (line: string) => void): void;
  terminate?(): void;
}

export interface Score {
  /** Centipawns, White's point of view. Already-mated positions are reported as ±MATE_CP. */
  cp?: number;
  /** Moves to mate, White's point of view: >0 White mates, <0 Black mates. */
  mate?: number;
}

/** Centipawn value used for "checkmate already on the board". */
export const MATE_CP = 100000;

export interface PvLine extends Score {
  pv: string[];
  depth: number;
  multipv: number;
}

export interface AnalysisResult {
  lines: PvLine[];
  /** null when the position has no legal moves */
  bestmove: string | null;
}

export interface AnalyseOptions {
  depth?: number;
  movetime?: number;
  multipv?: number;
  /**
   * Analyses with the same key supersede each other: a new request cancels the
   * running/queued one with that key. Default 'analysis'.
   * Use distinct keys for independent consumers (e.g. 'review' vs live eval bar).
   */
  key?: string;
  signal?: AbortSignal;
  /** Called with the current lines on every `info ... pv` update. */
  onInfo?: (lines: PvLine[]) => void;
}

export interface BestMoveOptions {
  /** Target Elo. ≥ engine minimum (1320) → UCI_LimitStrength+UCI_Elo; below → Skill Level 0. */
  elo?: number;
  /** Explicit Skill Level 0..20 (ignored when elo is given). */
  skill?: number;
  movetime?: number;
  depth?: number;
  signal?: AbortSignal;
}

export interface UciOption {
  name: string;
  type: string;
  default?: string;
  min?: number;
  max?: number;
}

export interface EngineInfo {
  name: string;
  options: Record<string, UciOption>;
  /** Supported UCI_Elo range, if the engine supports UCI_LimitStrength. */
  eloRange?: { min: number; max: number };
}

export class EngineCancelledError extends Error {
  constructor(message = 'Анализ отменён') {
    super(message);
    this.name = 'EngineCancelledError';
  }
}

export function isCancelled(e: unknown): e is EngineCancelledError {
  return e instanceof EngineCancelledError;
}

/** Parse a UCI `info` line. Returns null for lines without a score (pv may be empty, e.g. `info depth 0 score mate 0`). Scores are side-to-move POV. */
export function parseInfo(line: string): (PvLine & { bound?: 'lower' | 'upper' }) | null {
  if (!line.startsWith('info ') || !line.includes(' score ')) return null;
  const t = line.split(/\s+/);
  let depth = 0;
  let multipv = 1;
  let cp: number | undefined;
  let mate: number | undefined;
  let bound: 'lower' | 'upper' | undefined;
  let pv: string[] = [];
  for (let i = 1; i < t.length; i++) {
    switch (t[i]) {
      case 'depth':
        depth = Number(t[++i]);
        break;
      case 'multipv':
        multipv = Number(t[++i]);
        break;
      case 'score': {
        const kind = t[++i];
        const v = Number(t[++i]);
        if (kind === 'cp') cp = v;
        else if (kind === 'mate') mate = v;
        if (t[i + 1] === 'lowerbound' || t[i + 1] === 'upperbound') {
          bound = t[++i] === 'lowerbound' ? 'lower' : 'upper';
        }
        break;
      }
      case 'pv':
        pv = t.slice(i + 1).filter(Boolean);
        i = t.length;
        break;
    }
  }
  if (cp === undefined && mate === undefined) return null;
  return { depth, multipv, cp, mate, pv, bound };
}

/** Convert a side-to-move score into White's point of view. `mate 0` (side to move is mated) becomes ±MATE_CP. */
export function toWhitePov(score: Score, whiteToMove: boolean): Score {
  const sign = whiteToMove ? 1 : -1;
  if (score.mate !== undefined) {
    if (score.mate === 0) return { cp: -sign * MATE_CP };
    return { mate: sign * score.mate };
  }
  return { cp: sign * (score.cp ?? 0) };
}

function sideToMoveIsWhite(fen: string): boolean {
  return fen.split(/\s+/)[1] !== 'b';
}

interface Job {
  key?: string;
  cancelled: boolean;
  /** true once its `go` has been sent */
  searching: boolean;
  /** handshake jobs (uci/isready) are never cancelled */
  cancellable: boolean;
  run: () => Promise<void>;
  cancel: () => void;
}

export const ENGINE_MIN_ELO_FALLBACK = 1320;

export class Engine {
  private transport: EngineTransport;
  private listener: ((line: string) => void) | null = null;
  private queue: Job[] = [];
  private current: Job | null = null;
  private initPromise: Promise<EngineInfo> | null = null;
  private sentOptions = new Map<string, string>();
  info: EngineInfo | null = null;

  constructor(transport: EngineTransport) {
    this.transport = transport;
    transport.onLine((line) => this.listener?.(line));
  }

  /**
   * `uci` + `isready` handshake. Idempotent. Rejects after `timeoutMs` if the engine never
   * answers (e.g. the .wasm failed to load) — the UI should then show «Движок недоступен».
   */
  init(timeoutMs = 30000): Promise<EngineInfo> {
    if (!this.initPromise) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Движок не запустился')), timeoutMs);
      });
      this.initPromise = Promise.race([this.handshake(), timeout]).finally(() => clearTimeout(timer));
    }
    return this.initPromise;
  }

  private handshake(): Promise<EngineInfo> {
    return this.enqueue<EngineInfo>(undefined, (_job, resolve) => {
      const options: Record<string, UciOption> = {};
      let name = 'UCI engine';
      this.listener = (line) => {
        if (line.startsWith('id name ')) name = line.slice(8).trim();
        else if (line.startsWith('option name ')) {
          const opt = parseOption(line);
          if (opt) options[opt.name] = opt;
        } else if (line === 'uciok') {
          this.waitReady(() => {
            const elo = options['UCI_Elo'];
            const info: EngineInfo = {
              name,
              options,
              eloRange:
                options['UCI_LimitStrength'] && elo && elo.min !== undefined && elo.max !== undefined
                  ? { min: elo.min, max: elo.max }
                  : undefined,
            };
            this.info = info;
            resolve(info);
          });
        }
      };
      this.transport.post('uci');
    });
  }

  /** `ucinewgame` (clears hash) — call when a new game starts. */
  async newGame(): Promise<void> {
    await this.init();
    return this.enqueue<void>(undefined, (_job, resolve) => {
      this.transport.post('ucinewgame');
      this.waitReady(() => resolve());
    });
  }

  /**
   * Analyse a position. Resolves with lines sorted by multipv (best first), scores
   * from White's POV. Rejects with EngineCancelledError when superseded or aborted.
   */
  async analyse(fen: string, opts: AnalyseOptions = {}): Promise<AnalysisResult> {
    await this.init();
    const key = opts.key ?? 'analysis';
    this.cancelKey(key);
    const multipv = Math.max(1, opts.multipv ?? 1);
    const white = sideToMoveIsWhite(fen);
    return this.enqueue<AnalysisResult>(key, (job, resolve) => {
      this.setOptions({ UCI_LimitStrength: 'false', 'Skill Level': '20', MultiPV: String(multipv) });
      this.transport.post(`position fen ${fen}`);
      const lines = new Map<number, PvLine>();
      const sorted = () => [...lines.values()].sort((a, b) => a.multipv - b.multipv);
      this.listener = (line) => {
        const parsed = parseInfo(line);
        if (parsed) {
          if (parsed.bound && lines.has(parsed.multipv)) return;
          lines.set(parsed.multipv, {
            pv: parsed.pv,
            depth: parsed.depth,
            multipv: parsed.multipv,
            ...toWhitePov(parsed, white),
          });
          if (!job.cancelled) opts.onInfo?.(sorted());
        } else if (line.startsWith('bestmove')) {
          const bm = line.split(/\s+/)[1];
          resolve({ lines: sorted(), bestmove: !bm || bm === '(none)' ? null : bm });
        }
      };
      this.transport.post(goCommand(opts.depth, opts.movetime, 12));
      job.searching = true;
    }, opts.signal);
  }

  /** Best move at (optionally) limited strength. Resolves null when there are no legal moves. */
  async bestMove(fen: string, opts: BestMoveOptions = {}): Promise<string | null> {
    await this.init();
    return this.enqueue<string | null>(undefined, (job, resolve) => {
      this.setOptions({ MultiPV: '1', ...this.strengthOptions(opts) });
      this.transport.post(`position fen ${fen}`);
      this.listener = (line) => {
        if (line.startsWith('bestmove')) {
          const bm = line.split(/\s+/)[1];
          resolve(!bm || bm === '(none)' ? null : bm);
        }
      };
      this.transport.post(goCommand(opts.depth, opts.movetime ?? (opts.depth ? undefined : 500)));
      job.searching = true;
    }, opts.signal, true);
  }

  /** Cancel everything: running search is stopped, queued jobs rejected with EngineCancelledError. */
  stop(): void {
    this.queue = this.queue.filter((j) => {
      if (j.cancellable) j.cancel();
      return !j.cancellable;
    });
    if (this.current?.cancellable) this.current.cancel();
  }

  destroy(): void {
    this.stop();
    try {
      this.transport.post('quit');
    } catch {
      /* ignore */
    }
    this.transport.terminate?.();
  }

  // ---------------------------------------------------------------- internals

  private strengthOptions(opts: BestMoveOptions): Record<string, string> {
    const range = this.info?.eloRange;
    if (opts.elo !== undefined) {
      if (range && opts.elo >= range.min) {
        return { UCI_LimitStrength: 'true', UCI_Elo: String(Math.min(range.max, Math.round(opts.elo))), 'Skill Level': '20' };
      }
      // Below the engine's UCI_Elo floor (or no UCI_Elo support): approximate with Skill Level.
      const skill = range ? 0 : Math.max(0, Math.min(20, Math.round((opts.elo - 1320) / 90)));
      return { UCI_LimitStrength: 'false', 'Skill Level': String(skill) };
    }
    if (opts.skill !== undefined) {
      return { UCI_LimitStrength: 'false', 'Skill Level': String(Math.max(0, Math.min(20, Math.round(opts.skill)))) };
    }
    return { UCI_LimitStrength: 'false', 'Skill Level': '20' };
  }

  private setOptions(opts: Record<string, string>): void {
    for (const [name, value] of Object.entries(opts)) {
      if (this.info && !this.info.options[name]) continue; // unsupported by this build
      if (this.sentOptions.get(name) === value) continue;
      this.transport.post(`setoption name ${name} value ${value}`);
      this.sentOptions.set(name, value);
    }
  }

  private waitReady(done: () => void): void {
    this.listener = (line) => {
      if (line === 'readyok') done();
    };
    this.transport.post('isready');
  }

  private cancelKey(key: string): void {
    this.queue = this.queue.filter((j) => {
      if (j.key === key) {
        j.cancel();
        return false;
      }
      return true;
    });
    if (this.current?.key === key) this.current.cancel();
  }

  /**
   * Queue a job. `start` must eventually call `resolve` (after `bestmove`/`readyok`).
   * A cancelled job that is searching gets `stop`; its caller is rejected immediately,
   * but the queue only moves on once the engine has answered.
   */
  private enqueue<T>(
    key: string | undefined,
    start: (job: Job, resolve: (v: T) => void) => void,
    signal?: AbortSignal,
    cancellableDefault = false,
  ): Promise<T> {
    return new Promise<T>((outerResolve, outerReject) => {
      if (signal?.aborted) {
        outerReject(new EngineCancelledError());
        return;
      }
      let settled = false;
      const settle = (fn: () => void) => {
        if (!settled) {
          settled = true;
          fn();
        }
      };
      const job: Job = {
        key,
        cancelled: false,
        searching: false,
        cancellable: !!signal || key !== undefined || cancellableDefault,
        cancel: () => {
          if (job.cancelled) return;
          job.cancelled = true;
          if (job.searching && this.current === job) this.transport.post('stop');
          settle(() => outerReject(new EngineCancelledError()));
        },
        run: () =>
          new Promise<void>((done) => {
            start(job, (v) => {
              this.listener = null;
              settle(() => outerResolve(v));
              done();
            });
          }),
      };
      signal?.addEventListener('abort', () => {
        this.queue = this.queue.filter((j) => j !== job);
        job.cancel();
      });
      this.queue.push(job);
      this.pump();
    });
  }

  private pump(): void {
    if (this.current) return;
    const next = this.queue.shift();
    if (!next) return;
    this.current = next;
    next.run().then(() => {
      this.current = null;
      this.pump();
    });
  }
}

function goCommand(depth?: number, movetime?: number, defaultDepth?: number): string {
  if (depth && movetime) return `go depth ${depth} movetime ${movetime}`;
  if (depth) return `go depth ${depth}`;
  if (movetime) return `go movetime ${movetime}`;
  return defaultDepth ? `go depth ${defaultDepth}` : 'go movetime 1000';
}

function parseOption(line: string): UciOption | null {
  const m = /^option name (.+?) type (\S+)(.*)$/.exec(line);
  if (!m) return null;
  const opt: UciOption = { name: m[1], type: m[2] };
  const rest = m[3];
  const def = /default (.*?)(?: min | max | var |$)/.exec(rest);
  if (def) opt.default = def[1];
  const min = / min (-?\d+)/.exec(rest);
  const max = / max (-?\d+)/.exec(rest);
  if (min) opt.min = Number(min[1]);
  if (max) opt.max = Number(max[1]);
  return opt;
}

// ------------------------------------------------------------------ browser

/** URL of the engine files, resolved against document.baseURI so the app works under any served sub-path. */
export function engineUrls(base: string = typeof document !== 'undefined' ? document.baseURI : '') {
  const js = new URL('./engine/stockfish-18-lite-single.js', base).href;
  const wasm = new URL('./engine/stockfish-18-lite-single.wasm', base).href;
  const wrapper = new URL('./engine/engine-worker.js', base).href;
  return { js, wasm, wrapper };
}

/**
 * Web Worker transport. The worker script is our tiny wrapper (public/engine/engine-worker.js)
 * which adds an ArrayBuffer fallback for `WebAssembly.instantiateStreaming` (in case the host
 * serves .wasm without `application/wasm`) and then importScripts() Stockfish.
 * The absolute wasm URL is passed in the location hash — that is how stockfish.js locates
 * its .wasm inside a worker (`self.location.hash` → decodeURIComponent).
 */
export function createWorkerTransport(base?: string): EngineTransport {
  const { wasm, wrapper } = engineUrls(base);
  const url = `${wrapper}#${encodeURIComponent(wasm)}`;
  const worker = new Worker(url);
  let listener: ((line: string) => void) | null = null;
  worker.onmessage = (e: MessageEvent) => {
    if (typeof e.data === 'string') {
      for (const l of e.data.split('\n')) if (l) listener?.(l);
    }
  };
  worker.onerror = (e) => {
    // handled: init() times out and the UI shows «Движок недоступен» (no uncaught error in the console)
    e.preventDefault();
    listener?.(`info string worker error: ${e.message}`);
  };
  return {
    post: (cmd) => worker.postMessage(cmd),
    onLine: (l) => {
      listener = l;
    },
    terminate: () => worker.terminate(),
  };
}

/** Convenience: engine backed by a Web Worker. */
export function createEngine(base?: string): Engine {
  return new Engine(createWorkerTransport(base));
}
