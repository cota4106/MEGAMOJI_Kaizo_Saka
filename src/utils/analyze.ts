/*
 * 絵文字の解析: 大きさ・コマ数・色などの「画像から確実に読み取れる情報」と、
 * 入力された文字を各フォントで描いて見比べる「フォント探し」を行う。
 */
import { parseGIF, decompressFrames } from "gifuct-js";
import { decodeGif } from "./gifDecode";
import { makeTextImage } from "./textimage";
import { detectMotion, MotionResult } from "./motion";
import { OUTLINE_THICKNESS } from "../constants/emoji";

export type ColorShare = { hex: string, share: number };

export type EmojiAnalysis = {
  width: number,
  height: number,
  bytes: number,
  animated: boolean,
  frameCount: number,
  delays: number[],
  transparentShare: number,
  background: string | null, // null = 透過
  colors: ColorShare[],
  gradient: { color: string, pos: number }[],
  first: HTMLCanvasElement,
  motion: MotionResult | null, // アニメーションのときだけ
  frames: HTMLCanvasElement[],
};

export type FontOption = { label: string, value: string };

export type MatchResult = {
  score: number, // 0〜1
  fontLabel: string,
  snapshot: Record<string, unknown>,
  thumb: string,
};

type RGB = [number, number, number];

/** 背景色とこれ以上離れていれば「背景ではない」とみなす(色の一覧用) */
const BG_TOLERANCE = 24;
/** 比較用にそろえる大きさ */
const CMP = 64;
/** 描き比べのときの文字の高さ */
const RENDER_HEIGHT = 96;

const toHex = (c: RGB): string => `#${c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
const dist = (a: RGB, b: RGB): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const hexToRgb = (h: string): RGB => [
  parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16),
];

const context = (c: HTMLCanvasElement): CanvasRenderingContext2D => {
  const ctx = c.getContext("2d");
  if (!ctx) throw new Error("Failed to get rendering context.");
  return ctx;
};

const newCanvas = (w: number, h: number): HTMLCanvasElement => {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
};

export const loadStill = (file: File): Promise<HTMLCanvasElement> => new Promise((resolve, reject) => {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    const w = img.naturalWidth || 128;
    const h = img.naturalHeight || 128;
    const c = newCanvas(w, h);
    context(c).drawImage(img, 0, 0, w, h);
    URL.revokeObjectURL(url);
    resolve(c);
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    reject(new Error("画像を読み込めませんでした。"));
  };
  img.src = url;
});

/** まとまった色を多い順に取り出す(輪郭のにじみのような少量の中間色は捨てる) */
/** 2色の中間(輪郭のぼかしでできる色)かどうか */
const isBlend = (c: RGB, a: RGB, b: RGB): boolean => {
  const length = dist(a, b);
  return length > 0 && dist(c, a) + dist(c, b) - length < 5;
};

const pickColors = (pixels: RGB[], background: RGB | null = null): ColorShare[] => {
  const bins = new Map<number, { n: number, sum: number[] }>();
  pixels.forEach((p) => {
    // eslint-disable-next-line no-bitwise
    const key = ((p[0] >> 3) << 10) | ((p[1] >> 3) << 5) | (p[2] >> 3);
    const bin = bins.get(key) || { n: 0, sum: [0, 0, 0] };
    bin.n += 1;
    p.forEach((v, i) => { bin.sum[i] += v; });
    bins.set(key, bin);
  });
  const clusters: { rgb: RGB, n: number }[] = [];
  Array.from(bins.values()).sort((a, b) => b.n - a.n).forEach((bin) => {
    const rgb = bin.sum.map((v) => v / bin.n) as RGB;
    const near = clusters.find((c) => dist(c.rgb, rgb) < 48);
    if (near) {
      near.n += bin.n;
    } else {
      clusters.push({ rgb, n: bin.n });
    }
  });
  const major = clusters
    .sort((a, b) => b.n - a.n)
    .filter((c) => c.n >= pixels.length * 0.06);
  return major
    .filter((c, i) => {
      // 少ない色で、背景や多い色どうしの中間なら、にじみとみなして捨てる
      if (c.n >= pixels.length * 0.15) return true;
      const ends = major.slice(0, i).map((m) => m.rgb);
      if (background) ends.push(background);
      return !ends.some((a, x) => ends.slice(x + 1).some((b) => isBlend(c.rgb, a, b)));
    })
    .slice(0, 4)
    .map((c) => ({ hex: toHex(c.rgb), share: c.n / pixels.length }));
};

/** 上から下へ色がなめらかに変わっていれば、グラデーションとして返す */
const detectGradient = (rows: RGB[][]): { color: string, pos: number }[] => {
  const used = rows.map((r, y) => ({ r, y })).filter((v) => v.r.length > 0);
  if (used.length < 10) return [];
  const bandCount = 5;
  const bands: RGB[] = [];
  for (let b = 0; b < bandCount; b += 1) {
    const from = Math.floor((used.length * b) / bandCount);
    const to = Math.floor((used.length * (b + 1)) / bandCount);
    const sum = [0, 0, 0];
    let n = 0;
    used.slice(from, to).forEach(({ r }) => r.forEach((p) => {
      p.forEach((v, i) => { sum[i] += v; });
      n += 1;
    }));
    bands.push(sum.map((v) => v / n) as RGB);
  }
  const total = dist(bands[0], bands[bandCount - 1]);
  const steps = bands.slice(1).map((c, i) => dist(c, bands[i]));
  const path = steps.reduce((a, b) => a + b, 0);
  // 全体の差が大きく、行ったり来たりせず、1か所で急に切り替わらないもの
  if (total < 70 || path > total * 1.3 || Math.max(...steps) > total * 0.6) return [];
  return [0, 2, 4].map((i) => ({ color: toHex(bands[i]), pos: i * 25 }));
};

export const analyzeFile = async (file: File): Promise<EmojiAnalysis> => {
  let frames: HTMLCanvasElement[] = [];
  let delays: number[] = [];
  if (file.type === "image/gif" || /\.gif$/i.test(file.name)) {
    const buffer = await file.arrayBuffer();
    frames = (await decodeGif(buffer)).frames.map((f) => f.canvas);
    // 速さはブラウザでの再生に合わせる(0.01秒以下の指定は0.1秒として再生される)
    delays = decompressFrames(parseGIF(buffer), false)
      .map((f) => (f.delay > 10 ? f.delay : 100));
  } else {
    frames = [await loadStill(file)];
  }
  if (!frames.length) throw new Error("画像を読み込めませんでした。");
  const first = frames[0];

  const scale = Math.min(1, 256 / Math.max(first.width, first.height));
  const w = Math.max(1, Math.round(first.width * scale));
  const h = Math.max(1, Math.round(first.height * scale));
  const small = newCanvas(w, h);
  const sctx = context(small);
  sctx.imageSmoothingEnabled = false;
  sctx.drawImage(first, 0, 0, w, h);
  const { data } = sctx.getImageData(0, 0, w, h);
  const at = (x: number, y: number): RGB => {
    const i = (y * w + x) * 4;
    return [data[i], data[i + 1], data[i + 2]];
  };

  let transparent = 0;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 128) transparent += 1;
  }
  const transparentShare = transparent / (w * h);

  // 透過がほとんど無ければ、ふちに一番多い色を背景色とみなす
  let background: string | null = null;
  if (transparentShare < 0.01) {
    const border: RGB[] = [];
    for (let x = 0; x < w; x += 1) border.push(at(x, 0), at(x, h - 1));
    for (let y = 0; y < h; y += 1) border.push(at(0, y), at(w - 1, y));
    const top = pickColors(border)[0];
    background = top ? top.hex : "#ffffff";
  }
  const bg = background ? hexToRgb(background) : null;

  const pixels: RGB[] = [];
  const rows: RGB[][] = [];
  for (let y = 0; y < h; y += 1) {
    const row: RGB[] = [];
    for (let x = 0; x < w; x += 1) {
      const p = at(x, y);
      if (data[(y * w + x) * 4 + 3] >= 200 && (!bg || dist(p, bg) > BG_TOLERANCE)) {
        pixels.push(p);
        row.push(p);
      }
    }
    rows.push(row);
  }

  return {
    width: first.width,
    height: first.height,
    bytes: file.size,
    animated: frames.length > 1,
    frameCount: frames.length,
    delays,
    transparentShare,
    background,
    colors: pickColors(pixels, bg),
    gradient: detectGradient(rows),
    first,
    motion: frames.length > 1 ? detectMotion(frames, bg) : null,
    frames,
  };
};

/* ---- フォント探し ------------------------------------------------------ */

/**
 * 文字のある範囲だけを切り出して正方形にそろえ、
 * 画素ごとに「何色めか(0 = 背景)」の番号にする。
 */
const toLabels = (
  source: HTMLCanvasElement,
  background: RGB | null,
  palette: RGB[],
  tolerance = 0,
): Uint8Array | null => {
  const sctx = context(source);
  const { width: w, height: h } = source;
  const { data } = sctx.getImageData(0, 0, w, h);
  const isFg = (i: number) => data[i + 3] >= 128
    && (!background || dist([data[i], data[i + 1], data[i + 2]], background) > tolerance);
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (isFg((y * w + x) * 4)) {
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
      }
    }
  }
  if (x1 < 0) return null;

  const labels = new Uint8Array(CMP * CMP);
  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;
  for (let y = 0; y < CMP; y += 1) {
    const sy = y0 + Math.floor(((y + 0.5) * bh) / CMP);
    for (let x = 0; x < CMP; x += 1) {
      const sx = x0 + Math.floor(((x + 0.5) * bw) / CMP);
      const i = (sy * w + sx) * 4;
      if (isFg(i)) {
        let best = 0;
        if (palette.length > 1) {
          const p: RGB = [data[i], data[i + 1], data[i + 2]];
          palette.forEach((c, k) => {
            if (dist(p, c) < dist(p, palette[best])) best = k;
          });
        }
        labels[y * CMP + x] = best + 1;
      }
    }
  }
  return labels;
};

/** 重なりの割合(形と色がどちらも合う画素 ÷ どちらかに文字がある画素) */
const similarity = (a: Uint8Array, b: Uint8Array): number => {
  let same = 0;
  let any = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] || b[i]) {
      any += 1;
      if (a[i] === b[i]) same += 1;
    }
  }
  return any ? same / any : 0;
};

/** 改行の入れ方の候補。改行が入力されていれば、その通りだけを使う */
export const lineBreakCandidates = (text: string): string[] => {
  const trimmed = text.replace(/\r/g, "").replace(/^\n+|\n+$/g, "");
  const chars = Array.from(trimmed);
  if (trimmed.includes("\n") || chars.length < 2 || chars.length > 12) return [trimmed];
  const join = (cuts: number[]) => {
    const points = [0, ...cuts, chars.length];
    return points.slice(1).map((p, i) => chars.slice(points[i], p).join("")).join("\n");
  };
  const out = [trimmed];
  for (let i = 1; i < chars.length; i += 1) out.push(join([i]));
  if (chars.length >= 3 && chars.length <= 8) {
    for (let i = 1; i < chars.length - 1; i += 1) {
      for (let j = i + 1; j < chars.length; j += 1) out.push(join([i, j]));
    }
  }
  return out;
};

type Layout = {
  content: string,
  vertical: boolean,
  align: string,
  lineSpacing: number,
  color: string,
  outlines: string[],
  outlineThickness: number,
  gradient: { color: string, pos: number }[],
};

export const findFonts = async (
  analysis: EmojiAnalysis,
  text: string,
  fonts: FontOption[],
  onProgress: (ratio: number) => void,
  isCancelled: () => boolean,
): Promise<MatchResult[]> => {
  const { colors, gradient } = analysis;
  if (!colors.length) throw new Error("文字の色が見つかりませんでした。");
  const bg = analysis.background ? hexToRgb(analysis.background) : null;

  // 色の使い方の候補: 単色 / グラデーション / ふちどりあり
  const styles: { palette: RGB[], color: string, outlines: string[], gradient: Layout["gradient"] }[] = [];
  if (gradient.length) {
    styles.push({
      palette: [], color: gradient[0].color, outlines: [], gradient,
    });
  } else {
    styles.push({
      palette: [], color: colors[0].hex, outlines: [], gradient: [],
    });
    if (colors.length >= 2) {
      const [a, b] = [colors[0].hex, colors[1].hex];
      [[a, b], [b, a]].forEach(([fill, line]) => styles.push({
        palette: [hexToRgb(fill), hexToRgb(line)], color: fill, outlines: [line], gradient: [],
      }));
    }
  }

  const targets = styles.map((s) => {
    // 文字の色が背景に近いほど、境目を背景寄りにする(文字色と背景色の中間が境目)
    const inks = [s.color, ...s.outlines, ...s.gradient.map((g) => g.color)];
    const tolerance = bg
      ? Math.max(12, Math.min(...inks.map((c) => dist(hexToRgb(c), bg))) * 0.5)
      : 0;
    return toLabels(analysis.first, bg, s.palette, tolerance);
  });

  const render = (font: string, layout: Layout) => makeTextImage(
    layout.content,
    layout.color,
    font,
    RENDER_HEIGHT,
    layout.align,
    layout.lineSpacing,
    layout.outlines,
    layout.outlineThickness * OUTLINE_THICKNESS * (RENDER_HEIGHT / 1.5),
    0,
    0,
    layout.gradient,
    0.02,
    layout.vertical,
  );

  type Scored = { score: number, font: FontOption, layout: Layout, styleIx: number };

  const evaluate = (font: FontOption, layout: Layout, styleIx: number): Scored => {
    const target = targets[styleIx];
    const labels = toLabels(render(font.value, layout), null, styles[styleIx].palette);
    const score = target && labels ? similarity(target, labels) : 0;
    return {
      score, font, layout, styleIx,
    };
  };

  let lastYield = Date.now();
  const pause = async (ratio: number) => {
    if (Date.now() - lastYield < 60) return;
    onProgress(ratio);
    await new Promise((resolve) => { window.setTimeout(resolve, 0); });
    lastYield = Date.now();
    if (isCancelled()) throw new Error("cancelled");
  };

  // 1回目: すべてのフォント × 改行の入れ方 × 縦横 × 色の使い方
  const contents = lineBreakCandidates(text);
  const bases: { layout: Layout, styleIx: number }[] = [];
  contents.forEach((content) => {
    styles.forEach((s, styleIx) => {
      // 1文字だけなら縦書きと横書きは同じなので、調べない
      const directions = Array.from(content).length > 1 ? [false, true] : [false];
      directions.forEach((vertical) => {
        bases.push({
          styleIx,
          layout: {
            content,
            vertical,
            align: "stretch",
            lineSpacing: 0.05,
            color: s.color,
            outlines: s.outlines,
            outlineThickness: 1,
            gradient: s.gradient,
          },
        });
      });
    });
  });

  const first: Scored[] = [];
  const total = bases.length * fonts.length;
  let done = 0;
  for (let b = 0; b < bases.length; b += 1) {
    for (let f = 0; f < fonts.length; f += 1) {
      first.push(evaluate(fonts[f], bases[b].layout, bases[b].styleIx));
      done += 1;
      // eslint-disable-next-line no-await-in-loop
      await pause((done / total) * 0.75);
    }
  }
  first.sort((a, b) => b.score - a.score);

  // 2回目: 有力な組み合わせについて、そろえ方・行間・ふちの太さを変えて調べる
  const seeds: Scored[] = [];
  fonts.forEach((font) => {
    const best = first.find((r) => r.font.value === font.value);
    if (best) seeds.push(best);
  });
  seeds.sort((a, b) => b.score - a.score);

  const refined: Scored[] = [];
  const top = seeds.slice(0, 6);
  for (let i = 0; i < top.length; i += 1) {
    let best = top[i];
    const { layout } = best;
    const multi = layout.content.includes("\n");
    const tries: Partial<Layout>[][] = [
      multi ? ["center", "left", "right"].map((align) => ({ align })) : [],
      multi ? [0, 0.15, 0.3].map((lineSpacing) => ({ lineSpacing })) : [],
      layout.outlines.length ? [0.5, 1.5, 2].map((outlineThickness) => ({ outlineThickness })) : [],
    ];
    for (let g = 0; g < tries.length; g += 1) {
      const current = best;
      for (let c = 0; c < tries[g].length; c += 1) {
        const r = evaluate(current.font, { ...current.layout, ...tries[g][c] }, current.styleIx);
        if (r.score > best.score) best = r;
        // eslint-disable-next-line no-await-in-loop
        await pause(0.75 + (i / top.length) * 0.25);
      }
    }
    refined.push(best);
  }
  refined.sort((a, b) => b.score - a.score);
  onProgress(1);

  return refined.slice(0, 3).map((r) => ({
    score: r.score,
    fontLabel: r.font.label,
    thumb: render(r.font.value, r.layout).toDataURL(),
    snapshot: {
      content: r.layout.content,
      font: r.font.value,
      color: r.layout.color,
      gradient: r.layout.gradient.map((g) => ({ ...g })),
      outlines: [...r.layout.outlines],
      outlineThickness: r.layout.outlineThickness,
      outlineX: 0,
      outlineY: 0,
      align: r.layout.align,
      vertical: r.layout.vertical,
      lineSpacing: r.layout.lineSpacing,
      paddingValue: 0.02,
      padding: { value: 0.02 },
    },
  }));
};
