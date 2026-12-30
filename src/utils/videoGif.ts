/**
 * 動画 → GIF 変換の処理。
 * 動画から指定範囲のコマを取り出し(extractFrames)、gifworkerでGIF化(encodeGif)し、
 * サイズ上限が指定されたときは画質・FPS・解像度を段階的に落として収める(optimizeToSize)。
 */

export const MAX_FRAMES = 300;
export const MAX_OUTPUT_SIZE = 512;

/** src(canvas)を w x h に縮小/拡大する。縮小は半分ずつ行って荒れを抑える */
export const scaleCanvas = (src: HTMLCanvasElement, w: number, h: number): HTMLCanvasElement => {
  let cur = src;
  while (cur.width / 2 >= w && cur.height / 2 >= h) {
    const half = document.createElement("canvas");
    half.width = Math.floor(cur.width / 2);
    half.height = Math.floor(cur.height / 2);
    const hctx = half.getContext("2d");
    if (!hctx) throw new Error("Failed to get rendering context.");
    hctx.imageSmoothingQuality = "high";
    hctx.drawImage(cur, 0, 0, half.width, half.height);
    cur = half;
  }
  const out = document.createElement("canvas");
  out.width = w;
  out.height = h;
  const ctx = out.getContext("2d");
  if (!ctx) throw new Error("Failed to get rendering context.");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(cur, 0, 0, w, h);
  return out;
};

const seekTo = (video: HTMLVideoElement, t: number): Promise<void> => new Promise((resolve, reject) => {
  const onSeeked = () => {
    window.clearTimeout(timer);
    video.removeEventListener("seeked", onSeeked);
    resolve();
  };
  const timer = window.setTimeout(() => {
    video.removeEventListener("seeked", onSeeked);
    reject(new Error("動画のシークがタイムアウトしました"));
  }, 8000);
  video.addEventListener("seeked", onSeeked);
  video.currentTime = t;
});

export type Extracted = {
  frames: HTMLCanvasElement[], fps: number, width: number, height: number,
  /** 透明な部分を透明のまま出力する(省略時は透明にしない) */
  transparent?: boolean,
  /** コマごとの表示時間(ミリ秒)。省略時はすべて 1000 / fps */
  delays?: number[],
  /** 色数を減らしたときの荒れを、ディザで目立たなくする(容量は増える) */
  dither?: boolean,
};

/** 動画の [start, end] 秒から fps 間隔でコマを取り出し、width x height にして返す */
export const extractFrames = async (
  video: HTMLVideoElement,
  start: number,
  end: number,
  fps: number,
  width: number,
  height: number,
  onProgress?: (done: number, total: number) => void,
  isCancelled?: () => boolean,
): Promise<Extracted> => {
  const total = Math.max(1, Math.floor((end - start) * fps));
  const native = document.createElement("canvas");
  native.width = video.videoWidth;
  native.height = video.videoHeight;
  const nctx = native.getContext("2d", { willReadFrequently: true });
  if (!nctx) throw new Error("Failed to get rendering context.");
  const frames: HTMLCanvasElement[] = [];
  video.pause();
  for (let i = 0; i < total; i += 1) {
    if (isCancelled && isCancelled()) throw new Error("cancelled");
    // 末尾ちょうどだとシークに失敗する動画があるので、わずかに内側を指す
    const t = Math.min(start + i / fps, Math.max(0, video.duration - 0.001));
    // eslint-disable-next-line no-await-in-loop
    await seekTo(video, t);
    nctx.fillStyle = "#ffffff"; // 透明部分があっても白で埋める(GIFは動画なので不透明で扱う)
    nctx.fillRect(0, 0, native.width, native.height);
    nctx.drawImage(video, 0, 0, native.width, native.height);
    frames.push(scaleCanvas(native, width, height));
    if (onProgress) onProgress(i + 1, total);
  }
  return { frames, fps, width, height };
};

/** コマ列をGIFにする。colors=パレット色数、delayMs=1コマの表示時間 */
export const encodeGif = (
  frames: HTMLCanvasElement[],
  width: number,
  height: number,
  delayMs: number | number[],
  colors: number,
  transparent = false,
  diff = false,
  dither = false,
): Promise<Blob> => new Promise((resolve, reject) => {
  const worker = new Worker("./gifworker.js");
  worker.addEventListener("error", () => {
    worker.terminate();
    reject(new Error("GIFの生成に失敗しました"));
  });
  worker.postMessage({
    initialize: {
      width,
      height,
      delay: Array.isArray(delayMs) ? delayMs[0] : delayMs,
      transparent,
      colors,
      diff,
      dither,
    },
  });
  frames.forEach((f, i) => {
    const ctx = f.getContext("2d");
    if (!ctx) return;
    const { data } = ctx.getImageData(0, 0, width, height);
    worker.postMessage({ addFrame: data, frameDelay: Array.isArray(delayMs) ? delayMs[i] : delayMs });
  });
  worker.addEventListener("message", (res) => {
    worker.terminate();
    resolve(res.data);
  });
  worker.postMessage({ finish: true });
});

export type Step = { scale: number, colors: number, fpsFactor: number };

/** 画質の高い順。後ろほどファイルサイズが小さくなる */
export const QUALITY_STEPS: Step[] = [
  { scale: 1, colors: 256, fpsFactor: 1 },
  { scale: 1, colors: 128, fpsFactor: 1 },
  { scale: 1, colors: 64, fpsFactor: 1 },
  { scale: 1, colors: 64, fpsFactor: 0.75 },
  { scale: 0.85, colors: 64, fpsFactor: 0.75 },
  { scale: 0.85, colors: 48, fpsFactor: 0.75 },
  { scale: 0.7, colors: 48, fpsFactor: 0.75 },
  { scale: 0.7, colors: 32, fpsFactor: 0.6 },
  { scale: 0.55, colors: 32, fpsFactor: 0.6 },
  { scale: 0.55, colors: 32, fpsFactor: 0.5 },
  { scale: 0.4, colors: 32, fpsFactor: 0.5 },
  { scale: 0.3, colors: 32, fpsFactor: 0.4 },
];

/**
 * 隣り合う2つの段階(a: 高画質側, b: 低画質側)のあいだを細かく刻んだ段階を返す(高画質側から順)。
 * 「段階の間のちょうどよい設定」で、上限ぎりぎりまで画質を残すために使う。
 * 実際には同じ見た目になる段階(解像度固定のときの大きさ違いなど)は省く。
 */
export const interpolateSteps = (a: Step, b: Step, lockResolution: boolean, n = 4): Step[] => {
  const out: Step[] = [];
  const key = (s: Step) => `${lockResolution ? 1 : Math.round(s.scale * 100)}-${s.colors}-${Math.round(s.fpsFactor * 100)}`;
  const seen = new Set<string>([key(a), key(b)]);
  for (let i = 1; i <= n; i += 1) {
    const t = i / (n + 1);
    const step: Step = {
      scale: a.scale + (b.scale - a.scale) * t,
      colors: Math.max(2, Math.round(a.colors + (b.colors - a.colors) * t)),
      fpsFactor: a.fpsFactor + (b.fpsFactor - a.fpsFactor) * t,
    };
    const k = key(step);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(step);
    }
  }
  return out;
};

const THUMB = 32;
const scoreCache = new WeakMap<HTMLCanvasElement[], number[]>();

/** 各コマが「ひとつ前のコマからどれだけ変わったか」(小さい縮小画像での平均差)。先頭は 0 */
const frameChangeScores = (frames: HTMLCanvasElement[]): number[] => {
  const hit = scoreCache.get(frames);
  if (hit) return hit;
  const thumb = document.createElement("canvas");
  thumb.width = THUMB;
  thumb.height = THUMB;
  const tctx = thumb.getContext("2d", { willReadFrequently: true });
  const scores: number[] = [0];
  let prev: Uint8ClampedArray | null = null;
  frames.forEach((f) => {
    let cur: Uint8ClampedArray | null = null;
    if (tctx) {
      tctx.clearRect(0, 0, THUMB, THUMB);
      tctx.drawImage(f, 0, 0, THUMB, THUMB);
      cur = tctx.getImageData(0, 0, THUMB, THUMB).data;
    }
    if (prev && cur) {
      let sum = 0;
      for (let p = 0; p < cur.length; p += 1) sum += Math.abs(cur[p] - prev[p]);
      scores.push(sum / cur.length);
    } else if (prev) {
      scores.push(0);
    }
    prev = cur;
  });
  scoreCache.set(frames, scores);
  return scores;
};

/**
 * コマを outCount 枚に減らすとき、「ひとつ前から変化が小さいコマ」から先に捨てる。
 * 捨てたコマの分の時間は、前に残したコマを長く表示して補う(全体の長さは変わらない)。
 * 戻り値: 残すコマの番号(昇順)。先頭のコマは必ず残す。
 */
export const pickFrameIndices = (frames: HTMLCanvasElement[], outCount: number): number[] => {
  const n = frames.length;
  if (outCount >= n) return frames.map((_, i) => i);
  const scores = frameChangeScores(frames);
  const order = Array.from({ length: n - 1 }, (_, i) => i + 1)
    .sort((a, b) => (scores[a] - scores[b]) || (a - b));
  const drop = new Set(order.slice(0, n - Math.max(1, outCount)));
  const kept: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (!drop.has(i)) kept.push(i);
  }
  return kept;
};

export type EncodeResult = {
  blob: Blob,
  width: number,
  height: number,
  fps: number,
  colors: number,
  frameCount: number,
};

export const encodeWithStep = async (
  ex: Extracted,
  step: Step,
  lockResolution: boolean,
): Promise<EncodeResult> => {
  const scale = lockResolution ? 1 : step.scale;
  const w = Math.max(16, Math.round(ex.width * scale));
  const h = Math.max(16, Math.round(ex.height * scale));
  // コマの間引き: fpsFactor 倍のコマ数になるよう、変化の小さいコマから捨てる
  const f = Math.min(1, step.fpsFactor);
  const n = ex.frames.length;
  const outCount = Math.max(1, Math.floor((n - 1) * f) + 1);
  const kept = pickFrameIndices(ex.frames, outCount);
  const frameMs = 1000 / ex.fps;
  const picked: HTMLCanvasElement[] = kept.map((ix) => (
    scale === 1 ? ex.frames[ix] : scaleCanvas(ex.frames[ix], w, h)
  ));
  // 残したコマは、次に残したコマまでの時間(捨てたコマの分を含む)だけ表示する
  const delays = kept.map((ix, k) => {
    const next = k + 1 < kept.length ? kept[k + 1] : n;
    let sum = 0;
    for (let j = ix; j < next; j += 1) {
      sum += ex.delays && ex.delays[j] !== undefined ? ex.delays[j] : frameMs;
    }
    return Math.max(20, Math.round(sum));
  });
  const fps = (kept.length / n) * ex.fps;
  const blob = await encodeGif(picked, w, h, delays, step.colors, !!ex.transparent, true, !!ex.dither);
  return {
    blob, width: w, height: h, fps: Math.round(fps * 10) / 10, colors: step.colors, frameCount: picked.length,
  };
};

/** 試した設定とその結果(「試した設定」の一覧表示用) */
export type Trial = {
  width: number,
  height: number,
  colors: number,
  frameCount: number,
  bytes: number,
  /** 上限に収まったか */
  ok: boolean,
  /** 何回目の圧縮での試行か(「もう一度圧縮」を使ったとき) */
  pass?: number,
};

export type OptimizeOutcome = {
  result: EncodeResult, met: boolean, tried: number, trials: Trial[],
};

/**
 * maxBytes 以下になる最も画質の高い設定を探す(段階を二分探索)。
 * 最後の段階でも収まらなければ、最も小さい結果と met=false を返す。
 */
export const optimizeToSize = async (
  ex: Extracted,
  maxBytes: number,
  lockResolution: boolean,
  onTry?: (n: number) => void,
  isCancelled?: () => boolean,
): Promise<OptimizeOutcome> => {
  const cache = new Map<number, EncodeResult>();
  const trials: Trial[] = [];
  const record = (r: EncodeResult) => {
    trials.push({
      width: r.width,
      height: r.height,
      colors: r.colors,
      frameCount: r.frameCount,
      bytes: r.blob.size,
      ok: r.blob.size <= maxBytes,
    });
  };
  let tried = 0;
  const run = async (i: number): Promise<EncodeResult> => {
    const hit = cache.get(i);
    if (hit) return hit;
    if (isCancelled && isCancelled()) throw new Error("cancelled");
    const r = await encodeWithStep(ex, QUALITY_STEPS[i], lockResolution);
    record(r);
    tried += 1;
    if (onTry) onTry(tried);
    cache.set(i, r);
    return r;
  };
  const first = await run(0);
  if (first.blob.size <= maxBytes) return { result: first, met: true, tried, trials };
  const lastIx = QUALITY_STEPS.length - 1;
  const last = await run(lastIx);
  if (last.blob.size > maxBytes) return { result: last, met: false, tried, trials };
  let lo = 1;
  let hi = lastIx; // hi は条件を満たす
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    // eslint-disable-next-line no-await-in-loop
    const r = await run(mid);
    if (r.blob.size <= maxBytes) hi = mid; else lo = mid + 1;
  }
  // 見つかった段階(hi)と、ひとつ前の収まらなかった段階のあいだを細かく探して、上限ぎりぎりの画質にする
  let best = await run(hi);
  const mids = interpolateSteps(QUALITY_STEPS[hi - 1], QUALITY_STEPS[hi], lockResolution);
  let from = 0;
  let to = mids.length; // to は「条件を満たす」側(mids.length = hi そのもの)
  while (from < to) {
    if (isCancelled && isCancelled()) throw new Error("cancelled");
    const mid = Math.floor((from + to) / 2);
    // eslint-disable-next-line no-await-in-loop
    const r = await encodeWithStep(ex, mids[mid], lockResolution);
    record(r);
    tried += 1;
    if (onTry) onTry(tried);
    if (r.blob.size <= maxBytes) {
      to = mid;
      best = r;
    } else {
      from = mid + 1;
    }
  }
  return { result: best, met: true, tried, trials };
};
