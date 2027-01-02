/*
 * MEGAMOJIの一部のエフェクトについて、強さ(周波数・振幅)を元画像なしで逆算する。
 * 1コマ目(keyframe = 0)を手がかりに、候補の値で各コマを作り直して見比べる。
 * エフェクトが1つだけかかっている場合が対象。
 */
import easingLinear from "../easings/linear";
import easingStopNGo from "../easings/stopngo";
import easingExponent from "../easings/exponent";
import easingBounce from "../easings/bounce";

export type EffectEstimate = {
  effect: string,
  params: { key: string, label: string, value: string }[],
  easing: string,
  match: number, // コマの変化のうち、再現できた割合(0〜1)
  restored: HTMLCanvasElement | null, // 1コマ目の歪みを戻した絵(ウェイヴのみ)
};

export type SpeedEstimate = { label: string, detail: string };

/**
 * MEGAMOJIの「速さ」は1コマの表示時間から分かる
 * (コマ送り・ゆっくり・ふつう・はやい = 0.14・0.09・0.06・0.02秒 × 14コマ)
 */
export const estimateSpeed = (delays: number[]): SpeedEstimate | null => {
  if (delays.length !== 14 || Math.min(...delays) !== Math.max(...delays)) return null;
  const names: Record<number, string> = {
    140: "コマ送り", 90: "ゆっくり", 60: "ふつう", 20: "はやい",
  };
  const label = names[delays[0]];
  return label ? { label, detail: `1コマ${delays[0] / 1000}秒 × 14コマ` } : null;
};

/** ウェイヴで列ごとに上下へずれた1コマ目を、元の形に戻す */
const unwave = (
  first: HTMLCanvasElement,
  f: number,
  a: number,
  k0: number,
): HTMLCanvasElement => {
  const { width: w, height: h } = first;
  const out = document.createElement("canvas");
  out.width = w;
  out.height = h;
  const ctx = out.getContext("2d");
  if (!ctx) throw new Error("Failed to get rendering context.");
  for (let x = 0; x < w; x += 1) {
    const shift = a * 2 * h * Math.sin((k0 + 0.25 + (x + 0.5) / (2 * w)) * f * Math.PI * 2);
    ctx.drawImage(first, x, 0, 1, h, x, shift, 1, h);
  }
  return out;
};

const EASINGS = [
  { label: "スルスル", fn: easingLinear },
  { label: "シュッシュ", fn: easingStopNGo },
  { label: "ニュルニュル", fn: easingExponent },
  { label: "ボテボテ", fn: easingBounce },
];

type Image3 = { w: number, h: number, data: Float32Array };

/** 背景色の上に重ねたRGBにする */
const toImage = (canvas: HTMLCanvasElement, bg: number[]): Image3 => {
  const size = Math.min(1, 128 / Math.max(canvas.width, canvas.height));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(canvas.width * size));
  c.height = Math.max(1, Math.round(canvas.height * size));
  const ctx = c.getContext("2d");
  if (!ctx) throw new Error("Failed to get rendering context.");
  ctx.drawImage(canvas, 0, 0, c.width, c.height);
  const src = ctx.getImageData(0, 0, c.width, c.height).data;
  const data = new Float32Array(c.width * c.height * 3);
  for (let i = 0; i < c.width * c.height; i += 1) {
    const a = src[i * 4 + 3] / 255;
    for (let k = 0; k < 3; k += 1) data[i * 3 + k] = src[i * 4 + k] * a + bg[k] * (1 - a);
  }
  return { w: c.width, h: c.height, data };
};

/** 出力の画素(x, y)が、元の絵のどこから来るかを返す */
type Mapping = (x: number, y: number) => [number, number];

/**
 * frame の画素と、mapping で first から取ってきた画素との差の平均。
 * 元の絵の外から来る画素は分からないので比べない。比べられる画素が少なすぎれば null
 */
const difference = (
  frame: Image3,
  first: Image3,
  map: Mapping,
  step: number,
): number | null => {
  const { w, h } = frame;
  let sum = 0;
  let n = 0;
  let all = 0;
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      all += 1;
      const [sx, sy] = map(x, y);
      if (sx >= 0 && sy >= 0 && sx <= w - 1 && sy <= h - 1) {
        const x0 = Math.floor(sx);
        const y0 = Math.floor(sy);
        const fx = sx - x0;
        const fy = sy - y0;
        const x1 = Math.min(x0 + 1, w - 1);
        const y1 = Math.min(y0 + 1, h - 1);
        for (let k = 0; k < 3; k += 1) {
          const top = first.data[(y0 * w + x0) * 3 + k] * (1 - fx)
            + first.data[(y0 * w + x1) * 3 + k] * fx;
          const bottom = first.data[(y1 * w + x0) * 3 + k] * (1 - fx)
            + first.data[(y1 * w + x1) * 3 + k] * fx;
          sum += Math.abs(frame.data[(y * w + x) * 3 + k] - (top * (1 - fy) + bottom * fy));
        }
        n += 1;
      }
    }
  }
  return n > all * 0.5 ? sum / (n * 3) : null;
};

/** 1コマ目とi番目のコマの keyframe(k0, k)から、対応関係を作る */
type Model = (v: number[], k: number, k0: number, w: number, h: number) => Mapping;

type Definition = {
  effect: string,
  model: Model,
  grids: number[][],
  labels: { key: string, label: string, digits: number }[],
};

const range = (from: number, to: number, step: number): number[] => {
  const out: number[] = [];
  for (let i = 0; from + i * step <= to + 1e-9; i += 1) out.push(from + i * step);
  return out;
};

const TAU = Math.PI * 2;

const DEFINITIONS: Definition[] = [
  {
    effect: "横ゆれ",
    labels: [{ key: "strength", label: "強さ", digits: 2 }],
    grids: [range(0.01, 0.2, 0.005)],
    model: ([s], k, k0, w) => {
      const dx = (Math.sin(TAU * k) - Math.sin(TAU * k0)) * s * 2 * w;
      return (x, y) => [x - dx, y];
    },
  },
  {
    effect: "縦ゆれ",
    labels: [{ key: "strength", label: "強さ", digits: 2 }],
    grids: [range(0.01, 0.2, 0.005)],
    model: ([s], k, k0, w, h) => {
      const dy = -(Math.sin(TAU * k) - Math.sin(TAU * k0)) * s * 2 * h;
      return (x, y) => [x, y - dy];
    },
  },
  {
    effect: "ゆらゆら",
    labels: [{ key: "strength", label: "強さ", digits: 2 }],
    grids: [range(0.05, 0.6, 0.01)],
    model: ([s], k, k0, w, h) => {
      const angle = s * (Math.sin(TAU * k) - Math.sin(TAU * k0));
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const px = (w - 1) / 2;
      const py = h - 0.5;
      return (x, y) => [
        px + (x - px) * cos + (y - py) * sin,
        py - (x - px) * sin + (y - py) * cos,
      ];
    },
  },
  {
    effect: "びょいんびょいん",
    labels: [{ key: "strength", label: "強さ", digits: 2 }],
    grids: [range(0.1, 1.2, 0.025)],
    model: ([s], k, k0, w, h) => {
      const ratio = (1 - s * Math.sin(TAU * k0)) / (1 - s * Math.sin(TAU * k));
      const cx = (w - 1) / 2;
      const cy = (h - 1) / 2;
      return (x, y) => [cx + (x - cx) * ratio, cy + (y - cy) * ratio];
    },
  },
  {
    effect: "ウェイヴ",
    labels: [
      { key: "frequency", label: "周波数", digits: 1 },
      { key: "amplitude", label: "振幅", digits: 3 },
    ],
    // 向きが分からないので振幅はプラスとマイナスの両方を試し、表示は大きさだけにする
    grids: [range(0.5, 8, 0.1), [...range(-0.1, -0.005, 0.005), ...range(0.005, 0.1, 0.005)]],
    model: ([f, a], k, k0, w, h) => {
      // 出力の左端は、加工時の画布では横幅の1/4の位置にあたる
      const shift = (x: number, t: number) => (
        a * 2 * h * Math.sin((t + 0.25 + (x + 0.5) / (2 * w)) * f * TAU)
      );
      return (x, y) => [x, y + shift(x, k) - shift(x, k0)];
    },
  },
];

export const estimateEffect = async (
  canvases: HTMLCanvasElement[],
  background: number[] | null,
  isCancelled: () => boolean,
): Promise<EffectEstimate | null> => {
  const n = canvases.length;
  if (n < 6) return null;
  const frames = canvases.map((c) => toImage(c, background || [255, 255, 255]));
  const first = frames[0];
  const { w, h } = first;
  const identity: Mapping = (x, y) => [x, y];
  // 何もしない場合の差(これをどれだけ減らせるかで評価する)
  const base = (indices: number[], step: number) => {
    const gap = (i: number) => difference(frames[i], first, identity, step) as number;
    const sum = indices.reduce((l, i) => l + gap(i), 0);
    return sum / indices.length;
  };

  const every = frames.map((_, i) => i).slice(1);
  if (base(every, 1) < 1) return null;
  const few = every.filter((i) => i % 2 === 1);

  const evaluate = (
    def: Definition,
    values: number[],
    ease: (x: number) => number,
    indices: number[],
    step: number,
  ): number => {
    const k0 = ease(0);
    let sum = 0;
    for (let j = 0; j < indices.length; j += 1) {
      const i = indices[j];
      const d = difference(frames[i], first, def.model(values, ease(i / n), k0, w, h), step);
      if (d === null) return Infinity;
      sum += d;
    }
    return sum / indices.length;
  };

  type Easing = typeof EASINGS[number];
  type Candidate = { def: Definition, values: number[], easing: Easing, error: number };
  const candidates: Candidate[] = [];
  const baseAll = base(every, 1);
  let finals: Candidate[] = [];
  let lastYield = Date.now();
  // よく使う「スルスル」から順に調べ、十分に再現できたらそこで打ち切る
  for (let e = 0; e < EASINGS.length; e += 1) {
    const easing = EASINGS[e];
    // 1回目は画素とコマを間引いて全候補を調べる
    for (let d = 0; d < DEFINITIONS.length; d += 1) {
      const def = DEFINITIONS[d];
      let combos: number[][] = [[]];
      def.grids.forEach((grid) => {
        combos = combos.flatMap((prefix) => grid.map((v) => [...prefix, v]));
      });
      let best: Candidate | null = null;
      for (let c = 0; c < combos.length; c += 1) {
        const error = evaluate(def, combos[c], easing.fn, few, 3);
        if (!best || error < best.error) {
          best = {
            def, values: combos[c], easing, error,
          };
        }
        if (Date.now() - lastYield > 60) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => { window.setTimeout(resolve, 0); });
          lastYield = Date.now();
          if (isCancelled()) return null;
        }
      }
      if (best) candidates.push(best);
    }
    // 2回目は有力な候補を全画素・全コマで比べ直す
    candidates.sort((a, b) => a.error - b.error);
    finals = candidates.slice(0, 5).map((c) => ({
      ...c, error: evaluate(c.def, c.values, c.easing.fn, every, 1),
    })).sort((a, b) => a.error - b.error);
    if (finals[0].error < baseAll * 0.25) break;
  }
  const best = finals[0];
  const match = 1 - best.error / baseAll;
  if (!(match > 0.6)) return null;
  return {
    effect: best.def.effect,
    easing: best.easing.label,
    match,
    restored: best.def.effect === "ウェイヴ"
      ? unwave(canvases[0], best.values[0], best.values[1], best.easing.fn(0))
      : null,
    params: best.def.labels.map((l, i) => ({
      key: l.key, label: l.label, value: Math.abs(best.values[i]).toFixed(l.digits),
    })),
  };
};
