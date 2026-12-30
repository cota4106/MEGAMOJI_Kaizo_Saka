import { decodeGif } from "./gifDecode";
import {
  Extracted, optimizeToSize, scaleCanvas, EncodeResult, Trial,
} from "./videoGif";

export type CompressOutcome = {
  blob: Blob,
  /** 拡張子(gif / png) */
  ext: string,
  width: number,
  height: number,
  animated: boolean,
  frameCount: number,
  met: boolean,
  /** 何回圧縮したか(「もう一度圧縮」を使わなければ 1) */
  passes: number,
  /** 試した設定の一覧(静止画では空)。「もう一度圧縮」のときは、各回の分を続けて並べる */
  trials: Trial[],
};

export type CompressOptions = {
  /** 圧縮後の「長辺」のピクセル数。元より大きい値のときは元の大きさのまま(拡大はしない) */
  maxLongSide?: number | null,
  /** 1回で上限に収まらなかったら、圧縮後のGIFをもう一度圧縮する(アニメGIFのみ) */
  repeat?: boolean,
  /** ディザで色の荒れを抑える(容量は増える) */
  dither?: boolean,
};

/** 繰り返し圧縮の最大回数 */
export const MAX_PASSES = 6;

/** 長辺が maxLongSide になる倍率(拡大はしない)。指定なしなら 1 */
const fitScale = (w: number, h: number, maxLongSide: number | null | undefined): number => {
  if (!maxLongSide || !globalThis.isFinite(maxLongSide) || maxLongSide < 1) return 1;
  return Math.min(1, maxLongSide / Math.max(w, h));
};

const flattenOnWhite = (src: HTMLCanvasElement): HTMLCanvasElement => {
  const c = document.createElement("canvas");
  c.width = src.width;
  c.height = src.height;
  const ctx = c.getContext("2d");
  if (!ctx) throw new Error("Failed to get rendering context.");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(src, 0, 0);
  return c;
};

/** 半分以上透明なピクセルが1つでもあるか */
const hasTransparency = (frames: HTMLCanvasElement[]): boolean => frames.some((c) => {
  const ctx = c.getContext("2d");
  if (!ctx) return false;
  const { data } = ctx.getImageData(0, 0, c.width, c.height);
  for (let p = 3; p < data.length; p += 4) {
    if (data[p] < 128) return true;
  }
  return false;
});

const canvasToPng = (c: HTMLCanvasElement): Promise<Blob> => new Promise((resolve, reject) => {
  c.toBlob((b) => (b ? resolve(b) : reject(new Error("PNGの生成に失敗しました"))), "image/png");
});

const loadImage = (file: File): Promise<HTMLImageElement> => new Promise((resolve, reject) => {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(url);
    resolve(img);
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    reject(new Error("画像を読み込めませんでした"));
  };
  img.src = url;
});

const SCALES = [1, 0.85, 0.7, 0.55, 0.4, 0.3, 0.2];

/** 静止画: 透明を保ったまま、PNGのまま縮小して上限以下を探す */
const compressStatic = async (
  file: File,
  maxBytes: number,
  lockResolution: boolean,
  maxLongSide: number | null = null,
): Promise<CompressOutcome> => {
  const img = await loadImage(file);
  let base = document.createElement("canvas");
  base.width = img.naturalWidth;
  base.height = img.naturalHeight;
  const bctx = base.getContext("2d");
  if (!bctx) throw new Error("Failed to get rendering context.");
  bctx.drawImage(img, 0, 0);
  const fit = fitScale(base.width, base.height, maxLongSide);
  if (fit < 1) {
    base = scaleCanvas(base, Math.max(1, Math.round(base.width * fit)), Math.max(1, Math.round(base.height * fit)));
  }
  let last: { blob: Blob, w: number, h: number } | null = null;
  const scales = lockResolution ? [1] : SCALES;
  for (let i = 0; i < scales.length; i += 1) {
    const w = Math.max(16, Math.round(base.width * scales[i]));
    const h = Math.max(16, Math.round(base.height * scales[i]));
    const c = scales[i] === 1 ? base : scaleCanvas(base, w, h);
    // eslint-disable-next-line no-await-in-loop
    const blob = await canvasToPng(c);
    last = { blob, w, h };
    if (blob.size <= maxBytes) {
      return {
        blob, ext: "png", width: w, height: h, animated: false, frameCount: 1, met: true, passes: 1, trials: [],
      };
    }
  }
  const l = last as { blob: Blob, w: number, h: number };
  return {
    blob: l.blob, ext: "png", width: l.w, height: l.h, animated: false, frameCount: 1, met: false, passes: 1, trials: [],
  };
};

/** アニメGIF: 画質・コマ数・大きさを段階的に落として上限以下を探す */
const compressAnimated = async (
  file: File,
  maxBytes: number,
  lockResolution: boolean,
  onTry?: (n: number) => void,
  maxLongSide: number | null = null,
  dither = false,
): Promise<CompressOutcome> => {
  const buffer = await file.arrayBuffer();
  const decoded = await decodeGif(buffer);
  const avgDelay = decoded.frames.reduce((s, f) => s + f.delay, 0) / decoded.frames.length;
  // 透明な部分がある場合は透明のまま出力し、無い場合だけ白地にならすだけ(見た目は同じ)
  const transparent = hasTransparency(decoded.frames.map((f) => f.canvas));
  const fit = fitScale(decoded.width, decoded.height, maxLongSide);
  const outW = Math.max(1, Math.round(decoded.width * fit));
  const outH = Math.max(1, Math.round(decoded.height * fit));
  const prepared = decoded.frames.map((f) => (transparent ? f.canvas : flattenOnWhite(f.canvas)));
  const ex: Extracted = {
    transparent,
    dither,
    frames: fit < 1 ? prepared.map((c) => scaleCanvas(c, outW, outH)) : prepared,
    fps: 1000 / Math.max(avgDelay, 20),
    delays: decoded.frames.map((f) => Math.max(20, f.delay)),
    width: outW,
    height: outH,
  };
  const outcome = await optimizeToSize(ex, maxBytes, lockResolution, onTry);
  const r: EncodeResult = outcome.result;
  return {
    blob: r.blob,
    ext: "gif",
    width: r.width,
    height: r.height,
    animated: true,
    frameCount: r.frameCount,
    met: outcome.met,
    passes: 1,
    trials: outcome.trials.map((t) => ({ ...t, pass: 1 })),
  };
};

export const isAnimatedGifFile = async (file: File): Promise<boolean> => {
  if (file.type !== "image/gif") return false;
  try {
    const decoded = await decodeGif(await file.arrayBuffer());
    return decoded.frames.length > 1;
  } catch (_) {
    return false;
  }
};

export const compressImageFile = async (
  file: File,
  maxBytes: number,
  lockResolution: boolean,
  onTry?: (n: number) => void,
  options: CompressOptions = {},
): Promise<CompressOutcome> => {
  const maxLongSide = options.maxLongSide ?? null;
  if (!(await isAnimatedGifFile(file))) {
    return compressStatic(file, maxBytes, lockResolution, maxLongSide);
  }
  let total = 0;
  const count = (n: number) => {
    if (onTry) onTry(total + n);
  };
  let best = await compressAnimated(
    file,
    maxBytes,
    lockResolution,
    count,
    maxLongSide,
    !!options.dither,
  );
  if (!options.repeat) {
    return best;
  }
  // 収まらなかったら、圧縮後のGIFを元にもう一度圧縮する(小さくならなくなるか、最大回数で止める)
  while (!best.met && best.passes < MAX_PASSES) {
    total += 20; // 試行回数の表示が戻らないように、1回ごとに十分大きな値を足す
    const next = new File([best.blob], "pass.gif", { type: "image/gif" });
    // eslint-disable-next-line no-await-in-loop
    const o = await compressAnimated(next, maxBytes, lockResolution, count, null, !!options.dither);
    if (o.blob.size >= best.blob.size * 0.98) {
      break; // これ以上小さくならない
    }
    best = { ...o, passes: best.passes + 1, trials: [...best.trials, ...o.trials.map((t) => ({ ...t, pass: best.passes + 1 }))],
    };
  }
  return best;
};
