import { GIFEncoder, quantize, nearestColorIndex } from "gifenc";
import { binarizeTransparency } from "./utils/binarize";

type Options = {
  delay: number,
  width: number,
  height: number,
  transparent: boolean,
  /** パレットの色数(省略時256)。動画→GIFのサイズ最適化で減らす */
  colors?: number,
  /**
   * true のとき「前のコマと同じ部分を透明にして、変わった部分だけを保存する」版も作り、
   * 通常版より小さければそちらを使う。サイズ圧縮用。
   */
  diff?: boolean,
};

// eslint-disable-next-line no-restricted-globals, @typescript-eslint/no-explicit-any
const ctx: Worker = self as any;

const frames: { data: Uint8ClampedArray, delay?: number }[] = [];
let options: Options;

// Make an rgba565 global palette.
const quantizeGlobal = () => {
  const { width, height } = options;
  const mergedFrames = new Uint8Array(frames.length * width * height * 4);
  frames.forEach((frame, ix) => {
    mergedFrames.set(frame.data, ix * width * height * 4);
  });
  const palette = quantize(mergedFrames, options.colors ?? 256, { format: "rgb565" });
  return palette;
};

const genColorFinder = (palette: number[][]) => {
  const cache: Record<number, number> = {};
  return (rgb: [number, number, number]) => {
    const key = (rgb[0] << 16) | (rgb[1] << 8) | rgb[2];
    if (cache[key] === undefined) {
      cache[key] = nearestColorIndex(palette, rgb);
    }
    return cache[key];
  };
};

ctx.addEventListener("message", (msg) => {
  if (msg.data.initialize) {
    options = msg.data.initialize;
  } else if (msg.data.addFrame) {
    // frameDelayは省略可(省略時はinitialize時のdelayを使う)。
    // 元のGIFを分割するときなど、コマごとに表示時間を変えたい場合に指定する。
    frames.push({ data: msg.data.addFrame, delay: msg.data.frameDelay });
  } else if (msg.data.finish) {
    const { delay, transparent, width, height } = options;
    // 半透明を透明/不透明の2値にする(1回だけ。各版の書き出しで共通)
    if (transparent) {
      frames.forEach((frame) => binarizeTransparency(frame.data, width, height));
    }
    const basePalette = quantizeGlobal();

    /** 通常版(従来どおり)と、差分版(useDiff)を書き出す */
    const encodeVariant = (useDiff: boolean): Blob => {
      const encoder = GIFEncoder();
      const palette = basePalette.map((c) => c.slice());
      // 透明用の色を1つ空けておく(256色のときは最後の色を捨てる)
      if ((transparent || useDiff) && palette.length === 256) {
        palette.pop();
      }
      const colorFinder = genColorFinder(palette);
      const transparentIndex = palette.length; // entry will be added later
      const framePalette = [...palette, [0, 0, 0]];
      const indexedFrames = frames.map((frame) => {
        const pixelData = frame.data;
        const indexed = new Uint8Array(width * height);
        for (let i = 0; i < indexed.length; i += 1) {
          if (transparent && pixelData[i * 4 + 3] < 128) {
            indexed[i] = transparentIndex;
          } else {
            const o = i * 4;
            indexed[i] = colorFinder([pixelData[o], pixelData[o + 1], pixelData[o + 2]]);
          }
        }
        return indexed;
      });

      if (!useDiff) {
        frames.forEach((frame, frameIx) => {
          encoder.writeFrame(indexedFrames[frameIx], width, height, {
            palette: frameIx === 0 ? (transparent ? framePalette : palette) : undefined,
            delay: frame.delay ?? delay,
            transparent,
            transparentIndex,
          });
        });
        encoder.finish();
        return new Blob([encoder.bytes()], { type: "image/gif" });
      }

      // 差分版: 前のコマと同じ画素は透明にして書く(前のコマを消さずに残す)。
      // ただし「前は不透明 → 今回は透明」になる画素があるコマは、差分では表せないので
      // 前のコマの後始末を「背景に戻す」にして、そのコマを丸ごと書く。
      const diffable = indexedFrames.map((cur, k) => {
        if (k === 0) return false;
        if (!transparent) return true;
        const prev = indexedFrames[k - 1];
        for (let p = 0; p < cur.length; p += 1) {
          if (cur[p] === transparentIndex && prev[p] !== transparentIndex) return false;
        }
        return true;
      });
      indexedFrames.forEach((cur, k) => {
        let out = cur;
        if (diffable[k]) {
          const prev = indexedFrames[k - 1];
          out = new Uint8Array(cur.length);
          for (let p = 0; p < cur.length; p += 1) {
            out[p] = cur[p] === prev[p] ? transparentIndex : cur[p];
          }
        }
        let dispose = 1; // 次のコマのために、このコマを残す
        if (k + 1 < indexedFrames.length) {
          if (!diffable[k + 1]) dispose = 2;
        } else if (transparent) {
          dispose = 2; // 最後のコマ。繰り返しの先頭に戻るとき背景に戻す
        }
        encoder.writeFrame(out, width, height, {
          palette: k === 0 ? framePalette : undefined,
          delay: frames[k].delay ?? delay,
          transparent: diffable[k] || transparent,
          transparentIndex,
          dispose,
        });
      });
      encoder.finish();
      return new Blob([encoder.bytes()], { type: "image/gif" });
    };

    let best = encodeVariant(false);
    if (options.diff && frames.length > 1) {
      const diffBlob = encodeVariant(true);
      if (diffBlob.size < best.size) {
        best = diffBlob;
      }
    }
    ctx.postMessage(best);
  }
});
