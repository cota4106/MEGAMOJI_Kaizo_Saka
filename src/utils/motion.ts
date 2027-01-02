/*
 * 元画像なしで、GIFのコマ同士を見比べて「何がどう変わっているか」を推測する。
 * あくまで推測で、元の絵が最初から持っていた動きと、後からかけたエフェクトは区別できない。
 */

export type MotionFinding = {
  label: string,
  detail: string,
  confidence: "高" | "中" | "低",
};

export type MotionResult = {
  findings: MotionFinding[],
  period: number, // 動きや色が一巡するコマ数
};

type RGB = [number, number, number];

/** 解析用に縮めるときの一辺 */
const SIZE = 64;
/** 形を比べるときのマス目の一辺 */
const GRID = 40;
/** 角度を調べる刻み(度) */
const ANGLE_STEP = 5;

type Frame = {
  data: Uint8ClampedArray,
  mask: Uint8Array, // 絵のある画素(影や光のうすい部分は除く)
  area: number,
  cx: number,
  cy: number,
  radius: number, // 重心からの広がり
  aspect: number, // 横幅 ÷ 高さ
};

/** 1画素ぶん太らせる(線だけの形でも重なりを比べやすくする) */
const dilate = (src: Uint8Array): Uint8Array => {
  const out = src.slice();
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      if (src[y * SIZE + x]) {
        if (x > 0) out[y * SIZE + x - 1] = 1;
        if (x < SIZE - 1) out[y * SIZE + x + 1] = 1;
        if (y > 0) out[(y - 1) * SIZE + x] = 1;
        if (y < SIZE - 1) out[(y + 1) * SIZE + x] = 1;
      }
    }
  }
  return out;
};

const readFrame = (
  canvas: HTMLCanvasElement,
  bg: RGB | null,
  threshold: number,
  inkOnly = false, // 濃い色(線など)だけを形とみなす
): Frame => {
  const small = document.createElement("canvas");
  small.width = SIZE;
  small.height = SIZE;
  const ctx = small.getContext("2d");
  if (!ctx) throw new Error("Failed to get rendering context.");
  ctx.drawImage(canvas, 0, 0, SIZE, SIZE);
  const { data } = ctx.getImageData(0, 0, SIZE, SIZE);
  let mask = new Uint8Array(SIZE * SIZE);
  for (let i = 0; i < mask.length; i += 1) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    let on = data[i * 4 + 3] >= 128;
    if (on && inkOnly) on = Math.max(r, g, b) < 215;
    else if (on && bg) on = Math.hypot(r - bg[0], g - bg[1], b - bg[2]) > threshold;
    mask[i] = on ? 1 : 0;
  }
  if (inkOnly) mask = dilate(mask);
  let area = 0;
  let sx = 0;
  let sy = 0;
  let x0 = SIZE;
  let x1 = -1;
  let y0 = SIZE;
  let y1 = -1;
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      if (mask[y * SIZE + x]) {
        area += 1;
        sx += x;
        sy += y;
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
      }
    }
  }
  const cx = area ? sx / area : SIZE / 2;
  const cy = area ? sy / area : SIZE / 2;
  let spread = 0;
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      if (mask[y * SIZE + x]) spread += (x - cx) ** 2 + (y - cy) ** 2;
    }
  }
  return {
    data,
    mask,
    area,
    cx,
    cy,
    radius: area ? Math.sqrt(spread / area) : 1,
    aspect: area ? (x1 - x0 + 1) / (y1 - y0 + 1) : 1,
  };
};

/** 重心と大きさをそろえ、角度(と左右反転)を戻した形を取り出す */
const sampleShape = (f: Frame, angle: number, mirrored: boolean): Uint8Array => {
  const out = new Uint8Array(GRID * GRID);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  for (let gy = 0; gy < GRID; gy += 1) {
    const v = (((gy + 0.5) / GRID) * 4 - 2) * f.radius;
    for (let gx = 0; gx < GRID; gx += 1) {
      let u = (((gx + 0.5) / GRID) * 4 - 2) * f.radius;
      if (mirrored) u = -u;
      const x = Math.round(f.cx + u * cos - v * sin);
      const y = Math.round(f.cy + u * sin + v * cos);
      if (x >= 0 && y >= 0 && x < SIZE && y < SIZE) out[gy * GRID + gx] = f.mask[y * SIZE + x];
    }
  }
  return out;
};

const overlap = (a: Uint8Array, b: Uint8Array): number => {
  let both = 0;
  let any = 0;
  for (let i = 0; i < a.length; i += 1) {
    // eslint-disable-next-line no-bitwise
    if (a[i] | b[i]) {
      any += 1;
      // eslint-disable-next-line no-bitwise
      if (a[i] & b[i]) both += 1;
    }
  }
  return any ? both / any : 0;
};

type Pose = { angle: number, mirrored: boolean, score: number };

/** 基準の形に一番重なる角度と向きを探す */
const findPose = (reference: Uint8Array, f: Frame): Pose => {
  const plain = overlap(reference, sampleShape(f, 0, false));
  let best: Pose = { angle: 0, mirrored: false, score: plain };
  [false, true].forEach((mirrored) => {
    for (let deg = -180; deg < 180; deg += ANGLE_STEP) {
      const s = overlap(reference, sampleShape(f, (deg * Math.PI) / 180, mirrored));
      // 丸い絵などで意味のない角度を拾わないよう、はっきり良くなるときだけ採用する
      const need = mirrored ? 0.08 : 0.03;
      if (s > best.score && s > plain + need) best = { angle: deg, mirrored, score: s };
    }
  });
  return best;
};

/* ---- 色 ---------------------------------------------------------------- */

const HUE_BINS = 12;

/** あざやかさのある画素の色相の分布(最後の1つは無彩色) */
const hueHistogram = (f: Frame, bg: RGB | null): number[] => {
  const hist = new Array<number>(HUE_BINS + 1).fill(0);
  let n = 0;
  const { data } = f;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const isBg = data[i + 3] < 128 || (bg && Math.hypot(r - bg[0], g - bg[1], b - bg[2]) <= 24);
    if (!isBg) {
      const max = Math.max(r, g, b);
      const d = max - Math.min(r, g, b);
      if (d < 24) {
        hist[HUE_BINS] += 1;
      } else {
        let h: number;
        if (max === r) h = ((g - b) / d + 6) % 6;
        else if (max === g) h = (b - r) / d + 2;
        else h = (r - g) / d + 4;
        hist[Math.floor(((h * 60 + 15) % 360) / 30)] += 1;
      }
      n += 1;
    }
  }
  return hist.map((v) => (n ? v / n : 0));
};

const hueGap = (a: number, b: number): number => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

const detectColor = (frames: Frame[], bg: RGB | null): MotionFinding | null => {
  const hists = frames.map((f) => hueHistogram(f, bg));
  // どのコマにもある色(=変わらない色)を引き、残りを「そのコマで増えた色」とみなす
  const common = hists[0].map((_, i) => Math.min(...hists.map((h) => h[i])));
  const extras = hists.map((h) => h.map((v, i) => v - common[i]));
  const changed = extras.map((e) => e.reduce((a, b) => a + b, 0));
  if (changed.reduce((a, b) => a + b, 0) / changed.length < 0.08) return null;

  const hues = extras.map((e) => {
    let x = 0;
    let y = 0;
    e.slice(0, HUE_BINS).forEach((v, i) => {
      x += v * Math.cos((i * 30 * Math.PI) / 180);
      y += v * Math.sin((i * 30 * Math.PI) / 180);
    });
    return Math.hypot(x, y) > 0.02 ? ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360 : null;
  });
  const valid = hues.filter((h): h is number => h !== null);
  const sectors = new Set(valid.map((h) => Math.floor(h / 60)));

  // MEGAMOJIの「ネオン」は、1周のあいだに色相が赤から4回まわる
  const n = frames.length;
  const neonHits = hues.filter((h, i) => h !== null && hueGap(h, ((i / n) * 1440) % 360) < 45);
  if (n >= 8 && sectors.size >= 4 && neonHits.length >= n * 0.75) {
    return {
      label: "ネオン(虹色の光)の可能性",
      detail: "色の変わる順番が、MEGAMOJIの「ネオン」と一致しています。",
      confidence: "高",
    };
  }
  if (sectors.size >= 4) {
    return {
      label: "色が虹色に変化",
      detail: "コマごとに色が順に変わります(ネオンやゲーミング系の加工など)。",
      confidence: "高",
    };
  }
  return {
    label: "色が変化",
    detail: "コマによって色や、色の付いた部分の割合が変わります。",
    confidence: "中",
  };
};

/* ---- 全体 -------------------------------------------------------------- */

const findPeriod = (frames: Frame[]): number => {
  const n = frames.length;
  const diff = (a: Frame, b: Frame) => {
    let sum = 0;
    for (let i = 0; i < a.data.length; i += 4) {
      sum += Math.abs(a.data[i] - b.data[i])
        + Math.abs(a.data[i + 1] - b.data[i + 1])
        + Math.abs(a.data[i + 2] - b.data[i + 2])
        + Math.abs(a.data[i + 3] - b.data[i + 3]);
    }
    return sum / a.data.length;
  };
  for (let p = 1; p < n; p += 1) {
    if (n % p === 0 && frames.every((f, i) => diff(f, frames[(i + p) % n]) < 2.5)) return p;
  }
  return n;
};

const span = (v: number[]): number => Math.max(...v) - Math.min(...v);

export const detectMotion = (
  canvases: HTMLCanvasElement[],
  background: RGB | null,
): MotionResult => {
  // うすい光や影を形に含めないよう高めのしきい値を使う。薄い絵で何も残らなければ下げる
  let frames = canvases.map((c) => readFrame(c, background, 100));
  if (Math.max(...frames.map((f) => f.area)) < SIZE * SIZE * 0.03) {
    frames = canvases.map((c) => readFrame(c, background, 24));
  }
  const findings: MotionFinding[] = [];
  const widest = Math.max(...frames.map((f) => f.area));
  const color = detectColor(frames.filter((f) => f.area > widest * 0.15), background);
  if (color) {
    findings.push(color);
    // 光の色が変わると形まで変わって見えるので、濃い部分が十分あればそれだけで動きを調べる
    const ink = canvases.map((c) => readFrame(c, background, 0, true));
    if (Math.min(...ink.map((f) => f.area)) > SIZE * SIZE * 0.05) frames = ink;
  }
  const maxArea = Math.max(...frames.map((f) => f.area));
  const visible = frames.filter((f) => f.area > maxArea * 0.15);

  if (maxArea > 0 && visible.length < frames.length) {
    findings.push({
      label: "点滅・消える",
      detail: `${frames.length}コマ中${frames.length - visible.length}コマで、絵がほとんど消えます。`,
      confidence: "高",
    });
  }

  if (visible.length >= 2) {
    const ref = sampleShape(visible[0], 0, false);
    const poses = visible.map((f) => findPose(ref, f));
    const moveX = span(visible.map((f) => f.cx)) / SIZE;
    const moveY = span(visible.map((f) => f.cy)) / SIZE;
    const radii = visible.map((f) => f.radius);
    const scale = Math.max(...radii) / Math.max(1e-6, Math.min(...radii));
    const aspects = visible.map((f) => f.aspect);
    const stretch = Math.max(...aspects) / Math.max(1e-6, Math.min(...aspects));
    const flipped = poses.filter((p) => p.mirrored).length;
    const angles = poses.filter((p) => !p.mirrored).map((p) => p.angle);
    const tilt = angles.length ? span(angles) : 0;
    const scores = poses.map((p) => p.score).sort((a, b) => a - b);
    const median = scores[Math.floor(scores.length / 2)];
    const quadrants = new Set(angles.map((a) => Math.floor((a + 180) / 90)));
    const deformed = median < 0.5;

    if (deformed) {
      findings.push({
        label: "形そのものが変わる動き",
        detail: "元の絵のアニメーション、波打ちや大きな変形などが考えられます。種類は特定できませんでした。",
        confidence: "低",
      });
    } else {
      if (tilt >= 270 && quadrants.size >= 4) {
        findings.push({ label: "回転", detail: "1周ぐるっと回ります。", confidence: "高" });
      } else if (tilt >= 10) {
        findings.push({
          label: "左右に傾く(ゆらゆら系)",
          detail: `傾きの幅は、おおよそ${tilt}度です。`,
          confidence: tilt >= 20 ? "高" : "中",
        });
      }
      if (flipped > 0) {
        findings.push({ label: "左右反転", detail: "途中で絵が裏返ります。", confidence: "中" });
      }
    }
    // 回転や傾きでも重心は少しずれるので、そのときは大きく動く場合だけ挙げる
    const limit = tilt >= 10 ? 0.15 : 0.04;
    if (moveX > limit) {
      findings.push({
        label: "横に動く",
        detail: `左右の動きは、画像の幅の約${Math.round(moveX * 100)}%です。`,
        confidence: moveX > 0.1 ? "高" : "中",
      });
    }
    if (moveY > limit) {
      findings.push({
        label: "縦に動く",
        detail: `上下の動きは、画像の高さの約${Math.round(moveY * 100)}%です。`,
        confidence: moveY > 0.1 ? "高" : "中",
      });
    }
    if (scale > 1.12 && !deformed) {
      findings.push({
        label: "拡大・縮小",
        detail: `大きさが最大で約${scale.toFixed(1)}倍変わります。`,
        confidence: scale > 1.25 ? "高" : "中",
      });
    }
    if (stretch > 1.15 && tilt < 10) {
      findings.push({
        label: "伸び縮み・つぶれる",
        detail: "縦横の比率がコマごとに変わります(もちもち・ぽよーん系など)。",
        confidence: "中",
      });
    }
    // ほかに動きが無いのに位置が細かくずれていれば、震え(ガタガタ系)とみなす
    const moved = findings.some((f) => f.label !== color?.label);
    if (!moved && Math.max(moveX, moveY) > 0.008) {
      findings.push({
        label: "小刻みに震える(ガタガタ系)",
        detail: "位置が細かくずれます。",
        confidence: "中",
      });
    }
  }

  return { findings, period: findPeriod(frames) };
};
