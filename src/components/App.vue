<script lang="ts">
import { defineComponent } from "vue";
import Analytics from "../utils/analytics";
import Header from "./global/Header.vue";
import Footer from "./global/Footer.vue";
import TextSource from "./cards/TextSource.vue";
import FileSource from "./cards/FileSource.vue";
import FukumojiSource from "./cards/FukumojiSource.vue";
import OverlayEditor from "./cards/OverlayEditor.vue";
import VideoToGif from "./cards/VideoToGif.vue";
import { OverlayItem, compositeOverlays, sanitizeOverlays } from "../utils/overlay";
import Target from "./cards/Target.vue";
import Result from "./cards/Result.vue";
import Gallery from "./cards/Gallery.vue";
import CopyPasteTool from "./cards/CopyPasteTool.vue";
import BackupTool from "./cards/BackupTool.vue";
import CompressTool from "./cards/CompressTool.vue";
import GifEditTool from "./cards/GifEditTool.vue";
import AnalyzeTool from "./cards/AnalyzeTool.vue";
import PresetImportTool from "./cards/PresetImportTool.vue";
import BaseImage from "./cards/BaseImage.vue";
import Tutorial from "./cards/Tutorial.vue";
import TabButton from "./inputs/TabButton.vue";
import TabGroup from "./inputs/TabGroup.vue";
import Space from "./global/Space.vue";
import Grid from "./global/Grid.vue";
import GridItem from "./global/GridItem.vue";
import Image from "./icons/Image.vue";
import Text from "./icons/Text.vue";
import Card from "./global/Card.vue";
import ToggleButton from "./inputs/ToggleButton.vue";
import Emoji from "./icons/Emoji.vue";
import Tools from "./icons/Tools.vue";
import { NODE_ENV } from "../utils/env";
import {
  GalleryEntry, loadGalleryFromStorage, removeFromGallery, clearGallery,
  getGalleryLimit, setGalleryLimit,
} from "../utils/gallery";
import "../css/destyle.css";

export default defineComponent({
  components: {
    TextSource,
    FileSource,
    FukumojiSource,
    OverlayEditor,
    VideoToGif,
    Target,
    Result,
    Gallery,
    CopyPasteTool,
    BaseImage,
    Tutorial,
    TabButton,
    TabGroup,
    ToggleButton,
    BackupTool,
    CompressTool,
    GifEditTool,
    AnalyzeTool,
    PresetImportTool,
    Tools,
    Card,
    Header,
    Footer,
    Space,
    Grid,
    GridItem,
    Image,
    Text,
    Emoji,
  },
  data() {
    return {
      stretchAspect: 1 as (number | null),
      toolsCategories: [
        { value: "image", label: "画像・GIFの加工" },
        { value: "analyze", label: "解析" },
        { value: "slack", label: "Slack・共有" },
        { value: "data", label: "データ管理" },
      ],
      baseImage: null as (HTMLCanvasElement | null),
      /* エフェクトをかけないパーツだけの透明な絵(エフェクト後に重ねる) */
      topImage: null as (HTMLCanvasElement | null),
      /* パーツモードでは、パーツ側(FukumojiSource)が作った「エフェクトなし」の絵を受け取る */
      partsTopImage: null as (HTMLCanvasElement | null),
      /* パーツ重ね前の元画像と、重ねるパーツ。baseImage = 元画像 + パーツ の合成結果 */
      sourceImage: null as (HTMLCanvasElement | null),
      overlays: [] as OverlayItem[],
      compositeToken: 0,
      name: null as (string | null),
      resultImages: [[]] as Blob[][],
      previewMode: false,
      emojiSize: null as (number | null),
      isDev: NODE_ENV === "development",
      /* ui */
      ui: {
        mode: "text",
        /* 便利ツール画面を開いているか(作成モード(ui.mode)はそのまま保つ) */
        tools: false,
        /* 便利ツール内の分類 */
        toolsCategory: "image",
        showTargetPanel: false,
        showTargetDetails: false,
      },
      /* gallery (作った絵文字の履歴。baseImageの有無に関わらず常に表示する) */
      gallery: [] as GalleryEntry[],
      galleryLimit: 10,
    };
  },
  computed: {
    /**
     * パーツを置く土台の絵。元画像が絵文字にするとき引き伸ばされる場合(「ぴっちり」など)は、
     * 先に同じ形へ引き伸ばした絵にする。こうしないと、パーツまで一緒に縦や横に伸びてしまう。
     */
    overlaySource(): HTMLCanvasElement | null {
      const src = this.sourceImage as HTMLCanvasElement | null;
      const aspect = this.stretchAspect;
      if (!src || !aspect || src.width < 1 || src.height < 1) {
        return src;
      }
      const cur = src.width / src.height;
      if (Math.abs(cur - aspect) / aspect < 0.02) {
        return src;
      }
      const long = Math.max(src.width, src.height);
      const w = aspect >= 1 ? long : Math.max(1, Math.round(long * aspect));
      const h = aspect >= 1 ? Math.max(1, Math.round(long / aspect)) : long;
      const out = document.createElement("canvas");
      out.width = w;
      out.height = h;
      const ctx = out.getContext("2d");
      if (!ctx) {
        return src;
      }
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(src, 0, 0, w, h);
      return out;
    },
    miniPreviewUrl(): string | null {
      const firstRow = this.resultImages[0];
      if (!firstRow || !firstRow[0]) {
        return null;
      }
      return URL.createObjectURL(firstRow[0]);
    },
  },
  watch: {
    stretchAspect(): void { this.applyComposite(); },
    overlays: {
      handler(): void { this.applyComposite(); },
      deep: true,
    },
  },
  mounted() {
    Analytics.switchMode("text");
    this.gallery = loadGalleryFromStorage();
    this.galleryLimit = getGalleryLimit();
  },
  methods: {
    onToggleShowTarget(): void {
      this.ui.tools = false;
      this.ui.showTargetPanel = !this.ui.showTargetPanel;
      Analytics.switchMode(this.ui.showTargetPanel ? "target" : this.ui.mode, true);
    },
    onSelectMode(value: string): void {
      if (value === "tools") {
        this.ui.tools = true;
        this.ui.showTargetPanel = false;
        Analytics.switchMode("tools", true);
        return;
      }
      this.ui.tools = false;
      this.ui.mode = value;
      this.applyComposite();
      this.ui.showTargetPanel = false;
      Analytics.switchMode(value, true);
    },
    onImportPreset(text: string): void {
      const target = this.$refs.targetRef as { importPresetFromText?: (t: string) => boolean } | undefined;
      const ok = !!(target?.importPresetFromText && target.importPresetFromText(text));
      const tool = this.$refs.presetImportRef as { setResult?: (ok: boolean) => void } | undefined;
      if (tool?.setResult) {
        tool.setResult(ok);
      }
    },
    onRenderTarget(imgs: Blob[][]): void {
      this.resultImages = imgs;
      Analytics.render();
    },
    onRender(img: HTMLCanvasElement, name: string, top?: HTMLCanvasElement | null): void {
      this.partsTopImage = top || null;
      this.sourceImage = img;
      this.name = name;
      this.applyComposite();
    },
    /**
     * 元画像にパーツを重ねた合成canvasを baseImage にする。
     * エフェクト(Target)は baseImage だけを見るので、合成後の絵にエフェクトがかかる。
     * パーツが無い/パーツモードのときは元画像をそのまま渡す(従来と同じ動作)。
     */
    async applyComposite(): Promise<void> {
      const src = this.sourceImage;
      if (!src) {
        return;
      }
      const token = ++this.compositeToken;
      const items = this.ui.mode === "parts" ? [] : this.overlays;
      let result: HTMLCanvasElement = src;
      let top: HTMLCanvasElement | null = null;
      if (items.length > 0) {
        const base = this.overlaySource || src;
        try {
          result = (await compositeOverlays(base, items, "effect")) || base;
          top = await compositeOverlays(base, items, "top");
        } catch (_) {
          result = src; // 合成に失敗しても元画像でエフェクトは動かす
        }
      } else if (this.ui.mode === "parts") {
        top = this.partsTopImage;
      }
      if (token !== this.compositeToken) {
        return;
      }
      this.topImage = top;
      this.baseImage = result;
    },
    scrollToResult(): void {
      const el = this.$refs.resultAnchor as HTMLElement | undefined;
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    },
    getTextSnapshotForPreset(): unknown {
      const overlays = this.overlays.map((o) => ({ ...o }));
      if (this.ui.mode === "file") {
        return overlays.length ? { overlays } : undefined;
      }
      if (this.ui.mode !== "text") {
        return undefined;
      }
      const textSource = this.$refs.textSourceRef as { getSnapshot?: () => unknown } | undefined;
      const text = textSource?.getSnapshot ? textSource.getSnapshot() : undefined;
      return text ? { ...(text as object), overlays } : undefined;
    },
    applyTextSnapshotFromPreset(snapshot: unknown): void {
      if (!snapshot) {
        return;
      }
      if (Object.prototype.hasOwnProperty.call(snapshot, "overlays")) {
        this.overlays = sanitizeOverlays((snapshot as { overlays?: unknown }).overlays);
      }
      if (this.ui.mode !== "text") {
        return;
      }
      const textSource = this.$refs.textSourceRef as { applySnapshot?: (s: unknown) => void } | undefined;
      if (textSource?.applySnapshot) {
        textSource.applySnapshot(snapshot);
        // テキストが復元された場合、エフェクトパネルの裏に隠れて見えなくならないよう
        // テキスト入力側の画面を表示する(ギャラリー読み込み時と同じ対応)
        this.ui.showTargetPanel = false;
      }
    },
    /** 解析で見つけた候補を、テキストモードの入力欄に反映して開く */
    onOpenAnalyzed(snapshot: Record<string, unknown>): void {
      this.ui.tools = false;
      this.ui.mode = "text";
      this.ui.showTargetPanel = false;
      this.$nextTick(() => {
        const textSource = this.$refs.textSourceRef as { applySnapshot?: (s: unknown) => void } | undefined;
        textSource?.applySnapshot?.(snapshot);
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
    },
    /** 解析結果をプリセットに保存する。「使う」なら、そのまま読み込んでエフェクト設定を開く */
    onSaveAnalyzedPreset(data: {
      name: string, overrides: Record<string, unknown>, external: unknown, apply: boolean,
    }): void {
      const target = this.$refs.targetRef as {
        addAnalyzedPreset?: (n: string, o: unknown, e: unknown, a: boolean) => void,
      } | undefined;
      if (!data.apply) {
        target?.addAnalyzedPreset?.(data.name, data.overrides, data.external, false);
        return;
      }
      this.ui.tools = false;
      if (data.external) {
        this.ui.mode = "text";
      }
      this.$nextTick(() => {
        target?.addAnalyzedPreset?.(data.name, data.overrides, data.external, true);
        this.ui.showTargetPanel = true;
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
    },
    getFullSnapshot(): { mode: string, target: unknown, text: unknown, parts: unknown, overlays: OverlayItem[] } {
      const target = this.$refs.targetRef as { snapshotConf?: () => unknown } | undefined;
      const textSource = this.$refs.textSourceRef as { getSnapshot?: () => unknown } | undefined;
      const fukumoji = this.$refs.fukumojiRef as { getSnapshot?: () => unknown } | undefined;
      return {
        mode: this.ui.mode,
        parts: (this.ui.mode === "parts" && fukumoji?.getSnapshot) ? fukumoji.getSnapshot() : null,
        target: target?.snapshotConf ? target.snapshotConf() : null,
        text: (this.ui.mode === "text" && textSource?.getSnapshot) ? textSource.getSnapshot() : null,
        overlays: this.ui.mode === "parts" ? [] : this.overlays.map((o) => ({ ...o })),
      };
    },
    applyFullSnapshot(snapshot: { mode?: string, target?: unknown, text?: unknown, parts?: unknown, overlays?: unknown }): void {
      this.ui.tools = false;
      if (snapshot.mode) {
        this.ui.mode = snapshot.mode;
      }
      // パーツ重ねは元画像の再描画より先に復元する(古い履歴には無いので空にする)
      this.overlays = sanitizeOverlays(snapshot.overlays);
      // 復元した元ネタ(テキストなど)がエフェクト設定パネルの裏に隠れて
      // 見えなくならないよう、まず元ネタ側の画面を表示する
      // (エフェクトの設定自体は裏側で正しく適用され、プレビューには反映される)
      this.ui.showTargetPanel = false;
      // TextSource側はv-ifで表示/非表示されるが、コンポーネント自体は破棄されないため
      // モード切り替えの反映(DOM更新)を待ってから適用する
      this.$nextTick(() => {
        const target = this.$refs.targetRef as { applyConfSnapshot?: (s: unknown) => void } | undefined;
        if (target?.applyConfSnapshot && snapshot.target) {
          target.applyConfSnapshot(snapshot.target);
        }
        if (snapshot.mode === "parts" && snapshot.parts) {
          const fukumoji = this.$refs.fukumojiRef as { applySnapshot?: (s: unknown) => void } | undefined;
          if (fukumoji?.applySnapshot) {
            fukumoji.applySnapshot(snapshot.parts);
          }
        }
        if (snapshot.mode === "text" && snapshot.text) {
          const textSource = this.$refs.textSourceRef as { applySnapshot?: (s: unknown) => void } | undefined;
          if (textSource?.applySnapshot) {
            textSource.applySnapshot(snapshot.text);
          }
        }
      });
    },
    refreshGallery(): void {
      this.gallery = loadGalleryFromStorage();
    },
    onRemoveGalleryEntry(id: string): void {
      this.gallery = removeFromGallery(id);
    },
    onClearGallery(): void {
      clearGallery();
      this.gallery = [];
    },
    onChangeGalleryLimit(value: number): void {
      this.galleryLimit = value;
      this.gallery = setGalleryLimit(value);
    },
  },
});
</script>

<template>
  <div class="app">
    <Space vertical large full>
      <Header />

      <TabGroup>
        <TabButton
            :model-value="ui.tools ? 'tools' : ui.mode"
            name="タブ(テキスト)"
            value="text"
            @update:model-value="onSelectMode">
          <template #icon>
            <Text />
          </template>
          テキスト
        </TabButton>
        <TabButton
            :model-value="ui.tools ? 'tools' : ui.mode"
            name="タブ(画像ファイル)"
            value="file"
            @update:model-value="onSelectMode">
          <template #icon>
            <Image />
          </template>
          画像ファイル
        </TabButton>
        <TabButton
            :model-value="ui.tools ? 'tools' : ui.mode"
            name="タブ(パーツ)"
            value="parts"
            @update:model-value="onSelectMode">
          <template #icon>
            <Emoji />
          </template>
          パーツ
        </TabButton>
        <TabButton
            :model-value="ui.tools ? 'tools' : ui.mode"
            name="タブ(便利ツール)"
            value="tools"
            @update:model-value="onSelectMode">
          <template #icon>
            <Tools />
          </template>
          便利ツール
        </TabButton>
      </TabGroup>

      <Grid :columns="[[760, 1], [Infinity, 3]]" spaced>
        <GridItem :span="2">
          <TextSource
              ref="textSourceRef"
              :show="ui.mode == 'text' && !ui.tools && !ui.showTargetPanel"
              :emoji-size="emojiSize"
              @render="onRender" />
          <FileSource
              :show="ui.mode == 'file' && !ui.tools && !ui.showTargetPanel"
              @render="onRender" />
          <FukumojiSource
              ref="fukumojiRef"
              :show="ui.mode == 'parts' && !ui.tools && !ui.showTargetPanel"
              :emoji-size="emojiSize"
              @render="onRender" />
          <OverlayEditor
              v-model="overlays"
              :show="(ui.mode == 'text' || ui.mode == 'file') && !ui.tools && !ui.showTargetPanel"
              :source="overlaySource" />
          <VideoToGif
              :show="ui.mode == 'file' && !ui.tools && !ui.showTargetPanel" />
          <Card v-if="ui.tools">
            <Space vertical large full>
              <div class="tool-categories">
                <ToggleButton
                    v-for="c in toolsCategories"
                    :key="c.value"
                    v-model="ui.toolsCategory"
                    :name="`ツール分類(${c.label})`"
                    :value="c.value">
                  {{ c.label }}
                </ToggleButton>
              </div>
              <template v-if="ui.toolsCategory === 'image'">
                <div class="tool-section tool-section-first">
                  <CompressTool />
                </div>
                <div class="tool-section">
                  <GifEditTool />
                </div>
              </template>
              <template v-else-if="ui.toolsCategory === 'analyze'">
                <div class="tool-section tool-section-first">
                  <AnalyzeTool @open-text="onOpenAnalyzed" @save-preset="onSaveAnalyzedPreset" />
                </div>
              </template>
              <template v-else-if="ui.toolsCategory === 'slack'">
                <div class="tool-section tool-section-first">
                  <CopyPasteTool />
                </div>
                <div class="tool-section">
                  <PresetImportTool ref="presetImportRef" @import="onImportPreset" />
                </div>
              </template>
              <template v-else>
                <div class="tool-section tool-section-first">
                  <BackupTool />
                </div>
              </template>
            </Space>
          </Card>
          <Target
              ref="targetRef"
              v-model:emoji-size="emojiSize"
              :show="ui.showTargetPanel"
              :base-image="baseImage"
              :top-image="topImage"
              :get-external-snapshot="getTextSnapshotForPreset"
              :apply-external-snapshot="applyTextSnapshotFromPreset"
              @stretch-aspect="stretchAspect = $event"
              @incoming-preset="ui.tools = false; ui.showTargetPanel = true"
              @render="onRenderTarget" />
        </GridItem>
        <GridItem>
          <div ref="resultAnchor" class="sticky-preview">
            <Tutorial v-if="!baseImage" />
            <Space v-else vertical large>
              <BaseImage v-if="isDev" :image="baseImage" />
              <Result
                  :images="resultImages"
                  :name="name"
                  :show-target="ui.showTargetPanel"
                  :get-settings-snapshot="getFullSnapshot"
                  :manual-size="emojiSize !== null"
                  @fit-size="emojiSize = null"
                  @toggle-show-target="onToggleShowTarget"
                  @saved="refreshGallery" />
            </Space>
            <div class="side-section">
              <Gallery
                  :entries="gallery"
                  :limit="galleryLimit"
                  @load="applyFullSnapshot"
                  @remove="onRemoveGalleryEntry"
                  @clear="onClearGallery"
                  @change-limit="onChangeGalleryLimit" />
            </div>

          </div>
        </GridItem>
      </Grid>

      <button
          v-if="ui.showTargetPanel && miniPreviewUrl"
          type="button"
          class="mini-preview"
          title="プレビューを見る"
          @click="scrollToResult">
        <img :src="miniPreviewUrl" alt="現在のプレビュー">
      </button>

      <Footer />
    </Space>
  </div>
</template>

<style>
.sticky-preview {
  position: sticky;
  top: var(--spacingLarge);
  /* 縦に長い設定パネルより自分の方が短くても、画面の高さいっぱいまでは追従したいので
     ビューポート高さから少し余白を引いた分を上限にしておく(はみ出す分は中でスクロール) */
  max-height: calc(100vh - var(--spacingLarge) * 2);
  overflow-y: auto;
}

/* プレビュー下の各ツール(履歴・分割コピペなど)を区切って見分けやすくする */
.side-section {
  margin-top: var(--spacingLarge);
  padding-top: var(--spacingLarge);
  border-top: 1px solid var(--border);
}

/* 便利ツール同士を線で区切る */
.tool-section {
  padding-top: var(--spacingLarge);
  border-top: 1px solid var(--border);
}

.tool-categories {
  display: flex;
  flex-wrap: wrap;
  gap: var(--spacingSmall);
}

.tool-section-first {
  padding-top: 0;
  border-top: none;
}

.mini-preview {
  position: fixed;
  right: var(--spacingLarge);
  bottom: var(--spacingLarge);
  z-index: 100;
  display: none;
  width: 64px;
  height: 64px;
  padding: 0;
  cursor: pointer;
  background-color: var(--bg);
  border: 2px solid var(--primary);
  border-radius: var(--borderRadiusLarge, 12px);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.3);
}

.mini-preview img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  border-radius: inherit;
}

/* Result(プレビュー)がすでに横に常時表示されている画面幅(Gridが1列でなくなる境目)
   では、フローティングプレビューは不要なので隠す。Grid側のブレークポイント(760px)に合わせている */
@media (max-width: 760px) {
  .mini-preview {
    display: block;
  }
}
</style>

<style>
:root {
  /* colors */
  --fg:             #000000d0;
  --bg:             #ffffffff;
  --accentBg:       #00000004;
  --border:         #00000040;
  --primaryLighter: #ffb81c; /* l = 80 */
  --primary:        #eeaa00; /* okhsl(80, 100, 75) */
  --primaryDarker:  #cd9200; /* l = 65 */
  --dangerLighter:  #fa837e; /* l = 70 */
  --danger:         #f76b68; /* okhsl(24, 90, 65) */
  --dangerDarker:   #e53c42; /* l = 55 */
  --primaryBg:      #eeaa0020;
  --dangerBg:       #f76b6820;
  --primaryShadow:  0 0 0 2px #eeaa0030;
  --dangerShadow:   0 0 0 2px #f76b6830;

  --elevatedBg:      #ffffffff;
  --elevationShadow: rgb(0 0 0 / 0.19) 0 10px 20px, rgb(0 0 0 / 0.23) 0 6px 6px;

  --pressableShadowDefault:      0 1px #00000040;
  --pressableShadowPrimary:      0 1px #00000020, 0 1px var(--primary);
  --pressableShadowPrimaryHover: 0 1px #00000020, 0 1px var(--primaryLighter);
  --pressableShadowDanger:       0 1px #00000020, 0 1px var(--danger);
  --pressableShadowDangerHover:  0 1px #00000020, 0 1px var(--dangerLighter);

  --distantFg:     var(--bg);
  --light:         var(--bg);
  --dark:          var(--fg);
  --primaryHover:  var(--primaryLighter);
  --primaryActive: var(--primaryDarker);
  --dangerHover:   var(--dangerLighter);
  --dangerActive:  var(--dangerDarker);
}

@media (prefers-color-scheme: dark) {
  :root {
    --fg:             #ffffffd0;
    --bg:             #222222ff;
    --accentBg:       #ffffff10;
    --border:         #ffffff40;
    --primaryLighter: #e6af47; /* l = 75 */
    --primary:        #d7a139; /* okhsl(80, 80, 70) */
    --primaryDarker:  #c79431; /* l = 65 */
    --dangerLighter:  #f38882; /* l = 70 */
    --danger:         #ee736e; /* okhsl(24, 80, 65) */
    --dangerDarker:   #e65f5c; /* k = 60 */
    --primaryBg:      #d7a13920;
    --dangerBg:       #ee736e20;
    --primaryShadow:  0 0 0 2px #e6af4730;
    --dangerShadow:   0 0 0 2px #ee736e30;

    --elevatedBg:      #555555ff;
    --elevationShadow: none;

    --pressableShadowDefault:      0 1px #00000080;
    --pressableShadowPrimary:      0 1px #00000040, 0 1px var(--primary);
    --pressableShadowPrimaryHover: 0 1px #00000040, 0 1px var(--primaryDarker);
    --pressableShadowDanger:       0 1px #00000040, 0 1px var(--danger);
    --pressableShadowDangerHover:  0 1px #00000040, 0 1px var(--dangerDarker);

    --distantFg:     var(--bg);
    --light:         var(--fg);
    --dark:          var(--bg);
    --primaryHover:  var(--primaryDarker);
    --primaryActive: var(--primaryLighter);
    --dangerHover:   var(--dangerDarker);
    --dangerActive:  var(--dangerLighter);
  }
}

:root {
  /* typography */
  --fontSizeTitle: 28px;
  --fontSizeXLarge: 18px;
  --fontSizeLarge: 16px;
  --fontSizeMedium: 14px;
  --fontSizeSmallIcon: 16px;
  --fontSizeIcon: 26px;
  --fontSizePart: 48px;
  --multilineTextLineHeight: 1.5;

  /* layout */
  --spacingSmall: 0.25rem;
  --spacingInlineSmall: 0.375rem;
  --spacingMedium: 0.5rem;
  --spacingLarge: 1rem;
  --spacingXLarge: 1.75rem;
  --paddingV: 0.75rem;
  --paddingH: 1rem;
  --padding: var(--paddingV) var(--paddingH);
  --paddingMinimal: 4px;
  --borderRadiusMicro: 4px; /* elements that should not be "too rounded" (eg. checkboxes) */
  --borderRadiusSmall: 4px;
  --borderRadius: 8px;

  /* other */
  --textareaLineHeight: 1.4;
  --selectPadding: var(--paddingV) calc(var(--paddingH) + 1rem) var(--paddingV) var(--paddingH);
  --numberPadding: var(--paddingV) calc(var(--paddingH) + 2rem) var(--paddingV) var(--paddingH);
  --sliderRailHeight: 0.375em;
  --sliderMarkHeight: 0.75em;
  --sliderKnobSize: 1.25em;
  --sliderValueMargin: 0.125em;
  --sliderValueWidth: 2.5em;
  --colorSliderRailHeight: 1.125em;
  --mediaIconSize: 34px;
  --tabButtonPadding: 0 calc(var(--paddingH) * 0.75) calc(var(--paddingV) - 3px);
}

/* stylelint-disable-next-line selector-max-type */
html {
  padding: var(--spacingLarge);
  font-family:
    "Helvetica Neue",
    Arial,
    "Hiragino Kaku Gothic ProN",
    "Hiragino Sans",
    Meiryo,
    sans-serif;
  font-size: var(--fontSizeMedium);
  line-height: 1;
  color: var(--fg);
  background-color: var(--bg);
}
</style>
