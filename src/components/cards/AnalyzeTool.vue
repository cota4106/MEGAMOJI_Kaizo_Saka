<script lang="ts">
import { defineComponent } from "vue";
import Fieldset from "../inputs/Fieldset.vue";
import Space from "../global/Space.vue";
import Button from "../inputs/Button.vue";
import Textarea from "../inputs/Textarea.vue";
import Input from "../inputs/Input.vue";
import fontGroups from "../../constants/fonts";
import {
  analyzeFile, findFonts, loadStill, EmojiAnalysis, MatchResult,
} from "../../utils/analyze";
import { identifyEffects, IdentifyResult } from "../../utils/identify";
import { estimateEffect, estimateSpeed, EffectEstimate } from "../../utils/estimate";
import { MotionFinding } from "../../utils/motion";
import { formatKiB } from "../../utils/sizeLimits";

const allFonts = () => fontGroups.flatMap((g) => g.fonts);

export default defineComponent({
  components: {
    Fieldset, Space, Button, Textarea, Input,
  },
  emits: ["open-text", "save-preset"],
  data() {
    return {
      fileName: "",
      previewUrl: "",
      info: null as (EmojiAnalysis | null),
      text: "",
      busy: false,
      progress: 0,
      matches: [] as MatchResult[],
      estimate: null as (EffectEstimate | null),
      estimating: false,
      error: "",
      token: 0,
      presetName: "",
      presetMatch: 0, // プリセットに含める候補(-1 = 文字は含めない)
      savedMessage: "",
      originalName: "",
      identified: null as (IdentifyResult[] | null),
      identifying: false,
      identifyProgress: 0,
      identifyError: "",
      identifyToken: 0,
    };
  },
  computed: {
    /** 強さまで推定できた(調べている)ときは、傾きなどの大まかな推測は出さない(食い違うため) */
    findings(): MotionFinding[] {
      const all = this.info?.motion?.findings ?? [];
      if (!this.estimate && !this.estimating) return all;
      return all.filter((f) => /色|ネオン/.test(f.label));
    },
    speed(): { label: string, detail: string } | null {
      return this.info ? estimateSpeed(this.info.delays) : null;
    },
    infoRows(): { label: string, value: string }[] {
      const a = this.info;
      if (!a) return [];
      const rows = [
        { label: "大きさ", value: `${a.width}×${a.height}px` },
        { label: "容量", value: formatKiB(a.bytes) },
        { label: "種類", value: a.animated ? "アニメーション" : "静止画" },
      ];
      if (a.animated) {
        const total = a.delays.reduce((l, r) => l + r, 0);
        const min = Math.min(...a.delays);
        const max = Math.max(...a.delays);
        rows.push(
          { label: "コマ数", value: `${a.frameCount}コマ` },
          { label: "1周の長さ", value: `${(total / 1000).toFixed(2)}秒` },
          {
            label: "1コマの時間",
            value: min === max
              ? `${min / 1000}秒(すべて同じ)`
              : `${min / 1000}〜${max / 1000}秒(コマごとに違う)`,
          },
          { label: "速さ", value: `平均 約${((a.frameCount * 1000) / total).toFixed(1)}コマ/秒` },
        );
      }
      rows.push({
        label: "背景",
        value: a.background
          ? `${a.background}(透過なし)`
          : `透過(全体の約${Math.round(a.transparentShare * 100)}%が透明)`,
      });
      return rows;
    },
    close(): boolean {
      return this.matches.length > 1 && this.matches[0].score - this.matches[1].score < 0.03;
    },
    /** 解析で分かった内容のうち、プリセットに入るもの */
    presetContents(): string[] {
      const list: string[] = [];
      const a = this.info;
      if (!a) return list;
      const match = this.matches[this.presetMatch];
      if (match) list.push(`文字・フォント(${match.fontLabel})・色`);
      list.push(a.background ? `背景色 ${a.background}` : "背景の透過");
      if (this.exact) {
        this.exact.parts.forEach((part) => {
          list.push(part.paramText ? `${part.name}(${part.paramText})` : part.name);
        });
        list.push(`動き方 ${this.exact.easing}`);
        if (a.animated) list.push(this.speed ? `速さ ${this.speed.label}` : "1周の長さ");
        return list;
      }
      if (this.estimate) {
        const values = this.estimate.params.map((p) => `${p.label} ${p.value}`).join("・");
        list.push(`${this.estimate.effect}(${values})`, `動き方 ${this.estimate.easing}`);
      }
      if (this.hasNeon) list.push("ネオン");
      if (a.animated) list.push(this.speed ? `速さ ${this.speed.label}` : "1周の長さ");
      return list;
    },
    /** 元画像との見比べで、十分に再現できたもの */
    exact(): IdentifyResult | null {
      const best = this.identified?.[0];
      return best && best.match >= 0.6 ? best : null;
    },
    hasNeon(): boolean {
      return !!this.info?.motion?.findings.some((f) => f.label.includes("ネオン"));
    },
    weak(): boolean {
      return this.matches.length > 0 && this.matches[0].score < 0.7;
    },
  },
  beforeUnmount() {
    this.token += 1;
    this.identifyToken += 1;
    this.revoke();
  },
  methods: {
    revoke(): void {
      if (this.previewUrl) URL.revokeObjectURL(this.previewUrl);
      this.previewUrl = "";
    },
    resetIdentify(): void {
      this.identifyToken += 1;
      this.originalName = "";
      this.identified = null;
      this.identifying = false;
      this.identifyError = "";
    },
    onPickOriginal(): void {
      (this.$refs.original as HTMLInputElement).click();
    },
    async onOriginal(e: Event): Promise<void> {
      const input = e.target as HTMLInputElement;
      const f = input.files && input.files[0];
      input.value = "";
      if (!f || !this.info) return;
      this.resetIdentify();
      const myToken = this.identifyToken;
      this.originalName = f.name;
      this.identifying = true;
      this.identifyProgress = 0;
      this.savedMessage = "";
      try {
        const original = await loadStill(f);
        const result = await identifyEffects(
          this.info as EmojiAnalysis,
          original,
          (p) => { this.identifyProgress = p; },
          () => myToken !== this.identifyToken,
        );
        if (myToken !== this.identifyToken) return;
        this.identified = result;
      } catch (err) {
        if (myToken !== this.identifyToken) return;
        this.identifyError = err instanceof Error ? err.message : "解析に失敗しました。";
      }
      this.identifying = false;
    },
    onPick(): void {
      (this.$refs.input as HTMLInputElement).click();
    },
    async onFile(e: Event): Promise<void> {
      const input = e.target as HTMLInputElement;
      const f = input.files && input.files[0];
      input.value = "";
      if (!f) return;
      this.token += 1;
      const myToken = this.token;
      this.revoke();
      this.info = null;
      this.matches = [];
      this.error = "";
      this.busy = false;
      this.estimate = null;
      this.estimating = false;
      this.presetName = f.name.replace(/\.[^.]+$/, "");
      this.presetMatch = 0;
      this.savedMessage = "";
      this.resetIdentify();
      this.fileName = f.name;
      this.previewUrl = URL.createObjectURL(f);
      try {
        const info = await analyzeFile(f);
        if (myToken !== this.token) return;
        this.info = info;
        if (info.animated) await this.runEstimate(info);
      } catch (err) {
        if (myToken === this.token) {
          this.error = err instanceof Error ? err.message : "読み込みに失敗しました。";
        }
      }
    },
    async runEstimate(info: EmojiAnalysis): Promise<void> {
      // フォント探しを始めると token が変わるので、画像が変わったかどうかで打ち切る
      const url = this.previewUrl;
      const stale = () => url !== this.previewUrl;
      this.estimating = true;
      const bg = info.background
        ? [1, 3, 5].map((i) => parseInt((info.background as string).slice(i, i + 2), 16))
        : null;
      const result = await estimateEffect(info.frames, bg, stale);
      if (stale()) return;
      this.estimate = result;
      this.estimating = false;
    },
    waitFonts(): Promise<void> {
      // 一部が読み込めなくても、20秒たったら読み込めた分だけで調べる
      return new Promise((resolve) => {
        const deadline = Date.now() + 20000;
        const check = () => {
          if (allFonts().every((f) => f.loaded) || Date.now() > deadline) {
            resolve();
          } else {
            window.setTimeout(check, 200);
          }
        };
        check();
      });
    },
    async onSearch(): Promise<void> {
      if (!this.info || !this.text.trim() || this.busy) return;
      this.token += 1;
      const myToken = this.token;
      this.busy = true;
      this.progress = 0;
      this.matches = [];
      this.error = "";
      try {
        await this.waitFonts();
        const info = this.info as EmojiAnalysis;
        // ウェイヴの歪みが分かっていれば、戻した絵で探す
        const restored = this.estimate?.restored;
        const matches = await findFonts(
          restored ? { ...info, first: restored } : info,
          this.text,
          allFonts().filter((f) => f.loaded),
          (p) => { this.progress = p; },
          () => myToken !== this.token,
        );
        if (myToken !== this.token) return;
        this.matches = matches;
        this.presetMatch = 0;
        this.savedMessage = "";
      } catch (err) {
        if (myToken !== this.token) return;
        this.error = err instanceof Error ? err.message : "解析に失敗しました。";
      } finally {
        if (myToken === this.token) this.busy = false;
      }
    },
    onOpen(match: MatchResult): void {
      this.$emit("open-text", JSON.parse(JSON.stringify(match.snapshot)));
    },
    onSavePreset(apply: boolean): void {
      const a = this.info;
      if (!a || this.estimating || this.identifying || this.busy) return;
      const match = this.matches[this.presetMatch];
      const overrides: Record<string, unknown> = {
        transparent: !a.background,
      };
      if (a.background) overrides.backgroundColor = a.background;
      const effects: string[] = [];
      const webglEffects: string[] = [];
      const effectParams: Record<string, Record<string, number>> = {};
      const webglEffectParams: Record<string, Record<string, number>> = {};
      let { estimate } = this;
      if (this.exact) {
        estimate = null;
        const lists = { effects, webglEffects } as Record<string, string[]>;
        const staticEffects: string[] = [];
        const staticEffectParams: Record<string, Record<string, number>> = {};
        lists.staticEffects = staticEffects;
        const params = {
          effects: effectParams,
          webglEffects: webglEffectParams,
          staticEffects: staticEffectParams,
        } as Record<string, Record<string, Record<string, number>>>;
        this.exact.parts.forEach((part) => {
          if (part.kind === "animation") {
            overrides.animation = part.name;
            overrides.animationInvert = part.invert;
            return;
          }
          lists[part.kind].push(part.name);
          if (Object.keys(part.params).length) params[part.kind][part.name] = { ...part.params };
        });
        overrides.easing = this.exact.easing;
        overrides.trimming = this.exact.trimming;
        overrides.staticEffects = staticEffects;
        overrides.staticEffectParams = staticEffectParams;
      }
      if (estimate) {
        const webgl = estimate.effect === "ウェイヴ";
        (webgl ? webglEffects : effects).push(estimate.effect);
        (webgl ? webglEffectParams : effectParams)[estimate.effect] = Object.fromEntries(
          estimate.params.map((p) => [p.key, Number(p.value)]),
        );
        overrides.easing = estimate.easing;
      }
      if (this.hasNeon && !this.exact) effects.push("ネオン");
      Object.assign(overrides, {
        effects, webglEffects, effectParams, webglEffectParams,
      });
      if (a.animated) {
        const durations: Record<string, number> = {
          コマ送り: 2.0, ゆっくり: 1.3, ふつう: 0.8, はやい: 0.3,
        };
        if (this.speed) {
          overrides.speedLabel = this.speed.label;
          overrides.duration = durations[this.speed.label];
        } else {
          const total = a.delays.reduce((l, r) => l + r, 0) / 1000;
          overrides.duration = Math.min(10, Math.max(0.1, Math.round(total * 10) / 10));
        }
      }
      const name = this.presetName.trim();
      this.$emit("save-preset", {
        name,
        overrides,
        external: match
          ? { ...JSON.parse(JSON.stringify(match.snapshot)), overlays: [] }
          : undefined,
        apply,
      });
      this.savedMessage = apply
        ? ""
        : "保存しました。エフェクト設定の「プリセット」から呼び出せます。";
    },
    describe(match: MatchResult): string {
      const s = match.snapshot as {
        content: string, vertical: boolean, align: string, outlines: string[], color: string,
        gradient: unknown[],
      };
      const parts = [s.vertical ? "縦書き" : "横書き"];
      const lines = s.content.split("\n").length;
      if (lines > 1) {
        const names: Record<string, string> = {
          stretch: "両端揃え", center: "中央揃え", left: "左揃え", right: "右揃え",
        };
        parts.push(`${lines}行・${names[s.align]}`);
      }
      parts.push(s.gradient.length ? "グラデーション" : `文字色 ${s.color}`);
      if (s.outlines.length) parts.push(`ふち ${s.outlines.join(" / ")}`);
      return parts.join("、");
    },
  },
});
</script>

<template>
  <Fieldset label="絵文字の解析">
    <Space vertical full>
      <p class="tool-hint">
        絵文字の画像やGIFを読み込むと、大きさ・色・GIFの速さなどを表示します。
        書かれている文字を入力すると、近いフォントを探します。画像はこの端末の中だけで処理します。
      </p>
      <Space>
        <Button type="text" name="解析する画像を選ぶ" @click="onPick">
          <template #icon>
            📂
          </template>
          画像・GIFを選ぶ
        </Button>
        <span v-if="fileName" class="an-file">{{ fileName }}</span>
      </Space>
      <input
          ref="input"
          type="file"
          accept="image/*"
          class="an-hidden"
          @change="onFile">
      <template v-if="info">
        <div class="an-top">
          <img :src="previewUrl" alt="解析する画像" class="an-img">
          <dl class="an-info">
            <template v-for="row in infoRows" :key="row.label">
              <dt>{{ row.label }}</dt>
              <dd>{{ row.value }}</dd>
            </template>
          </dl>
        </div>
        <div class="an-colors">
          <span class="an-label">使われている色</span>
          <span v-for="c in info.colors" :key="c.hex" class="an-color">
            <span class="an-chip" :style="{ background: c.hex }" />
            {{ c.hex }}(約{{ Math.round(c.share * 100) }}%)
          </span>
          <span v-if="info.gradient.length" class="an-color">
            上から下へのグラデーション:
            <span
                v-for="g in info.gradient"
                :key="g.pos"
                class="an-chip"
                :style="{ background: g.color }" />
          </span>
        </div>
        <div v-if="info.motion" class="an-motion">
          <span class="an-label">動き・エフェクトの予測</span>
          <p v-if="!findings.length && !estimate && !estimating" class="an-msg">
            はっきりした動きや色の変化は見つかりませんでした。
          </p>
          <ul v-else-if="findings.length" class="an-findings">
            <li v-for="f in findings" :key="f.label">
              <strong>{{ f.label }}</strong>(確かさ: {{ f.confidence }})
              <br>
              <span class="an-note">{{ f.detail }}</span>
            </li>
          </ul>
          <p v-if="info.motion.period < info.frameCount" class="an-msg">
            {{ info.motion.period }}コマで一巡し、{{ info.frameCount / info.motion.period }}回くり返しています。
          </p>
          <div class="an-estimate">
            <span class="an-label">強さ・速さの推定(MEGAMOJIで作った場合)</span>
            <p v-if="speed" class="an-msg">
              速さ: <strong>{{ speed.label }}</strong>({{ speed.detail }})
            </p>
            <p v-else class="an-note">
              速さ: MEGAMOJIの4段階に当てはまりません。上の「1周の長さ」を参考にしてください。
            </p>
            <p v-if="estimating" class="an-msg">
              強さを調べています…
            </p>
            <template v-else-if="estimate">
              <p class="an-msg">
                <strong>{{ estimate.effect }}</strong>:
                <span v-for="p in estimate.params" :key="p.label">
                  {{ p.label }} {{ p.value }}、
                </span>
                動き方 {{ estimate.easing }}
              </p>
              <p class="an-note">
                再現度 {{ Math.round(estimate.match * 100) }}%
              </p>
            </template>
            <p v-else class="an-note">
              強さは推定できませんでした。
              対象は、ウェイヴ・横ゆれ・縦ゆれ・ゆらゆら・びょいんびょいんを1つだけかけた場合です。
            </p>
          </div>
          <p class="an-note">
            ※ コマ同士を見比べた推測です。元の絵が最初から持っていた動きと、後からかけたエフェクトは区別できません。
          </p>
        </div>
        <p v-if="info.animated" class="an-note">
          ※ 色とフォントは1コマ目で調べます。回転や拡大などのエフェクトがかかっていると、当たりにくくなります。
        </p>

        <div class="an-search">
          <span class="an-label">書かれている文字</span>
          <Textarea
              v-model="text"
              name="書かれている文字"
              block
              :rows="3" />
          <p class="an-note">
            改行の位置が分かるときは改行して入力してください。改行しなければ、改行の入れ方も一緒に調べます。
          </p>
          <Button
              type="text"
              name="フォントを探す"
              :disabled="busy || estimating || !text.trim()"
              @click="onSearch">
            {{ busy ? `調べています…(${Math.round(progress * 100)}%)` : "🔍 フォントを探す" }}
          </Button>
        </div>

        <template v-if="matches.length">
          <p v-if="weak" class="an-msg an-warn">
            ⚠️ どれもあまり似ていません。文字の入力が違うか、MEGAMOJIに無いフォント・加工が使われている可能性があります。
          </p>
          <p v-if="close && !weak" class="an-msg">
            上位の差がわずかです。下の見本を元の画像と見比べて選んでください。
          </p>
          <ol class="an-results">
            <li v-for="(m, i) in matches" :key="i" class="an-result">
              <img :src="m.thumb" :alt="`候補${i + 1}`" class="an-img an-thumb">
              <div class="an-body">
                <strong>{{ i + 1 }}位: {{ m.fontLabel }}</strong>
                <span>近さ {{ Math.round(m.score * 100) }}%</span>
                <span class="an-note">{{ describe(m) }}</span>
                <Button type="text" :name="`候補${i + 1}の設定で開く`" @click="onOpen(m)">
                  この設定で開く
                </Button>
              </div>
            </li>
          </ol>
          <p class="an-note">
            ※ 「近さ」は形と色の重なり具合で、正解の確率ではありません。似たフォント同士は順位が入れ替わることがあります。
            エフェクトの設定は今のまま変わりません。
          </p>
        </template>
      </template>
      <div v-if="info" class="an-identify">
        <span class="an-label">元の画像と見比べて、エフェクトを特定</span>
        <p class="an-note">
          エフェクトをかける前の画像があれば、実際にかけて見比べ、エフェクト名と強さを探します(2つ重ねまで)。
        </p>
        <Space>
          <Button type="text" name="元の画像を選ぶ" :disabled="identifying" @click="onPickOriginal">
            <template #icon>
              🖼️
            </template>
            {{ identifying ? `調べています…(${Math.round(identifyProgress * 100)}%)` : "元の画像を選ぶ" }}
          </Button>
          <Button v-if="identifying" type="text" name="特定を中止" @click="resetIdentify">
            中止
          </Button>
          <span v-if="originalName" class="an-file">{{ originalName }}</span>
        </Space>
        <input
            ref="original"
            type="file"
            accept="image/*"
            class="an-hidden an-original"
            @change="onOriginal">
        <template v-if="identified">
          <p v-if="!exact" class="an-msg an-warn">
            うまく再現できませんでした。元の画像が違うか、3つ以上の重ねがけ、毎回形が変わるエフェクトの可能性があります。
          </p>
          <ol v-if="identified.length" class="an-findings an-identified">
            <li v-for="(r, i) in identified" :key="i">
              <strong>{{ r.label }}</strong>(再現度 {{ Math.round(r.match * 100) }}%)
              <br>
              <span class="an-note">
                <template v-for="part in r.parts" :key="part.name">
                  <template v-if="part.paramText">{{ part.name }}: {{ part.paramText }}、</template>
                  <template v-if="part.invert">逆再生、</template>
                </template>
                動き方 {{ r.easing }}、切り抜き {{ r.trimming }}
              </span>
            </li>
          </ol>
        </template>
        <p v-if="identifyError" class="an-msg an-warn">
          {{ identifyError }}
        </p>
      </div>
      <div v-if="info" class="an-preset">
        <span class="an-label">解析結果をプリセットに保存</span>
        <div v-if="matches.length" class="an-choices">
          <label v-for="(m, i) in matches" :key="i" class="an-choice">
            <input v-model="presetMatch" type="radio" name="プリセットの候補" :value="i">
            {{ i + 1 }}位: {{ m.fontLabel }}
          </label>
          <label class="an-choice">
            <input v-model="presetMatch" type="radio" name="プリセットの候補" :value="-1">
            文字は含めない
          </label>
        </div>
        <p v-else class="an-note">
          文字とフォントも保存するには、先に「フォントを探す」を実行してください。
        </p>
        <p class="an-note">
          保存される内容: {{ presetContents.join("、") }}
        </p>
        <Input v-model="presetName" name="解析プリセット名" block placeholder="プリセット名" />
        <Space>
          <Button
              type="text"
              name="解析結果をプリセットに保存"
              :disabled="busy || estimating || identifying"
              @click="onSavePreset(false)">
            💾 保存
          </Button>
          <Button
              type="text"
              name="解析結果を保存して使う"
              :disabled="busy || estimating || identifying"
              @click="onSavePreset(true)">
            保存して使う
          </Button>
        </Space>
        <p v-if="savedMessage" class="an-msg">
          {{ savedMessage }}
        </p>
      </div>
      <p v-if="error" class="an-msg an-warn">
        {{ error }}
      </p>
    </Space>
  </Fieldset>
</template>

<style scoped>
.tool-hint,
.an-note {
  margin: 0;
  font-size: var(--fontSizeSmall, var(--fontSizeMedium));
  color: var(--fg);
  opacity: 0.6;
}

.an-hidden {
  display: none;
}

.an-file,
.an-msg,
.an-label {
  margin: 0;
  font-size: var(--fontSizeMedium);
  color: var(--fg);
  word-break: break-all;
}

.an-label {
  font-weight: bold;
}

.an-warn {
  color: var(--dangerDarker);
}

.an-top,
.an-result {
  display: flex;
  flex-wrap: wrap;
  gap: var(--spacingLarge);
  align-items: flex-start;
}

.an-img {
  max-width: 128px;
  max-height: 128px;
  border: 1px solid var(--border);
  border-radius: var(--borderRadius);
  background: repeating-conic-gradient(#80808022 0% 25%, transparent 0% 50%) 50% / 16px 16px;
}

.an-thumb {
  width: 96px;
  height: 96px;
}

.an-info {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 2px var(--spacingLarge);
  margin: 0;
  font-size: var(--fontSizeMedium);
  color: var(--fg);
}

.an-info dt {
  opacity: 0.6;
}

.an-info dd {
  margin: 0;
}

.an-colors {
  display: flex;
  flex-wrap: wrap;
  gap: var(--spacingSmall) var(--spacingLarge);
  align-items: center;
  font-size: var(--fontSizeMedium);
  color: var(--fg);
}

.an-color {
  display: inline-flex;
  gap: var(--spacingSmall);
  align-items: center;
}

.an-chip {
  display: inline-block;
  width: 1.2em;
  height: 1.2em;
  border: 1px solid var(--border);
  border-radius: var(--borderRadius);
}

.an-motion {
  display: flex;
  flex-direction: column;
  gap: var(--spacingSmall);
}

.an-estimate {
  display: flex;
  flex-direction: column;
  gap: var(--spacingSmall);
}

.an-findings {
  padding-left: 1.2em;
  margin: 0;
  font-size: var(--fontSizeMedium);
  color: var(--fg);
}

.an-identify,
.an-preset {
  display: flex;
  flex-direction: column;
  gap: var(--spacingSmall);
}

.an-choices {
  display: flex;
  flex-wrap: wrap;
  gap: var(--spacingSmall) var(--spacingLarge);
}

.an-choice {
  display: inline-flex;
  gap: var(--spacingSmall);
  align-items: center;
  font-size: var(--fontSizeMedium);
  color: var(--fg);
}

.an-search {
  display: flex;
  flex-direction: column;
  gap: var(--spacingSmall);
}

.an-results {
  display: flex;
  flex-direction: column;
  gap: var(--spacingLarge);
  padding: 0;
  margin: 0;
  list-style: none;
}

.an-body {
  display: flex;
  flex-direction: column;
  gap: var(--spacingSmall);
  align-items: flex-start;
  min-width: 0;
  font-size: var(--fontSizeMedium);
  color: var(--fg);
}
</style>
