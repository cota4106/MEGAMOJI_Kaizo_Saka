/*
 * 元の画像に、アプリと同じ描画処理でエフェクトを1つ(または2つ)かけてみて、
 * アップロードされた絵文字とコマごとに見比べ、近いものを探す。
 */
import animations from "../constants/animations";
import effects from "../constants/effects";
import bgeffects from "../constants/bgeffects";
import staticeffects from "../constants/staticeffects";
import webgleffects from "../constants/webgleffects";
import easings from "../constants/easings";
import { renderFrameUncut } from "./emoji";
import { binarizeTransparency } from "./binarize";
import { EmojiAnalysis } from "./analyze";

type Kind = "animation" | "effects" | "staticEffects" | "webglEffects";
type ParamDef = {
  key: string, label: string, min: number, max: number, step: number, default: number,
};
type Option = { label: string, value: any, params?: ParamDef[] }; // eslint-disable-line

type Part = {
  kind: Kind,
  option: Option,
  params: Record<string, number>,
  invert: boolean, // アニメーションの逆再生
};

export type IdentifyResult = {
  match: number, // 再現度(0〜1)
  label: string,
  parts: {
    kind: Kind,
    name: string,
    params: Record<string, number>,
    paramText: string,
    invert: boolean,
  }[],
  easing: string,
  trimming: string,
};

const TRIMMINGS = [
  { label: "ぴっちり", value: "" },
  { label: "はみだす (アス比維持)", value: "cover" },
  { label: "おさめる (アス比維持)", value: "contain" },
];

/** 見比べるときの大きさ */
const CMP = 64;
/** 候補を描くときの長辺の大きさ(小さいほど速い) */
const RENDER = 128;
/** ここまで差が小さければ「同じ」とみなして、それ以上は調べない */
const SAME = 0.8;

const flat = (groups: { effects: Option[] }[]): Option[] => groups.flatMap((g) => g.effects);

const defaults = (o: Option): Record<string, number> => Object.fromEntries(
  (o.params || []).map((p) => [p.key, p.default]),
);

const allParts = (): Part[] => {
  const make = (kind: Kind, list: Option[]): Part[] => list.map((option) => ({
    kind, option, params: defaults(option), invert: false,
  }));
  return [
    ...make("animation", animations as Option[]),
    ...make("effects", [...flat(effects), ...flat(bgeffects)]),
    ...make("staticEffects", flat(staticeffects)),
    ...make("webglEffects", flat(webgleffects as { effects: Option[] }[])),
  ];
};

/** パラメータの候補(最小〜最大を count 個に分ける。値は目盛りにそろえる) */
const values = (p: ParamDef, count: number): number[] => {
  const steps = Math.round((p.max - p.min) / p.step);
  const out = new Set<number>([p.default]);
  for (let i = 0; i < count; i += 1) {
    const v = p.min + Math.round((steps * i) / (count - 1)) * p.step;
    out.add(Number(v.toFixed(4)));
  }
  return Array.from(out);
};

const pixels = (canvas: HTMLCanvasElement, bg: string): Uint8ClampedArray => {
  const c = document.createElement("canvas");
  c.width = CMP;
  c.height = CMP;
  const ctx = c.getContext("2d");
  if (!ctx) throw new Error("Failed to get rendering context.");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, CMP, CMP);
  ctx.drawImage(canvas, 0, 0, CMP, CMP);
  return ctx.getImageData(0, 0, CMP, CMP).data;
};

/**
 * GIFは半透明を持てないので、書き出しと同じように透明か不透明かに分ける
 * (モザイクのように半透明ができるエフェクトは、これをしないと色の濃さが合わない)
 */
const likeGif = (canvas: HTMLCanvasElement): HTMLCanvasElement => {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Failed to get rendering context.");
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
  binarizeTransparency(image.data, canvas.width, canvas.height);
  ctx.putImageData(image, 0, 0);
  return canvas;
};

const difference = (a: Uint8ClampedArray, b: Uint8ClampedArray): number => {
  let sum = 0;
  for (let i = 0; i < a.length; i += 4) {
    sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
  }
  return sum / (CMP * CMP * 3);
};

/** 大きすぎる元画像は、比率を保って小さくしておく */
const shrink = (source: HTMLCanvasElement, max: number): HTMLCanvasElement => {
  const scale = max / Math.max(source.width, source.height);
  if (scale >= 1) return source;
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(source.width * scale));
  c.height = Math.max(1, Math.round(source.height * scale));
  const ctx = c.getContext("2d");
  if (!ctx) throw new Error("Failed to get rendering context.");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, c.width, c.height);
  return c;
};

/** 切り抜き方ごとの、元画像の使う範囲(エフェクト設定の初期値と同じ計算) */
const area = (image: HTMLCanvasElement, trimming: string) => {
  const { width, height } = image;
  let w = width;
  let h = height;
  if (trimming === "cover") {
    w = Math.min(width, height);
    h = w;
  } else if (trimming === "contain") {
    w = Math.max(width, height);
    h = w;
  }
  const offsetH = Math.floor((width - w) / 2);
  const offsetV = Math.floor((height - h) / 2);
  const bottom = offsetV < 0 ? height - offsetV : height - offsetV * 2;
  const top = offsetV < 0 ? offsetV : 0;
  return {
    offsetH, offsetV: top, width: width - offsetH * 2, height: bottom - top,
  };
};

export const identifyEffects = async (
  target: EmojiAnalysis,
  input: HTMLCanvasElement,
  onProgress: (ratio: number) => void,
  isCancelled: () => boolean,
): Promise<IdentifyResult[]> => {
  const bg = target.background || "#ffffff";
  const fill = target.background || "rgba(0, 0, 0, 0)";
  const n = target.frames.length;
  const goal = target.frames.map((f) => pixels(f, bg));
  const gif = n > 1 && target.transparentShare > 0;
  const scale = Math.min(1, RENDER / Math.max(target.width, target.height));
  const w = Math.max(1, Math.round(target.width * scale));
  const h = Math.max(1, Math.round(target.height * scale));
  const original = shrink(input, RENDER * 2);

  type Setting = { parts: Part[], easing: number, trimming: number };
  type Scored = Setting & { error: number };

  let lastYield = Date.now();
  let ratio = 0;
  const pause = async () => {
    if (Date.now() - lastYield < 60) return;
    onProgress(ratio);
    await new Promise((resolve) => { window.setTimeout(resolve, 0); });
    lastYield = Date.now();
    if (isCancelled()) throw new Error("cancelled");
  };

  const render = async (s: Setting, i: number): Promise<HTMLCanvasElement> => {
    const exactSize = s.parts.some((p) => p.option.label === "モザイク");
    const source = exactSize ? input : original;
    const a = area(source, TRIMMINGS[s.trimming].value);
    const animation = s.parts.find((p) => p.kind === "animation");
    const ease = easings[s.easing].value;
    const keyframe = animation?.invert ? 1 - ease(i / n) : ease(i / n);
    const bind = (p: Part) => {
      if (!p.option.params) return p.option.value;
      return p.kind === "webglEffects"
        ? (k: number, cw: number, ch: number) => p.option.value(k, cw, ch, p.params)
        : (k: number, ctx: unknown, cw: number, ch: number) => (
          p.option.value(k, ctx, cw, ch, p.params)
        );
    };
    const drawing = [
      ...s.parts.filter((p) => p.kind === "effects"),
      ...s.parts.filter((p) => p.kind === "staticEffects"),
    ];
    return renderFrameUncut(
      keyframe,
      source,
      a.offsetH,
      a.offsetV,
      a.width,
      a.height,
      // モザイクは1ドットの違いで色が変わるので、実物と同じ大きさで描く
      exactSize ? target.width : w,
      exactSize ? target.height : h,
      false,
      animation ? animation.option.value : null,
      !!animation?.invert,
      drawing.map(bind),
      s.parts.filter((p) => p.kind === "webglEffects").map(bind),
      n,
      n,
      fill,
    );
  };

  const evaluate = async (s: Setting, frames: number[]): Promise<number> => {
    let sum = 0;
    for (let j = 0; j < frames.length; j += 1) {
      // eslint-disable-next-line no-await-in-loop
      let image = await render(s, frames[j]);
      if (gif) image = likeGif(image);
      sum += difference(goal[frames[j]], pixels(image, bg));
      // eslint-disable-next-line no-await-in-loop
      await pause();
    }
    return sum / frames.length;
  };

  const every = goal.map((_, i) => i);
  // 1回目は一部のコマだけで比べる(動きの途中が分かるように、偏らせて選ぶ)
  const few = n <= 3 ? every : [0.1, 0.35, 0.7].map((r) => Math.round(r * (n - 1)));

  // 切り抜き方: 正方形の画像ならどれでも同じなので調べない
  const square = Math.abs(original.width / original.height - 1) < 0.02;
  const trimmings = square ? [0] : [0, 1, 2];

  // 何もかけない場合(これより良くならなければ「分からない」)
  const plain: Scored[] = [];
  for (let t = 0; t < trimmings.length; t += 1) {
    const s = { parts: [] as Part[], easing: 0, trimming: trimmings[t] };
    // eslint-disable-next-line no-await-in-loop
    plain.push({ ...s, error: await evaluate(s, every) });
  }
  plain.sort((a, b) => a.error - b.error);

  // 1回目: エフェクトを1つずつ、代表的な強さで試す
  const parts = allParts();
  const singles: Scored[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const base = parts[i];
    const params = base.option.params || [];
    let combos: Record<string, number>[] = [base.params];
    params.forEach((p) => {
      combos = combos.flatMap((c) => values(p, 4).map((v) => ({ ...c, [p.key]: v })));
    });
    const inverts = base.kind === "animation" ? [false, true] : [false];
    let best: Scored | null = null;
    for (let t = 0; t < trimmings.length; t += 1) {
      for (let v = 0; v < inverts.length; v += 1) {
        for (let c = 0; c < combos.length; c += 1) {
          const s = {
            parts: [{ ...base, params: combos[c], invert: inverts[v] }],
            easing: 0,
            trimming: trimmings[t],
          };
          // eslint-disable-next-line no-await-in-loop
          const error = await evaluate(s, few);
          if (!best || error < best.error) best = { ...s, error };
        }
      }
    }
    // 動き方(イージング)が違うと全く合わないことがあるので、1回目でも一通り試す
    if (best) {
      const found: Scored = best;
      for (let e = 1; e < easings.length; e += 1) {
        const s = { ...found, easing: e };
        // eslint-disable-next-line no-await-in-loop
        const error = await evaluate(s, few);
        if (error < best.error) best = { ...s, error };
      }
      singles.push(best);
    }
    ratio = ((i + 1) / parts.length) * 0.5;
  }
  singles.sort((a, b) => a.error - b.error);

  /** 強さを細かく、動き方も変えて詰める */
  const refine = async (start: Scored): Promise<Scored> => {
    let best: Scored = { ...start, error: await evaluate(start, every) };
    const attempt = async (s: Setting) => {
      const error = await evaluate(s, every);
      if (error < best.error - 0.01) best = { ...s, error };
    };
    /** i番目のエフェクトの、あるパラメータの値を順に試す */
    const sweep = async (i: number, key: string, list: number[]) => {
      for (let v = 0; v < list.length; v += 1) {
        const next = best.parts.map((part, k) => (
          k === i ? { ...part, params: { ...part.params, [key]: list[v] } } : part
        ));
        // eslint-disable-next-line no-await-in-loop
        await attempt({ ...best, parts: next });
      }
    };
    if (best.error < SAME / 4) return best; // ぴったりなら詰める必要はない
    // 最初のコマはどの動き方でも同じ状態なので、強さだけを目盛りどおり全部調べられる。
    // (モザイクのように、1目盛り違うだけで見た目が変わるエフェクト向け)
    for (let i = 0; i < start.parts.length; i += 1) {
      const defs = start.parts[i].option.params || [];
      for (let d = 0; d < defs.length; d += 1) {
        const p = defs[d];
        const steps = Math.round((p.max - p.min) / p.step);
        let found: Scored = { ...best, error: await evaluate(best, [0]) };
        const first = found.error;
        for (let c = 0; c <= steps; c += 1) {
          const value = Number((p.min + c * p.step).toFixed(4));
          const next = best.parts.map((part, k) => (
            k === i ? { ...part, params: { ...part.params, [p.key]: value } } : part
          ));
          const s = { ...best, parts: next };
          // eslint-disable-next-line no-await-in-loop
          const error = await evaluate(s, [0]);
          if (error < found.error) found = { ...s, error };
        }
        // 最初のコマに違いが出たときだけ、その値をすべての動き方で試す
        if (found.error < first - 0.05) {
          for (let e = 0; e < easings.length; e += 1) {
            // eslint-disable-next-line no-await-in-loop
            await attempt({ ...found, easing: e });
          }
        }
      }
    }
    if (best.error < SAME / 4) return best;
    for (let e = 1; e < easings.length; e += 1) {
      // eslint-disable-next-line no-await-in-loop
      await attempt({ ...best, easing: e });
    }
    for (let i = 0; i < best.parts.length; i += 1) {
      const defs = best.parts[i].option.params || [];
      for (let d = 0; d < defs.length; d += 1) {
        const p = defs[d];
        // 全体を調べてから、一番良い値の近くを目盛りどおりに調べる
        // eslint-disable-next-line no-await-in-loop
        await sweep(i, p.key, values(p, 11));
        const center = best.parts[i].params[p.key];
        // eslint-disable-next-line no-await-in-loop
        await sweep(i, p.key, [-4, -3, -2, -1, 1, 2, 3, 4]
          .map((k) => Number((center + k * p.step).toFixed(4)))
          .filter((v) => v >= p.min && v <= p.max));
      }
    }
    return best;
  };

  const results: Scored[] = [];
  // 明らかに遠い候補は詰めない
  const limit = singles[0].error * 3 + 3;
  const top = singles.slice(0, 5).filter((s) => s.error <= limit);
  for (let i = 0; i < top.length && !results.some((r) => r.error < SAME / 4); i += 1) {
    // eslint-disable-next-line no-await-in-loop
    results.push(await refine(top[i]));
    ratio = 0.5 + ((i + 1) / top.length) * 0.3;
  }
  results.sort((a, b) => a.error - b.error);

  // 1つでは再現しきれないときは、有力なものを2つ重ねて試す
  const baseline = plain[0].error;
  const good = Math.max(2, baseline * 0.15);
  if (results[0].error > good) {
    const picks = singles.slice(0, 12);
    const pairs: Scored[] = [];
    for (let i = 0; i < picks.length; i += 1) {
      for (let j = i + 1; j < picks.length; j += 1) {
        const a = picks[i].parts[0];
        const b = picks[j].parts[0];
        if (!(a.kind === "animation" && b.kind === "animation")) {
          const s = { parts: [a, b], easing: 0, trimming: picks[i].trimming };
          // eslint-disable-next-line no-await-in-loop
          pairs.push({ ...s, error: await evaluate(s, few) });
        }
      }
      ratio = 0.8 + ((i + 1) / picks.length) * 0.1;
    }
    pairs.sort((a, b) => a.error - b.error);
    const best = pairs.slice(0, 3);
    for (let i = 0; i < best.length && results[0].error > SAME; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const r = await refine(best[i]);
      // 重ねた方がはっきり良いときだけ候補にする
      if (r.error < results[0].error * 0.8) results.push(r);
      results.sort((x, y) => x.error - y.error);
      ratio = 0.9 + ((i + 1) / best.length) * 0.1;
    }
    results.sort((a, b) => a.error - b.error);
  }
  onProgress(1);

  if (baseline < 1.5) return [];
  return results.slice(0, 3)
    .map((r) => ({
      match: Math.max(0, 1 - r.error / baseline),
      label: r.parts.map((p) => p.option.label).join(" + "),
      parts: r.parts.map((p) => ({
        kind: p.kind,
        name: p.option.label,
        params: { ...p.params },
        paramText: (p.option.params || [])
          .map((d) => `${d.label} ${p.params[d.key]}`).join("・"),
        invert: p.invert,
      })),
      easing: easings[r.easing].label,
      trimming: TRIMMINGS[r.trimming].label,
    }))
    .filter((r) => r.match > 0.4);
};
