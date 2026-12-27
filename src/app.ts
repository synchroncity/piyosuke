import {
  formatChickenSmoothieBBCode,
  formatHexList,
  readAco,
  writeAcoV1,
} from "./core/aco.ts";
import {
  compareWipAgainstReference,
  findClosestReferenceColor,
  type CompareRegion,
  type ComparisonResult,
} from "./core/compare.ts";
import {
  buildCsCollectionBookmarklet,
  decodeCsPetsHandoff,
  parseCsPetsFromTextOrHtml,
  type CsCollectionPayload,
  type ImportedCsPet,
} from "./core/csCollection.ts";
import {
  DEFAULT_RELAY_URL,
  buildRelayFetchUrl,
  normalizeRelayUrl,
  parseImageInputUrl,
  resolveEffectiveRelayUrl,
} from "./core/csUrl.ts";
import { generateDemoCharacter } from "./core/demo.ts";
import {
  computeDisplayDimensions,
  extractPaletteAndGradients,
  GRADIENT_OWNER_OFFSET,
  sampleGradientSwatches,
  type DetectedGradient,
  type ExtractedSwatch,
  type ExtractionResult,
} from "./core/extract.ts";
import { decodeBase64Image, parseInboundHandoff } from "./core/handoff.ts";
import {
  buildMultiCharacterAcoPack,
  collectAllTags,
  collectCharacterAcoColors,
  extractBatchImageUrls,
  filterLibraryCharacters,
  mergeLibraryCharacters,
  normalizeTags,
  parseLibraryBundleFull,
  serializeLibraryBundle,
  type SavedCharacter,
} from "./core/library.ts";
import { contrastInk, parseHex, rgbToHex, rgbToOklab, type RGB } from "./core/oklab.ts";
import { renderPaletteCardCanvas } from "./core/paletteCard.ts";
import { runEncryptedSync } from "./core/syncClient.ts";
import {
  deriveSyncKeys,
  generateSyncCode,
  isValidSyncCode,
  normalizeSyncCode,
  type SyncKeyBundle,
} from "./core/syncCrypto.ts";
import { LibraryDb } from "./storage/libraryDb.ts";
import { CanvasInspector, type BackdropMode, type SampledPixel } from "./ui/canvasView.ts";

interface LoadedImage {
  name: string;
  /** Full-resolution sRGB display & Loupe buffer (never bilinearly downscaled). */
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
  /** Analysis buffer (identical to full-res <=1024px, else nearest-neighbor subsampled to avoid blended RGBs). */
  analysisWidth: number;
  analysisHeight: number;
  analysisRgba: Uint8ClampedArray;
}

type AppMode = "extract" | "compare" | "library" | "companion";

const MAX_ANALYSIS_DIM = 1024;
const RELAY_STORAGE_KEY = "piyosuke-relay-url";
const LAST_BACKUP_STORAGE_KEY = "piyosuke-last-backup-at";
const LAST_CHANGE_STORAGE_KEY = "piyosuke-last-lib-change-at";
const DELETED_IDS_STORAGE_KEY = "piyosuke-deleted-ids";
const SYNC_CODE_STORAGE_KEY = "piyosuke-sync-code";
const LAST_SYNC_STORAGE_KEY = "piyosuke-last-sync-at";

interface AutoBackupFileHandle {
  name: string;
  createWritable(): Promise<{ write(data: string): Promise<void>; close(): Promise<void> }>;
}

interface FileSystemPickerWindow {
  showSaveFilePicker?: (opts: {
    suggestedName?: string;
    types?: Array<{ description: string; accept: Record<string, string[]> }>;
  }) => Promise<AutoBackupFileHandle>;
}

class PiyosukeApp {
  private mode: AppMode = "extract";
  private refImage: LoadedImage | null = null;
  private wipImage: LoadedImage | null = null;

  private extraction: ExtractionResult | null = null;
  private swatches: ExtractedSwatch[] = [];
  private gradients: DetectedGradient[] = [];
  private comparison: ComparisonResult | null = null;

  private mergeTolerance = 0.022;
  private compareTolerance = 0.032;
  private ignoreCanvasBg = true;
  private refRoiDisplay: CompareRegion | null = null;
  private wipRoiDisplay: CompareRegion | null = null;
  private cropMode = false;
  private peekRefInCompare = false;
  private peekRefLabel = "";

  // Character Library state (persisted in IndexedDB)
  private libraryDb = new LibraryDb();
  private library: SavedCharacter[] = [];
  private activeCharacterId: string | null = null;
  private activeSourceUrl: string | undefined = undefined;
  private selectedLibraryIds = new Set<string>();
  private librarySearch = "";
  private libraryActiveTag: string | null = null;

  private showHeatmap = true;
  private lockedHighlightOwner: number | null = null;
  private loupeMode = false;
  private copyWithHash = true;
  private backdrop: BackdropMode = "checker";
  private zoom: "fit" | 1 | 2 | 4 = "fit";
  private relayUrl: string | null = null;

  private lastRemovedSwatch: { swatch: ExtractedSwatch; index: number } | null = null;
  private inspector!: CanvasInspector;
  private companionInspector!: CanvasInspector;
  private companionShowRef = true;
  private companionZoom: "fit" | 1 | 2 = "fit";
  private companionHighlightOwner: number | null = null;
  private companionHighlightSwatchId: string | null = null;
  private cropNudgeDismissed = false;
  private toastTimer: number | null = null;
  private toastClearTimer: number | null = null;

  // Key DOM refs
  private elModeExtract!: HTMLButtonElement;
  private elModeCompare!: HTMLButtonElement;
  private elModeLibrary!: HTMLButtonElement;
  private elModeCompanion!: HTMLButtonElement;
  private elLibraryBadge!: HTMLElement;
  private elThemeBtn!: HTMLButtonElement;
  private elHelpBtn!: HTMLButtonElement;
  private elHelpModal!: HTMLDivElement;
  private elHelpCloseBtn!: HTMLButtonElement;
  private elHelpTabGuide!: HTMLButtonElement;
  private elHelpTabStart!: HTMLButtonElement;
  private elHelpPanelGuide!: HTMLDivElement;
  private elHelpPanelStart!: HTMLDivElement;

  private elWorkspaceStudio!: HTMLElement;
  private elViewLibrary!: HTMLElement;
  private elViewCompanion!: HTMLElement;

  private elCanvasTitle!: HTMLElement;
  private elCanvasPanel!: HTMLElement;
  private elCanvasViewport!: HTMLDivElement;
  private elDropzone!: HTMLDivElement;
  private elDropzoneTitle!: HTMLElement;
  private elDropzoneDesc!: HTMLElement;
  private elReplaceImageBtn!: HTMLButtonElement;
  private elToolbarPasteBtn!: HTMLButtonElement;
  private elToolbarUrlBtn!: HTMLButtonElement;
  private elLoadDemoBtn!: HTMLButtonElement;
  private elLoadAcoBtn!: HTMLButtonElement;
  private elFileInput!: HTMLInputElement;
  private elAcoInput!: HTMLInputElement;
  private elWipFileInput!: HTMLInputElement;
  private elBatchFileInput!: HTMLInputElement;
  private elLibJsonInput!: HTMLInputElement;
  private elCanvasFooterInfo!: HTMLElement;
  private elLiveSample!: HTMLElement;
  private elLoupeBtn!: HTMLButtonElement;
  private elCropRoiBtn!: HTMLButtonElement;
  private elClearCropBtn!: HTMLButtonElement;
  private elPeekRefBtn!: HTMLButtonElement;
  private elHeatmapBtn!: HTMLButtonElement;
  private elClearHighlightBtn!: HTMLButtonElement;
  private elCompareRefBanner!: HTMLDivElement;
  private elCompareRefBannerText!: HTMLElement;
  private elUrlLoaderBar!: HTMLDivElement;
  private elUrlLoaderForm!: HTMLFormElement;
  private elUrlLoaderInput!: HTMLInputElement;
  private elUrlFetchBtn!: HTMLButtonElement;
  private elRelayToggleBtn!: HTMLButtonElement;
  private elRelayConfigRow!: HTMLDivElement;
  private elRelayUrlInput!: HTMLInputElement;
  private elUrlLoaderStatus!: HTMLDivElement;
  private elShortcutPasteBanner!: HTMLDivElement;

  private elExtractRail!: HTMLDivElement;
  private elCompareRail!: HTMLDivElement;
  private elExportAcoBtn!: HTMLButtonElement;
  private elSaveCharBtn!: HTMLButtonElement;
  private elSaveCharPanel!: HTMLDivElement;
  private elSaveCharForm!: HTMLFormElement;
  private elCharNameInput!: HTMLInputElement;
  private elCharTagsInput!: HTMLInputElement;
  private elCharNotesInput!: HTMLInputElement;
  private elSaveCharCopyBtn!: HTMLButtonElement;
  private elActiveCharPill!: HTMLDivElement;
  private elCopyHexBtn!: HTMLButtonElement;
  private elToggleHashBtn!: HTMLButtonElement;
  private elCopyBbBtn!: HTMLButtonElement;
  private elExportCardBtn!: HTMLButtonElement;
  private elAcoPreviewStrip!: HTMLDivElement;

  // Library & Companion DOM refs
  private elLibSearch!: HTMLInputElement;
  private elLibTagChips!: HTMLDivElement;
  private elLibPackBar!: HTMLDivElement;
  private elLibPackSummary!: HTMLElement;
  private elLibGrid!: HTMLDivElement;
  private elLibBatchUrlPanel!: HTMLDivElement;
  private elLibBatchUrlTextarea!: HTMLTextAreaElement;
  private elLibBatchUrlStatus!: HTMLElement;
  private elLibBatchUrlRunBtn!: HTMLButtonElement;
  private elLibCsPanel!: HTMLDivElement;
  private elLibCsBookmarkletLink!: HTMLAnchorElement;
  private elLibCsPasteInput!: HTMLTextAreaElement;
  private elLibCsHtmlInput!: HTMLInputElement;
  private elLibCsGroupsWrap!: HTMLDivElement;
  private elLibCsOwnerSummary!: HTMLElement;
  private elLibCsGroupsList!: HTMLDivElement;
  private elLibCsDedupChk!: HTMLInputElement;
  private elLibCsSkipExistingChk!: HTMLInputElement;
  private elLibCsTagGroupChk!: HTMLInputElement;
  private elLibCsMaxPetsInput!: HTMLInputElement;
  private elLibCsImportBtn!: HTMLButtonElement;
  private elLibCsStopBtn!: HTMLButtonElement;
  private elLibCsProgressTrack!: HTMLDivElement;
  private elLibCsProgressFill!: HTMLDivElement;
  private elLibCsStatus!: HTMLElement;
  private csStagedOwner: string | null = null;
  private csStagedGroups: Array<{ name: string; pets: ImportedCsPet[] }> = [];
  private csSelectedGroupNames = new Set<string>();
  private csCollectionRunning = false;
  private csCollectionAbort = false;

  // Durability & Encrypted Sync state
  private deletedIds: Record<string, number> = {};
  private lastBackupAt = 0;
  private lastLibraryChangeAt = 0;
  private lastSyncAt = 0;
  private autoBackupHandle: AutoBackupFileHandle | null = null;
  private syncCode: string | null = null;
  private syncKeys: SyncKeyBundle | null = null;
  private syncCodeVisible = false;
  private syncInFlight = false;
  private syncDebounceTimer: number | null = null;

  private elDurabilityText!: HTMLElement;
  private elQuickBackupBtn!: HTMLButtonElement;
  private elSyncNowBarBtn!: HTMLButtonElement;
  private elSyncToggleBtn!: HTMLButtonElement;
  private elAutoFileBtn!: HTMLButtonElement;
  private elSyncPanel!: HTMLDivElement;
  private elSyncSetupView!: HTMLDivElement;
  private elSyncActiveView!: HTMLDivElement;
  private elSyncCodeInput!: HTMLInputElement;
  private elSyncCreateBtn!: HTMLButtonElement;
  private elSyncConnectBtn!: HTMLButtonElement;
  private elSyncCodeDisplay!: HTMLElement;
  private elSyncRevealBtn!: HTMLButtonElement;
  private elSyncPanelNowBtn!: HTMLButtonElement;
  private elSyncStatusLine!: HTMLElement;
  private elCompanionSelect!: HTMLSelectElement;
  private elCompanionRefToggleBtn!: HTMLButtonElement;
  private elCompanionRefBox!: HTMLDivElement;
  private elCompanionRefMeta!: HTMLDivElement;
  private elCompanionClearHlBtn!: HTMLButtonElement;
  private elCompanionRefViewport!: HTMLDivElement;
  private elCompanionRefFallback!: HTMLDivElement;
  private elCompanionRefThumb!: HTMLImageElement;
  private elCompanionAcoBtn!: HTMLButtonElement;
  private elCompanionCardBtn!: HTMLButtonElement;
  private elCompanionHashBtn!: HTMLButtonElement;
  private elCompanionBody!: HTMLDivElement;
  private elCropNudgeBar!: HTMLDivElement;
  private elSwatchCount!: HTMLElement;
  private elPanelGradients!: HTMLElement;
  private elGradientCount!: HTMLElement;
  private elSwatchGrid!: HTMLDivElement;
  private elGradientList!: HTMLDivElement;
  private elTolSlider!: HTMLInputElement;
  private elTolLabel!: HTMLElement;
  private elAddHexForm!: HTMLFormElement;
  private elAddHexInput!: HTMLInputElement;
  private elCompareBody!: HTMLDivElement;
  private elToast!: HTMLDivElement;

  mount(): void {
    this.initTheme();
    this.relayUrl = resolveEffectiveRelayUrl(localStorage.getItem(RELAY_STORAGE_KEY));
    this.loadDurabilityState();
    this.cacheDom();
    this.syncRelayUi();
    this.inspector = new CanvasInspector(this.elCanvasViewport, {
      onPixelHover: (sample) => this.handlePixelHover(sample),
      onPixelPick: (sample) => this.handlePixelPick(sample),
      onRoiChange: (roi) => this.handleRoiChange(roi),
    });

    this.companionInspector = new CanvasInspector(this.elCompanionRefViewport, {
      onPixelHover: () => {},
      onPixelPick: (sample) => this.handleCompanionRefPick(sample),
    });
    this.bindEvents();
    this.registerServiceWorker();
    this.renderAll();
    void this.requestPersistentStorage();
    void this.loadLibraryFromDb();
    void this.handleInboundHandoff();
  }

  private loadDurabilityState(): void {
    this.lastBackupAt = Number.parseInt(localStorage.getItem(LAST_BACKUP_STORAGE_KEY) ?? "0", 10) || 0;
    this.lastLibraryChangeAt = Number.parseInt(localStorage.getItem(LAST_CHANGE_STORAGE_KEY) ?? "0", 10) || 0;
    this.lastSyncAt = Number.parseInt(localStorage.getItem(LAST_SYNC_STORAGE_KEY) ?? "0", 10) || 0;
    const savedCode = localStorage.getItem(SYNC_CODE_STORAGE_KEY);
    this.syncCode = savedCode && isValidSyncCode(savedCode) ? normalizeSyncCode(savedCode) : null;
    try {
      const rawDel = localStorage.getItem(DELETED_IDS_STORAGE_KEY);
      if (rawDel) {
        const parsed = JSON.parse(rawDel) as Record<string, unknown>;
        const clean: Record<string, number> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "number" && Number.isFinite(v) && v > 0) clean[k] = Math.round(v);
        }
        this.deletedIds = clean;
      }
    } catch {
      this.deletedIds = {};
    }
  }

  private persistDeletedIds(): void {
    try {
      if (Object.keys(this.deletedIds).length === 0) {
        localStorage.removeItem(DELETED_IDS_STORAGE_KEY);
      } else {
        localStorage.setItem(DELETED_IDS_STORAGE_KEY, JSON.stringify(this.deletedIds));
      }
    } catch {
      // Ignore storage quota errors
    }
  }

  private async requestPersistentStorage(): Promise<void> {
    if (!navigator.storage?.persist) return;
    try {
      await navigator.storage.persist();
    } catch {
      // Ignore unsupported environments
    }
  }

  private async loadLibraryFromDb(): Promise<void> {
    this.library = await this.libraryDb.listCharacters();
    this.renderLibraryBadge();
    this.renderLibraryView();
    this.renderCompanionView();
    this.renderComparePanel();
    if (this.syncCode) {
      void this.performSync(true);
    }
  }

  private initTheme(): void {
    const saved = localStorage.getItem("piyosuke-theme");
    const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches;
    const theme = saved ?? (prefersDark ? "dark" : "light");
    document.documentElement.setAttribute("data-theme", theme);
  }

  private cacheDom(): void {
    const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
    this.elModeExtract = $("tab-extract");
    this.elModeCompare = $("tab-compare");
    this.elModeLibrary = $("tab-library");
    this.elModeCompanion = $("tab-companion");
    this.elLibraryBadge = $("library-count-badge");
    this.elThemeBtn = $("btn-theme");
    this.elHelpBtn = $("btn-help");
    this.elHelpModal = $("help-modal");
    this.elHelpCloseBtn = $("btn-help-close");
    this.elHelpTabGuide = $("help-tab-guide");
    this.elHelpTabStart = $("help-tab-start");
    this.elHelpPanelGuide = $("help-panel-guide");
    this.elHelpPanelStart = $("help-panel-start");

    this.elWorkspaceStudio = $("workspace-studio");
    this.elViewLibrary = $("view-library");
    this.elViewCompanion = $("view-companion");

    this.elCanvasTitle = $("canvas-title");
    this.elCanvasPanel = $("canvas-panel");
    this.elCanvasViewport = $("canvas-viewport");
    this.elDropzone = $("dropzone");
    this.elDropzoneTitle = $("dropzone-title");
    this.elDropzoneDesc = $("dropzone-desc");
    this.elReplaceImageBtn = $("btn-replace-image");
    this.elToolbarPasteBtn = $("btn-toolbar-paste");
    this.elToolbarUrlBtn = $("btn-toolbar-url");
    this.elLoadDemoBtn = $("btn-load-demo");
    this.elLoadAcoBtn = $("btn-load-aco");
    this.elFileInput = $("file-input");
    this.elAcoInput = $("aco-input");
    this.elWipFileInput = $("wip-file-input");
    this.elBatchFileInput = $("batch-file-input");
    this.elLibJsonInput = $("lib-json-input");
    this.elCanvasFooterInfo = $("canvas-footer-info");
    this.elLiveSample = $("live-sample");
    this.elLoupeBtn = $("btn-loupe");
    this.elCropRoiBtn = $("btn-crop-roi");
    this.elClearCropBtn = $("btn-clear-crop");
    this.elPeekRefBtn = $("btn-peek-ref");
    this.elHeatmapBtn = $("btn-heatmap");
    this.elClearHighlightBtn = $("btn-clear-highlight");
    this.elCompareRefBanner = $("compare-ref-banner");
    this.elCompareRefBannerText = $("compare-ref-banner-text");
    this.elUrlLoaderBar = $("url-loader-bar");
    this.elUrlLoaderForm = $("url-loader-form");
    this.elUrlLoaderInput = $("url-loader-input");
    this.elUrlFetchBtn = $("btn-url-fetch");
    this.elRelayToggleBtn = $("btn-relay-toggle");
    this.elRelayConfigRow = $("relay-config-row");
    this.elRelayUrlInput = $("relay-url-input");
    this.elUrlLoaderStatus = $("url-loader-status");
    this.elShortcutPasteBanner = $("shortcut-paste-banner");

    this.elExtractRail = $("rail-extract");
    this.elCompareRail = $("rail-compare");
    this.elExportAcoBtn = $("btn-export-aco");
    this.elSaveCharBtn = $("btn-save-character");
    this.elSaveCharPanel = $("save-char-panel");
    this.elSaveCharForm = $("save-char-form");
    this.elCharNameInput = $("char-name-input");
    this.elCharTagsInput = $("char-tags-input");
    this.elCharNotesInput = $("char-notes-input");
    this.elSaveCharCopyBtn = $("btn-save-char-copy");
    this.elActiveCharPill = $("active-char-pill");
    this.elCopyHexBtn = $("btn-copy-hex");
    this.elToggleHashBtn = $("btn-toggle-hash");
    this.elCopyBbBtn = $("btn-copy-bbcode");
    this.elExportCardBtn = $("btn-export-card");
    this.elAcoPreviewStrip = $("aco-preview-strip");

    this.elLibSearch = $("lib-search");
    this.elLibTagChips = $("lib-tag-chips");
    this.elLibPackBar = $("lib-pack-bar");
    this.elLibPackSummary = $("lib-pack-summary");
    this.elLibGrid = $("lib-grid");
    this.elLibBatchUrlPanel = $("lib-batch-url-panel");
    this.elLibBatchUrlTextarea = $("lib-batch-url-textarea");
    this.elLibBatchUrlStatus = $("lib-batch-url-status");
    this.elLibBatchUrlRunBtn = $("btn-lib-batch-url-run");
    this.elLibCsPanel = $("lib-cs-collection-panel");
    this.elLibCsBookmarkletLink = $("btn-cs-bookmarklet");
    this.elLibCsPasteInput = $("lib-cs-paste-input");
    this.elLibCsHtmlInput = $("cs-html-input");
    this.elLibCsGroupsWrap = $("lib-cs-groups-wrap");
    this.elLibCsOwnerSummary = $("lib-cs-owner-summary");
    this.elLibCsGroupsList = $("lib-cs-groups-list");
    this.elLibCsDedupChk = $("chk-cs-dedup");
    this.elLibCsSkipExistingChk = $("chk-cs-skip-existing");
    this.elLibCsTagGroupChk = $("chk-cs-tag-group");
    this.elLibCsMaxPetsInput = $("num-cs-max-pets");
    this.elLibCsImportBtn = $("btn-lib-cs-import");
    this.elLibCsStopBtn = $("btn-lib-cs-stop");
    this.elLibCsProgressTrack = $("lib-cs-progress-track");
    this.elLibCsProgressFill = $("lib-cs-progress-fill");
    this.elLibCsStatus = $("lib-cs-status");

    this.elDurabilityText = $("lib-durability-text");
    this.elQuickBackupBtn = $("btn-lib-quick-backup");
    this.elSyncNowBarBtn = $("btn-lib-sync-now");
    this.elSyncToggleBtn = $("btn-lib-sync-toggle");
    this.elAutoFileBtn = $("btn-lib-auto-file");
    this.elSyncPanel = $("lib-sync-panel");
    this.elSyncSetupView = $("sync-setup-view");
    this.elSyncActiveView = $("sync-active-view");
    this.elSyncCodeInput = $("sync-code-input");
    this.elSyncCreateBtn = $("btn-sync-create");
    this.elSyncConnectBtn = $("btn-sync-connect");
    this.elSyncCodeDisplay = $("sync-code-display");
    this.elSyncRevealBtn = $("btn-sync-reveal");
    this.elSyncPanelNowBtn = $("btn-sync-panel-now");
    this.elSyncStatusLine = $("sync-status-line");

    if (typeof (window as unknown as FileSystemPickerWindow).showSaveFilePicker === "function") {
      this.elAutoFileBtn.classList.remove("hidden");
    }

    const appBaseUrl = `${window.location.origin}${window.location.pathname}`;
    this.elLibCsBookmarkletLink.setAttribute("href", buildCsCollectionBookmarklet(appBaseUrl));
    this.elCompanionSelect = $("companion-char-select");
    this.elCompanionRefToggleBtn = $("btn-companion-ref-toggle");
    this.elCompanionRefBox = $("companion-ref-box");
    this.elCompanionRefMeta = $("companion-ref-meta");
    this.elCompanionClearHlBtn = $("btn-companion-clear-hl");
    this.elCompanionRefViewport = $("companion-ref-viewport");
    this.elCompanionRefFallback = $("companion-ref-fallback");
    this.elCompanionRefThumb = $("companion-ref-thumb");
    this.elCompanionAcoBtn = $("btn-companion-aco");
    this.elCompanionCardBtn = $("btn-companion-card");
    this.elCompanionHashBtn = $("btn-companion-hash");
    this.elCompanionBody = $("companion-body");
    this.elCropNudgeBar = $("crop-nudge-bar");
    this.elSwatchCount = $("swatch-count");
    this.elPanelGradients = $("panel-gradients");
    this.elGradientCount = $("gradient-count");
    this.elSwatchGrid = $("swatch-grid");
    this.elGradientList = $("gradient-list");
    this.elTolSlider = $("tol-slider");
    this.elTolLabel = $("tol-label");
    this.elAddHexForm = $("add-hex-form");
    this.elAddHexInput = $("add-hex-input");
    this.elCompareBody = $("compare-body");
    this.elToast = $("toast");
  }

  private hasActivePalette(): boolean {
    return this.swatches.some((s) => s.included) || this.gradients.some((g) => g.included);
  }

  private getActiveLoadTarget(): "ref" | "wip" {
    return this.mode === "compare" && !this.peekRefInCompare && (this.refImage || this.hasActivePalette())
      ? "wip"
      : "ref";
  }

  private setUrlLoaderOpen(open: boolean, focusInput = false): void {
    this.elUrlLoaderBar.classList.toggle("hidden", !open);
    this.elToolbarUrlBtn.classList.toggle("btn-active", open);
    if (open && focusInput) {
      this.elUrlLoaderInput.focus();
      this.elUrlLoaderInput.select();
    }
  }

  private setUrlStatus(message: string, isError = false): void {
    this.elUrlLoaderStatus.textContent = message;
    this.elUrlLoaderStatus.classList.toggle("is-error", isError);
  }

  private syncRelayUi(): void {
    const isDefault = this.relayUrl === DEFAULT_RELAY_URL;
    this.elRelayUrlInput.value = this.relayUrl ?? "";
    this.elRelayToggleBtn.classList.toggle("btn-active", !isDefault && Boolean(this.relayUrl));
    this.elRelayToggleBtn.textContent = "Settings";
    if (!this.elUrlLoaderStatus.classList.contains("is-error")) {
      this.elUrlLoaderStatus.textContent = isDefault
        ? "Paste any public Chicken Smoothie pet link, image address, or [img] BBCode."
        : this.relayUrl
          ? `Using custom image helper: ${this.relayUrl}`
          : "Built-in CS link helper is off — click Settings → Default to turn it back on.";
    }
  }

  private formatHexForCopy(hex: string): string {
    return this.copyWithHash ? hex : hex.replace(/^#/, "");
  }

  private setHelpTab(tab: "guide" | "start"): void {
    const isGuide = tab === "guide";
    this.elHelpTabGuide.classList.toggle("active", isGuide);
    this.elHelpTabStart.classList.toggle("active", !isGuide);
    this.elHelpTabGuide.setAttribute("aria-selected", String(isGuide));
    this.elHelpTabStart.setAttribute("aria-selected", String(!isGuide));
    this.elHelpPanelGuide.classList.toggle("hidden", !isGuide);
    this.elHelpPanelStart.classList.toggle("hidden", isGuide);
  }

  private openHelpModal(tab: "guide" | "start" = "guide"): void {
    this.setHelpTab(tab);
    this.elHelpModal.classList.remove("hidden");
    this.elHelpCloseBtn.focus();
  }

  private closeHelpModal(): void {
    if (this.elHelpModal.classList.contains("hidden")) return;
    this.elHelpModal.classList.add("hidden");
    this.elHelpBtn.focus();
  }

  private bindEvents(): void {
    this.elModeExtract.addEventListener("click", () => this.setMode("extract"));
    this.elModeCompare.addEventListener("click", () => this.setMode("compare"));
    this.elModeLibrary.addEventListener("click", () => this.setMode("library"));
    this.elModeCompanion.addEventListener("click", () => this.setMode("companion"));

    this.elThemeBtn.addEventListener("click", () => {
      const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      localStorage.setItem("piyosuke-theme", next);
      this.elThemeBtn.textContent = next === "dark" ? "☀" : "☾";
    });
    this.elThemeBtn.textContent =
      document.documentElement.getAttribute("data-theme") === "dark" ? "☀" : "☾";

    // Auto-close popover <details> menus on outside click or menu action
    document.addEventListener("click", (e) => {
      const target = e.target as HTMLElement | null;
      document.querySelectorAll<HTMLDetailsElement>("details.pop-menu[open], details.tune-disclosure[open]").forEach((d) => {
        if (!target || !d.contains(target)) {
          d.open = false;
        } else if (target.closest(".pop-menu-item")) {
          d.open = false;
        }
      });
    });

    this.elHelpBtn.addEventListener("click", () => this.openHelpModal("guide"));
    this.elHelpTabGuide.addEventListener("click", () => this.setHelpTab("guide"));
    this.elHelpTabStart.addEventListener("click", () => this.setHelpTab("start"));
    this.elHelpCloseBtn.addEventListener("click", () => this.closeHelpModal());
    this.elHelpModal.addEventListener("click", (e) => {
      if (e.target === this.elHelpModal) this.closeHelpModal();
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !this.elHelpModal.classList.contains("hidden")) {
        e.preventDefault();
        this.closeHelpModal();
      }
    });

    // Image loading controls
    document.getElementById("btn-choose-file")?.addEventListener("click", () => {
      if (this.mode === "compare" && (this.refImage || this.hasActivePalette())) {
        this.elWipFileInput.click();
      } else {
        this.elFileInput.click();
      }
    });
    this.elReplaceImageBtn.addEventListener("click", () => {
      if (this.mode === "compare" && !this.peekRefInCompare) {
        this.elWipFileInput.click();
      } else {
        this.elFileInput.click();
      }
    });
    document.getElementById("btn-paste-image")?.addEventListener("click", () => this.pasteFromClipboard());
    this.elToolbarPasteBtn.addEventListener("click", () => this.pasteFromClipboard());
    this.elToolbarUrlBtn.addEventListener("click", () => {
      const opening = this.elUrlLoaderBar.classList.contains("hidden");
      this.setUrlLoaderOpen(opening, opening);
    });
    document.getElementById("btn-dropzone-url")?.addEventListener("click", () => this.setUrlLoaderOpen(true, true));
    document.getElementById("btn-url-close")?.addEventListener("click", () => this.setUrlLoaderOpen(false));
    this.elUrlLoaderForm.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.loadImageFromUrl(this.elUrlLoaderInput.value, this.getActiveLoadTarget());
    });
    this.elRelayToggleBtn.addEventListener("click", () => {
      const opening = this.elRelayConfigRow.classList.contains("hidden");
      this.elRelayConfigRow.classList.toggle("hidden", !opening);
      if (opening) this.elRelayUrlInput.focus();
    });
    document.getElementById("btn-relay-save")?.addEventListener("click", () => {
      const raw = this.elRelayUrlInput.value.trim();
      if (!raw) {
        this.relayUrl = DEFAULT_RELAY_URL;
        localStorage.removeItem(RELAY_STORAGE_KEY);
        this.elUrlLoaderStatus.classList.remove("is-error");
        this.syncRelayUi();
        this.elRelayConfigRow.classList.add("hidden");
        this.showToast("Restored default Chicken Smoothie link settings");
        return;
      }
      const normalized = normalizeRelayUrl(raw);
      if (!normalized) {
        this.setUrlStatus("Please enter a valid https:// address.", true);
        return;
      }
      this.relayUrl = normalized;
      if (normalized === DEFAULT_RELAY_URL) localStorage.removeItem(RELAY_STORAGE_KEY);
      else localStorage.setItem(RELAY_STORAGE_KEY, normalized);
      this.elUrlLoaderStatus.classList.remove("is-error");
      this.syncRelayUi();
      this.elRelayConfigRow.classList.add("hidden");
      this.showToast("Saved custom link settings");
    });
    document.getElementById("btn-relay-clear")?.addEventListener("click", () => {
      this.relayUrl = DEFAULT_RELAY_URL;
      localStorage.removeItem(RELAY_STORAGE_KEY);
      this.elUrlLoaderStatus.classList.remove("is-error");
      this.syncRelayUi();
      this.showToast("Restored default Chicken Smoothie link settings");
    });
    document.getElementById("btn-shortcut-paste")?.addEventListener("click", () => {
      void this.pasteFromClipboard();
    });
    document.getElementById("btn-shortcut-dismiss")?.addEventListener("click", () => {
      this.elShortcutPasteBanner.classList.add("hidden");
    });
    window.addEventListener("hashchange", () => {
      void this.handleInboundHandoff();
    });

    this.elLoadDemoBtn.addEventListener("click", () => this.loadDemo(this.mode === "compare"));
    this.elLoadAcoBtn.addEventListener("click", () => this.elAcoInput.click());

    this.elFileInput.addEventListener("change", () => {
      const file = this.elFileInput.files?.[0];
      if (file) void this.loadImageFile(file, "ref");
      this.elFileInput.value = "";
    });
    this.elWipFileInput.addEventListener("change", () => {
      const file = this.elWipFileInput.files?.[0];
      if (file) void this.loadImageFile(file, "wip");
      this.elWipFileInput.value = "";
    });
    this.elAcoInput.addEventListener("change", () => {
      const file = this.elAcoInput.files?.[0];
      if (file) void this.importAcoFile(file);
      this.elAcoInput.value = "";
    });
    this.elBatchFileInput.addEventListener("change", () => {
      const files = this.elBatchFileInput.files;
      if (files && files.length > 0) void this.importBatchFiles(Array.from(files));
      this.elBatchFileInput.value = "";
    });
    this.elLibJsonInput.addEventListener("change", () => {
      const file = this.elLibJsonInput.files?.[0];
      if (file) void this.importLibraryJsonFile(file);
      this.elLibJsonInput.value = "";
    });

    // Drag & drop anywhere on the viewport
    const onDrag = (e: DragEvent) => {
      e.preventDefault();
      this.elDropzone.classList.add("drag-over");
    };
    const onDragLeave = () => this.elDropzone.classList.remove("drag-over");
    this.elCanvasViewport.addEventListener("dragover", onDrag);
    this.elCanvasViewport.addEventListener("dragleave", onDragLeave);
    this.elCanvasViewport.addEventListener("drop", (e) => {
      e.preventDefault();
      this.elDropzone.classList.remove("drag-over");
      const file = e.dataTransfer?.files?.[0];
      if (!file) return;
      if (file.name.toLowerCase().endsWith(".aco")) {
        void this.importAcoFile(file);
      } else if (file.type.startsWith("image/")) {
        void this.loadImageFile(file, this.getActiveLoadTarget());
      }
    });

    // Global paste shortcut (Cmd+V / Ctrl+V) — accepts copied images or CS image URLs/BBCode
    window.addEventListener("paste", (e) => {
      if (
        document.activeElement instanceof HTMLInputElement ||
        document.activeElement instanceof HTMLTextAreaElement
      ) {
        return;
      }
      const items = e.clipboardData?.items;
      if (items) {
        for (const item of items) {
          if (item.type.startsWith("image/")) {
            const blob = item.getAsFile();
            if (blob) {
              e.preventDefault();
              this.elShortcutPasteBanner.classList.add("hidden");
              void this.loadImageFile(blob, this.getActiveLoadTarget());
              return;
            }
          }
        }
      }
      const pastedText = e.clipboardData?.getData("text/plain")?.trim();
      if (pastedText && parseImageInputUrl(pastedText)) {
        e.preventDefault();
        this.setUrlLoaderOpen(true, false);
        this.elUrlLoaderInput.value = pastedText;
        void this.loadImageFromUrl(pastedText, this.getActiveLoadTarget());
      }
    });

    // Canvas toolbar: zoom, backdrop, loupe, crop ROI, peek ref, heatmap
    document.querySelectorAll<HTMLButtonElement>("[data-zoom]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = btn.dataset.zoom!;
        this.zoom = val === "fit" ? "fit" : (Number(val) as 1 | 2 | 4);
        this.inspector.setZoom(this.zoom);
        document.querySelectorAll("[data-zoom]").forEach((b) => b.classList.toggle("btn-active", b === btn));
      });
    });

    document.querySelectorAll<HTMLButtonElement>("[data-backdrop]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.backdrop = btn.dataset.backdrop as BackdropMode;
        this.inspector.setBackdrop(this.backdrop);
        this.companionInspector.setBackdrop(this.backdrop);
        document.querySelectorAll("[data-backdrop]").forEach((b) => b.classList.toggle("btn-active", b === btn));
      });
    });

    this.elLoupeBtn.addEventListener("click", () => {
      this.loupeMode = !this.loupeMode;
      if (this.loupeMode && this.cropMode) {
        this.cropMode = false;
        this.elCropRoiBtn.classList.remove("btn-active");
      }
      this.inspector.setLoupeMode(this.loupeMode);
      this.elLoupeBtn.classList.toggle("btn-active", this.loupeMode);
      if (this.loupeMode) {
        this.showToast("Eyedropper on — drag over the picture to pick any exact color");
      }
    });

    this.elCropRoiBtn.addEventListener("click", () => {
      const canCrop =
        (this.mode === "extract" && this.refImage !== null) ||
        (this.mode === "compare" && this.wipImage !== null);
      if (!canCrop) return;
      this.cropMode = !this.cropMode;
      if (this.cropMode) {
        this.peekRefInCompare = false;
        if (this.loupeMode) {
          this.loupeMode = false;
          this.elLoupeBtn.classList.remove("btn-active");
        }
      }
      this.inspector.setCropMode(this.cropMode);
      this.elCropRoiBtn.classList.toggle("btn-active", this.cropMode);
      this.syncCanvasImage();
      if (this.cropMode) {
        this.showToast(
          this.mode === "extract"
            ? "Drag a box around just one pet or color chart"
            : "Drag a box around your drawing to ignore Oekaki toolbars",
        );
      }
    });

    this.elClearCropBtn.addEventListener("click", () => {
      this.handleRoiChange(null);
    });

    this.elPeekRefBtn.addEventListener("click", () => {
      if (!this.refImage) return;
      this.peekRefInCompare = !this.peekRefInCompare;
      this.peekRefLabel = "Viewing Original Ref";
      if (!this.peekRefInCompare) this.lockedHighlightOwner = null;
      this.syncCanvasImage();
    });

    document.getElementById("btn-back-to-wip")?.addEventListener("click", () => {
      this.peekRefInCompare = false;
      this.lockedHighlightOwner = null;
      this.syncCanvasImage();
    });

    this.elHeatmapBtn.addEventListener("click", () => {
      this.showHeatmap = !this.showHeatmap;
      this.elHeatmapBtn.classList.toggle("btn-active", this.showHeatmap);
      this.syncCanvasOverlay();
    });

    this.elClearHighlightBtn.addEventListener("click", () => {
      this.lockedHighlightOwner = null;
      this.syncCanvasOverlay();
      this.syncHighlightClasses();
    });

    // Sensitivity slider
    this.elTolSlider.addEventListener("input", () => {
      this.mergeTolerance = Number(this.elTolSlider.value) / 1000;
      this.elTolLabel.textContent = this.formatMergeToleranceLabel(this.mergeTolerance);
    });
    this.elTolSlider.addEventListener("change", () => {
      this.runExtraction();
    });

    // Manual hex add
    this.elAddHexForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const rgb = parseHex(this.elAddHexInput.value);
      if (!rgb) {
        this.showToast("Enter a 6-digit hex like #FF6699");
        return;
      }
      this.addCustomSwatch(rgb);
      this.elAddHexInput.value = "";
    });

    // Exports, Palette Card PNG, Save to Library, & hex prefix format
    this.elExportAcoBtn.addEventListener("click", () => this.downloadAco());
    this.elSaveCharBtn.addEventListener("click", () => this.toggleSaveCharacterPanel());
    this.elSaveCharForm.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.saveCurrentCharacter(false);
    });
    this.elSaveCharCopyBtn.addEventListener("click", () => {
      void this.saveCurrentCharacter(true);
    });
    document.getElementById("btn-save-char-cancel")?.addEventListener("click", () => {
      this.elSaveCharPanel.classList.add("hidden");
    });
    this.elCopyHexBtn.addEventListener("click", () => this.copyHexExport());
    this.elToggleHashBtn.addEventListener("click", () => this.toggleCopyHashFormat());
    this.elCopyBbBtn.addEventListener("click", () => this.copyBbcodeExport());
    this.elExportCardBtn.addEventListener("click", () => void this.downloadPaletteCardPng());

    // Library controls
    this.elLibSearch.addEventListener("input", () => {
      this.librarySearch = this.elLibSearch.value;
      this.renderLibraryView();
    });
    document.getElementById("btn-lib-batch-files")?.addEventListener("click", () => {
      this.elBatchFileInput.click();
    });
    document.getElementById("btn-lib-cs-collection")?.addEventListener("click", () => {
      const opening = this.elLibCsPanel.classList.contains("hidden");
      this.elLibCsPanel.classList.toggle("hidden", !opening);
      if (opening) {
        this.elLibBatchUrlPanel.classList.add("hidden");
      }
    });
    document.getElementById("btn-lib-cs-close")?.addEventListener("click", () => {
      if (this.csCollectionRunning) this.csCollectionAbort = true;
      this.elLibCsPanel.classList.add("hidden");
    });
    this.elLibCsBookmarkletLink.addEventListener("click", (e) => {
      e.preventDefault();
      this.showToast("Drag this button up to your bookmarks bar! (On iPad, tap Copy for iPad instead)");
    });
    document.getElementById("btn-cs-copy-bookmarklet")?.addEventListener("click", async () => {
      const code = this.elLibCsBookmarkletLink.getAttribute("href") ?? "";
      if (!code) return;
      await this.copyText(code, "Copied! On iPad Safari, edit any bookmark and paste this as its address");
    });
    document.getElementById("btn-lib-cs-scan")?.addEventListener("click", () => {
      const payload = parseCsPetsFromTextOrHtml(this.elLibCsPasteInput.value);
      if (payload.pets.length === 0) {
        this.setCsCollectionStatus(
          "No Chicken Smoothie pets found—try pasting pet links or [img] BBCode from your My Pets page.",
          true,
        );
        return;
      }
      this.stageCsCollectionPayload(payload);
    });
    document.getElementById("btn-lib-cs-file")?.addEventListener("click", () => {
      this.elLibCsHtmlInput.click();
    });
    this.elLibCsHtmlInput.addEventListener("change", async () => {
      const files = this.elLibCsHtmlInput.files;
      if (!files || files.length === 0) return;
      const mergedPets: ImportedCsPet[] = [];
      const seenIds = new Set<string>();
      let owner: string | null = null;
      for (const file of Array.from(files)) {
        const text = await file.text();
        const parsed = parseCsPetsFromTextOrHtml(text);
        if (parsed.owner && !owner) owner = parsed.owner;
        for (const pet of parsed.pets) {
          if (seenIds.has(pet.id)) continue;
          seenIds.add(pet.id);
          mergedPets.push(pet);
        }
      }
      this.elLibCsHtmlInput.value = "";
      if (mergedPets.length === 0) {
        this.setCsCollectionStatus("No Chicken Smoothie pets found in that saved page.", true);
        return;
      }
      this.stageCsCollectionPayload({ owner, pets: mergedPets });
    });
    document.getElementById("btn-lib-cs-sel-smart")?.addEventListener("click", () => {
      this.csSelectedGroupNames.clear();
      for (const g of this.csStagedGroups) {
        if (g.pets.length > 0 && g.pets.length <= 200) this.csSelectedGroupNames.add(g.name);
      }
      this.renderCsCollectionGroups();
    });
    document.getElementById("btn-lib-cs-sel-all")?.addEventListener("click", () => {
      this.csSelectedGroupNames.clear();
      for (const g of this.csStagedGroups) {
        if (g.pets.length > 0) this.csSelectedGroupNames.add(g.name);
      }
      this.renderCsCollectionGroups();
    });
    document.getElementById("btn-lib-cs-sel-none")?.addEventListener("click", () => {
      this.csSelectedGroupNames.clear();
      this.renderCsCollectionGroups();
    });
    this.elLibCsImportBtn.addEventListener("click", () => {
      void this.runCsCollectionImport();
    });
    this.elLibCsStopBtn.addEventListener("click", () => {
      this.csCollectionAbort = true;
      this.elLibCsStopBtn.disabled = true;
      this.elLibCsStatus.textContent = "Stopping after current pet…";
    });
    document.getElementById("btn-lib-batch-urls")?.addEventListener("click", () => {
      const opening = this.elLibBatchUrlPanel.classList.contains("hidden");
      this.elLibBatchUrlPanel.classList.toggle("hidden", !opening);
      if (opening) {
        this.elLibCsPanel.classList.add("hidden");
        this.elLibBatchUrlTextarea.focus();
      }
    });
    document.getElementById("btn-lib-batch-url-close")?.addEventListener("click", () => {
      this.elLibBatchUrlPanel.classList.add("hidden");
    });
    this.elLibBatchUrlRunBtn.addEventListener("click", () => {
      void this.importBatchUrls(this.elLibBatchUrlTextarea.value);
    });
    document.getElementById("btn-lib-export-json")?.addEventListener("click", () => {
      void this.exportLibraryJson(false);
    });
    document.getElementById("btn-lib-export-full")?.addEventListener("click", () => {
      void this.exportLibraryJson(true);
    });
    this.elAutoFileBtn.addEventListener("click", () => {
      void this.linkAutoBackupFile();
    });
    this.elQuickBackupBtn.addEventListener("click", () => {
      void this.exportLibraryJson(false);
    });
    this.elSyncToggleBtn.addEventListener("click", () => {
      const opening = this.elSyncPanel.classList.contains("hidden");
      this.elSyncPanel.classList.toggle("hidden", !opening);
      if (opening) {
        this.elLibCsPanel.classList.add("hidden");
        this.elLibBatchUrlPanel.classList.add("hidden");
        this.renderSyncPanel();
      }
    });
    document.getElementById("btn-sync-close")?.addEventListener("click", () => {
      this.elSyncPanel.classList.add("hidden");
    });
    document.getElementById("btn-sync-active-close")?.addEventListener("click", () => {
      this.elSyncPanel.classList.add("hidden");
    });
    this.elSyncCreateBtn.addEventListener("click", () => {
      void this.createNewSyncCode();
    });
    document.getElementById("sync-connect-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.connectExistingSyncCode(this.elSyncCodeInput.value);
    });
    this.elSyncRevealBtn.addEventListener("click", () => {
      this.syncCodeVisible = !this.syncCodeVisible;
      this.renderSyncPanel();
    });
    document.getElementById("btn-sync-copy")?.addEventListener("click", () => {
      if (!this.syncCode) return;
      void this.copyText(this.syncCode, "Copied your 6-word Sync Code — save it in Notes!");
    });
    this.elSyncNowBarBtn.addEventListener("click", () => {
      void this.performSync(false);
    });
    this.elSyncPanelNowBtn.addEventListener("click", () => {
      void this.performSync(false);
    });
    document.getElementById("btn-sync-disconnect")?.addEventListener("click", () => {
      this.disconnectSync();
    });
    document.getElementById("btn-lib-import-json")?.addEventListener("click", () => {
      this.elLibJsonInput.click();
    });
    document.getElementById("btn-lib-pack-aco")?.addEventListener("click", () => {
      this.downloadLibraryPackAco();
    });
    document.getElementById("btn-lib-pack-bbcode")?.addEventListener("click", () => {
      this.copyLibraryPackBbcode();
    });
    document.getElementById("btn-lib-pack-clear")?.addEventListener("click", () => {
      this.selectedLibraryIds.clear();
      this.renderLibraryView();
    });

    // Smart ref-sheet palette-box crop nudge
    document.getElementById("btn-crop-nudge")?.addEventListener("click", () => {
      if (!this.refImage) return;
      this.cropMode = true;
      this.loupeMode = false;
      this.inspector.setLoupeMode(false);
      this.elLoupeBtn.classList.remove("btn-active");
      this.inspector.setCropMode(true);
      this.elCropRoiBtn.classList.add("btn-active");
      this.syncCanvasImage();
      this.showToast("Drag a box around the palette dots or character!");
    });
    document.getElementById("btn-crop-nudge-dismiss")?.addEventListener("click", () => {
      this.cropNudgeDismissed = true;
      this.elCropNudgeBar.classList.add("hidden");
    });

    // Companion controls (zoomable Character Reference + swatches)
    this.elCompanionSelect.addEventListener("change", () => {
      const id = this.elCompanionSelect.value;
      if (id === "__workspace__") return;
      const char = this.library.find((c) => c.id === id);
      if (char) void this.loadSavedCharacter(char, "companion");
    });
    this.elCompanionRefToggleBtn.addEventListener("click", () => {
      this.companionShowRef = !this.companionShowRef;
      this.syncCompanionRefView();
    });
    this.elCompanionClearHlBtn.addEventListener("click", () => {
      this.companionHighlightOwner = null;
      this.companionHighlightSwatchId = null;
      this.companionInspector.clearOverlay();
      this.elCompanionClearHlBtn.classList.add("hidden");
      this.syncCompanionSwatchHighlight();
    });
    document.querySelectorAll<HTMLButtonElement>("[data-comp-zoom]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = btn.dataset.compZoom;
        this.companionZoom = val === "fit" ? "fit" : (Number(val) as 1 | 2);
        this.companionInspector.setZoom(this.companionZoom);
        document.querySelectorAll<HTMLButtonElement>("[data-comp-zoom]").forEach((b) => {
          b.classList.toggle("btn-active", b === btn);
        });
      });
    });
    this.elCompanionAcoBtn.addEventListener("click", () => this.downloadAco());
    this.elCompanionCardBtn.addEventListener("click", () => void this.downloadPaletteCardPng());
    this.elCompanionHashBtn.addEventListener("click", () => this.toggleCopyHashFormat());
  }

  private formatMergeToleranceLabel(tol: number): string {
    if (tol <= 0.015) return "Exact";
    if (tol <= 0.028) return "Normal";
    if (tol <= 0.044) return "Simple";
    return "Minimal";
  }

  private toggleCopyHashFormat(): void {
    this.copyWithHash = !this.copyWithHash;
    const label = this.copyWithHash ? "Copy as #HEX" : "Copy as HEX (no #)";
    this.elToggleHashBtn.textContent = label;
    this.elCompanionHashBtn.textContent = label;
    this.showToast(this.copyWithHash ? "Copied hex codes will include #" : "Copied hex codes won't include #");
  }

  private setMode(mode: AppMode): void {
    this.mode = mode;
    this.lockedHighlightOwner = null;
    this.peekRefInCompare = false;
    if (this.cropMode) {
      this.cropMode = false;
      this.inspector.setCropMode(false);
      this.elCropRoiBtn.classList.remove("btn-active");
    }

    this.elModeExtract.classList.toggle("active", mode === "extract");
    this.elModeCompare.classList.toggle("active", mode === "compare");
    this.elModeLibrary.classList.toggle("active", mode === "library");
    this.elModeCompanion.classList.toggle("active", mode === "companion");

    this.elModeExtract.setAttribute("aria-selected", String(mode === "extract"));
    this.elModeCompare.setAttribute("aria-selected", String(mode === "compare"));
    this.elModeLibrary.setAttribute("aria-selected", String(mode === "library"));
    this.elModeCompanion.setAttribute("aria-selected", String(mode === "companion"));

    const isStudio = mode === "extract" || mode === "compare";
    this.elWorkspaceStudio.classList.toggle("hidden", !isStudio);
    this.elViewLibrary.classList.toggle("hidden", mode !== "library");
    this.elViewCompanion.classList.toggle("hidden", mode !== "companion");

    this.elExtractRail.classList.toggle("hidden", mode !== "extract");
    this.elCompareRail.classList.toggle("hidden", mode !== "compare");

    if (mode === "compare" && this.wipImage && this.hasActivePalette()) {
      this.runComparison();
    }
    if (isStudio) {
      this.syncCanvasImage();
    }
    if (mode === "companion") {
      this.syncCompanionRefView();
    }
    this.renderAll();
  }

  private async pasteFromClipboard(): Promise<void> {
    if (!navigator.clipboard?.read) {
      this.showToast("Press Cmd/Ctrl+V or click Open Picture");
      return;
    }
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const imgType = item.types.find((t) => t.startsWith("image/"));
        if (imgType) {
          const blob = await item.getType(imgType);
          this.elShortcutPasteBanner.classList.add("hidden");
          await this.loadImageFile(blob, this.getActiveLoadTarget());
          return;
        }
      }
      for (const item of items) {
        if (item.types.includes("text/plain")) {
          const textBlob = await item.getType("text/plain");
          const text = (await textBlob.text()).trim();
          if (parseImageInputUrl(text)) {
            this.elShortcutPasteBanner.classList.add("hidden");
            this.setUrlLoaderOpen(true, false);
            this.elUrlLoaderInput.value = text;
            await this.loadImageFromUrl(text, this.getActiveLoadTarget());
            return;
          }
        }
      }
      this.showToast("No picture or Chicken Smoothie link found on your clipboard");
    } catch {
      this.showToast("Press Cmd/Ctrl+V to paste, or click Open Picture");
    }
  }

  private async loadImageFromUrl(
    rawInput: string,
    target: "ref" | "wip",
    preferredName?: string,
  ): Promise<void> {
    const parsed = parseImageInputUrl(rawInput);
    if (!parsed) {
      this.setUrlStatus("Paste a valid CS Oekaki thread, pet link, image address, or [img] BBCode.", true);
      return;
    }

    if (parsed.topicParams) {
      this.setUrlStatus(
        "Forum threads can't be opened by link alone—click your “Send Pets to Piyosuke” bookmark while on the thread, or right-click the drawing → Copy Image Address and paste it here!",
        true,
      );
      return;
    }

    this.elUrlFetchBtn.disabled = true;
    this.elUrlFetchBtn.textContent = "Loading…";

    const targetImageUrl = parsed.url;
    const resolvedName = preferredName?.trim() || parsed.suggestedName;

    try {
      const useRelay = Boolean(this.relayUrl && parsed.isCsHost);
      const primaryFetchUrl = useRelay
        ? buildRelayFetchUrl(this.relayUrl!, targetImageUrl)
        : targetImageUrl;
      if (!primaryFetchUrl) {
        this.setUrlStatus("Your custom link helper address looks invalid. Click Settings → Default.", true);
        return;
      }

      this.setUrlStatus("Loading picture from Chicken Smoothie…");

      let res: Response | null;
      try {
        res = await fetch(primaryFetchUrl, { mode: "cors", credentials: "omit" });
      } catch {
        res = null;
      }


      if (!res) {
        if (parsed.isCsHost && !this.relayUrl) {
          this.elRelayConfigRow.classList.remove("hidden");
          this.setUrlStatus(
            "Couldn't load directly from Chicken Smoothie—click Settings → Default, or copy the picture and tap Paste.",
            true,
          );
          return;
        }
        this.setUrlStatus(
          useRelay
            ? "Couldn't load that Chicken Smoothie link right now. Copy the picture and tap Paste instead."
            : "That site didn't let the browser open the image directly. Copy the picture and tap Paste instead.",
          true,
        );
        return;
      }

      if (!res.ok) {
        let serverError = `HTTP ${res.status}`;
        try {
          const data = (await res.json()) as { error?: string };
          if (data?.error) serverError = data.error;
        } catch {
          // Response body was not JSON
        }
        this.setUrlStatus(`Couldn't load that picture (${serverError}).`, true);
        return;
      }

      const contentType = res.headers.get("content-type") ?? "";
      if (contentType && !contentType.toLowerCase().startsWith("image/")) {
        this.setUrlStatus(
          "That link opened a webpage (or a private page) instead of a picture. Copy the image and tap Paste instead!",
          true,
        );
        return;
      }

      const blob = await res.blob();
      if (target === "ref") {
        this.activeSourceUrl = targetImageUrl;
      }
      await this.loadImageFile(blob, target, resolvedName);
      this.elUrlLoaderStatus.classList.remove("is-error");
      this.syncRelayUi();
      this.setUrlLoaderOpen(false);
    } finally {
      this.elUrlFetchBtn.disabled = false;
      this.elUrlFetchBtn.textContent = "Load";
    }
  }

  private async handleInboundHandoff(): Promise<void> {
    // 1-click bookmarklet handoff from an Oekaki Reference Sheet / Adoptable thread or single pet page
    if (window.location.hash.startsWith("#cs-ref=")) {
      const hashParams = new URLSearchParams(window.location.hash.slice(1));
      const refUrl = hashParams.get("cs-ref")?.trim() ?? "";
      const refName = hashParams.get("name")?.trim() ?? "";
      window.history.replaceState(null, "", window.location.pathname);
      if (refUrl) {
        this.setMode("extract");
        this.setUrlLoaderOpen(true, false);
        this.elUrlLoaderInput.value = refUrl;
        await this.loadImageFromUrl(refUrl, "ref", refName || undefined);
        return;
      }
    }

    const csPetsPayload = decodeCsPetsHandoff(window.location.hash);
    if (csPetsPayload) {
      window.history.replaceState(null, "", window.location.pathname);
      this.setMode("library");
      this.elLibCsPanel.classList.remove("hidden");
      this.elLibBatchUrlPanel.classList.add("hidden");
      this.stageCsCollectionPayload(csPetsPayload);
      this.showToast(
        `Received ${csPetsPayload.pets.length} Chicken Smoothie pet${csPetsPayload.pets.length === 1 ? "" : "s"} — ready to import`,
      );
      return;
    }

    const handoff = parseInboundHandoff(window.location.search, window.location.hash);
    if (!handoff) return;

    if (handoff.relay) {
      this.relayUrl = handoff.relay;
      localStorage.setItem(RELAY_STORAGE_KEY, handoff.relay);
      this.syncRelayUi();
    }

    if ("mode" in handoff && handoff.mode && handoff.mode !== this.mode) {
      this.setMode(handoff.mode);
    }

    // Clear large base64 fragments or one-shot query params from address bar immediately
    const cleanUrl = `${window.location.pathname}`;
    window.history.replaceState(null, "", cleanUrl);

    if (handoff.kind === "config") {
      this.showToast("Saved Chicken Smoothie relay URL");
      return;
    }

    if (handoff.kind === "clipboard") {
      this.elShortcutPasteBanner.classList.remove("hidden");
      this.showToast("Tap 'Tap to Load Image' to load from Shortcut");
      return;
    }

    const target = this.getActiveLoadTarget();

    if (handoff.kind === "url") {
      this.setUrlLoaderOpen(true, false);
      this.elUrlLoaderInput.value = handoff.rawUrl;
      await this.loadImageFromUrl(handoff.rawUrl, target);
      return;
    }

    const decoded = decodeBase64Image(handoff.rawBase64);
    if (!decoded) {
      this.showToast("Shared image data was invalid or unsupported");
      return;
    }
    const copy = new Uint8Array(decoded.bytes.byteLength);
    copy.set(decoded.bytes);
    const blob = new Blob([copy.buffer], { type: decoded.mime });
    await this.loadImageFile(blob, target, handoff.name ?? "shared-artwork");
  }

  private async loadImageFile(file: Blob, target: "ref" | "wip", fallbackName?: string): Promise<void> {
    try {
      const bitmap = await createImageBitmap(file);
      const displayDims = computeDisplayDimensions(bitmap.width, bitmap.height);
      const fullW = displayDims.width;
      const fullH = displayDims.height;

      // 1. Decode exact full-resolution sRGB pixels for display & 9x9 Loupe,
      //    capped safely within iPadOS WebKit's 16.7 MP (4096x4096) canvas ceiling.
      const fullCanvas = document.createElement("canvas");
      fullCanvas.width = fullW;
      fullCanvas.height = fullH;
      const fullCtx = fullCanvas.getContext("2d", { colorSpace: "srgb" })!;
      if (displayDims.scaled) fullCtx.imageSmoothingEnabled = false;
      fullCtx.drawImage(bitmap, 0, 0, fullW, fullH);
      const fullRgba = fullCtx.getImageData(0, 0, fullW, fullH).data;

      // 2. For very large sheets (>1024px), create a nearest-neighbor subsampled analysis buffer
      //    so synthetic bilinear-blended colors are never invented for extraction/comparison.
      let analysisWidth = fullW;
      let analysisHeight = fullH;
      let analysisRgba = fullRgba;
      const scale = Math.min(1, MAX_ANALYSIS_DIM / Math.max(fullW, fullH));
      if (scale < 1) {
        analysisWidth = Math.max(1, Math.round(fullW * scale));
        analysisHeight = Math.max(1, Math.round(fullH * scale));
        const subCanvas = document.createElement("canvas");
        subCanvas.width = analysisWidth;
        subCanvas.height = analysisHeight;
        const subCtx = subCanvas.getContext("2d", { colorSpace: "srgb" })!;
        subCtx.imageSmoothingEnabled = false;
        subCtx.drawImage(bitmap, 0, 0, analysisWidth, analysisHeight);
        analysisRgba = subCtx.getImageData(0, 0, analysisWidth, analysisHeight).data;
      }
      bitmap.close();

      const rawName = file instanceof File ? file.name : fallbackName ?? "pasted-artwork";
      const name = rawName.replace(/\.[^.]+$/, "") || "artwork";
      const loaded: LoadedImage = {
        name,
        width: fullW,
        height: fullH,
        rgba: fullRgba,
        analysisWidth,
        analysisHeight,
        analysisRgba,
      };

      if (target === "ref") {
        this.refImage = loaded;
        this.refRoiDisplay = null;
        this.cropNudgeDismissed = false;
        this.activeCharacterId = null;
        this.lockedHighlightOwner = null;
        this.companionHighlightOwner = null;
        this.companionHighlightSwatchId = null;
        this.runExtraction();
        if (this.wipImage) this.runComparison();
        if (this.mode === "companion") this.syncCompanionRefView();
        this.showToast(`Loaded ${name} (${fullW}×${fullH})`);
      } else {
        this.wipImage = loaded;
        this.wipRoiDisplay = null;
        this.peekRefInCompare = false;
        this.runComparison();
        this.showToast(`Loaded drawing ${name} (${fullW}×${fullH})`);
      }
      this.syncCanvasImage();
      this.renderAll();
    } catch {
      this.showToast("Could not decode image file");
    }
  }

  private loadDemo(driftedWip: boolean): void {
    if (!driftedWip) {
      const demo = generateDemoCharacter(false);
      this.refImage = {
        name: "demo-character",
        width: demo.width,
        height: demo.height,
        rgba: demo.rgba,
        analysisWidth: demo.width,
        analysisHeight: demo.height,
        analysisRgba: demo.rgba,
      };
      this.refRoiDisplay = null;
      this.activeCharacterId = null;
      this.activeSourceUrl = undefined;
      this.lockedHighlightOwner = null;
      this.runExtraction();
      if (this.wipImage) this.runComparison();
      this.syncCanvasImage();
      this.renderAll();
      this.showToast("Loaded sample pet");
    } else {
      if (!this.refImage && !this.hasActivePalette()) {
        this.loadDemo(false);
      }
      const wip = generateDemoCharacter(true);
      this.wipImage = {
        name: "sample-drawing",
        width: wip.width,
        height: wip.height,
        rgba: wip.rgba,
        analysisWidth: wip.width,
        analysisHeight: wip.height,
        analysisRgba: wip.rgba,
      };
      this.wipRoiDisplay = null;
      this.peekRefInCompare = false;
      this.runComparison();
      this.syncCanvasImage();
      this.renderAll();
      this.showToast("Loaded sample drawing with a couple off-color spots");
    }
  }

  private async importAcoFile(file: File): Promise<void> {
    try {
      const buf = await file.arrayBuffer();
      const colors = readAco(buf);
      if (colors.length === 0) {
        this.showToast("No RGB swatches found in .aco file");
        return;
      }
      const existingHex = new Set(this.swatches.map((s) => s.hex));
      let added = 0;
      for (const rgb of colors) {
        const hex = rgbToHex(rgb);
        if (existingHex.has(hex)) continue;
        existingHex.add(hex);
        this.swatches.push({
          id: `custom-${Date.now()}-${added}`,
          rgb,
          hex,
          lab: rgbToOklab(rgb.r, rgb.g, rgb.b),
          pixelCount: 0,
          coverage: 0,
          role: "custom",
          included: true,
        });
        added++;
      }
      this.onPaletteMutated();
      this.showToast(`Imported ${added} swatches from ${file.name}`);
    } catch {
      this.showToast("Failed to read .aco file");
    }
  }

  private runExtraction(): void {
    if (!this.refImage) return;
    // Preserve custom swatches, labels, explicit exclusions, gradient settings, and highlight lock across tolerance drags
    const customSwatches = this.swatches.filter((s) => s.role === "custom");
    const prevByHex = new Map(this.swatches.map((s) => [s.hex, s]));
    const prevGradients = this.gradients;
    let lockedSwatchHex: string | null = null;
    let lockedGradKey: string | null = null;
    if (this.lockedHighlightOwner !== null && this.extraction) {
      if (this.lockedHighlightOwner >= GRADIENT_OWNER_OFFSET) {
        const gIdx = this.lockedHighlightOwner - GRADIENT_OWNER_OFFSET;
        const prevG = this.extraction.gradients[gIdx];
        if (prevG && prevG.stops.length > 0) {
          lockedGradKey = `${prevG.stops[0]!.hex}->${prevG.stops[prevG.stops.length - 1]!.hex}`;
        }
      } else {
        const prevS = this.extraction.swatches[this.lockedHighlightOwner];
        if (prevS) lockedSwatchHex = prevS.hex;
      }
    }

    const res = extractPaletteAndGradients(
      this.refImage.analysisRgba,
      this.refImage.analysisWidth,
      this.refImage.analysisHeight,
      {
        mergeTolerance: this.mergeTolerance,
        roi: this.mapRoiToAnalysis(this.refImage, this.refRoiDisplay),
      },
    );

    for (const sw of res.swatches) {
      const prev = prevByHex.get(sw.hex);
      if (prev) {
        if (prev.label) sw.label = prev.label;
        sw.included = prev.included;
      }
    }

    // Preserve gradient rampSteps & included toggles by matching endpoint hex pairs
    const prevGradByKey = new Map<string, DetectedGradient>();

    for (const pg of prevGradients) {
      if (pg.stops.length > 0) {
        prevGradByKey.set(`${pg.stops[0]!.hex}->${pg.stops[pg.stops.length - 1]!.hex}`, pg);
      }
    }
    for (const ng of res.gradients) {
      if (ng.stops.length > 0) {
        const matched = prevGradByKey.get(`${ng.stops[0]!.hex}->${ng.stops[ng.stops.length - 1]!.hex}`);
        if (matched) {
          ng.rampSteps = matched.rampSteps;
          ng.included = matched.included;
        }
      }
    }

    // Remap lockedHighlightOwner to the new index, or clear if removed
    if (lockedSwatchHex !== null) {
      const nextIdx = res.swatches.findIndex((s) => s.hex === lockedSwatchHex);
      this.lockedHighlightOwner = nextIdx >= 0 ? nextIdx : null;
    } else if (lockedGradKey !== null) {
      const nextGIdx = res.gradients.findIndex(
        (g) => g.stops.length > 0 && `${g.stops[0]!.hex}->${g.stops[g.stops.length - 1]!.hex}` === lockedGradKey,
      );
      this.lockedHighlightOwner = nextGIdx >= 0 ? GRADIENT_OWNER_OFFSET + nextGIdx : null;
    } else {
      this.lockedHighlightOwner = null;
    }

    this.extraction = res;
    this.swatches = [...res.swatches, ...customSwatches];
    this.gradients = res.gradients;
    if (this.wipImage) this.runComparison();
    this.syncCanvasOverlay();
    this.renderAll();
  }

  private mapRoiToAnalysis(img: LoadedImage, roi: CompareRegion | null): CompareRegion | null {
    if (!roi) return null;
    if (img.width === img.analysisWidth && img.height === img.analysisHeight) return roi;
    const sx = img.analysisWidth / img.width;
    const sy = img.analysisHeight / img.height;
    return {
      x: Math.floor(roi.x * sx),
      y: Math.floor(roi.y * sy),
      width: Math.max(1, Math.ceil(roi.width * sx)),
      height: Math.max(1, Math.ceil(roi.height * sy)),
    };
  }

  private runComparison(): void {
    if (!this.wipImage || !this.hasActivePalette()) {
      this.comparison = null;
      return;
    }
    this.comparison = compareWipAgainstReference(
      this.wipImage.analysisRgba,
      this.wipImage.analysisWidth,
      this.wipImage.analysisHeight,
      this.swatches,
      this.gradients,
      {
        matchTolerance: this.compareTolerance,
        roi: this.mapRoiToAnalysis(this.wipImage, this.wipRoiDisplay),
        ignoreCanvasBg: this.ignoreCanvasBg,
      },
    );
  }

  private onPaletteMutated(): void {
    if (this.wipImage) {
      this.runComparison();
    }
    this.syncCanvasOverlay();
    this.renderAll();
  }

  private handleRoiChange(roi: CompareRegion | null): void {
    if (this.cropMode) {
      this.cropMode = false;
      this.inspector.setCropMode(false);
      this.elCropRoiBtn.classList.remove("btn-active");
    }

    if (this.mode === "extract") {
      this.refRoiDisplay = roi;
      this.lockedHighlightOwner = null;
      this.inspector.setRoi(roi);
      this.runExtraction();
      this.syncCanvasImage();
      if (roi) {
        this.showToast(`Cropped extract area: ${roi.width}×${roi.height}px`);
      } else {
        this.showToast("Cleared crop area (extracting full reference)");
      }
      return;
    }

    this.wipRoiDisplay = roi;
    this.inspector.setRoi(roi);
    this.runComparison();
    this.syncCanvasImage();
    this.renderComparePanel();
    if (roi) {
      this.showToast(`Cropped check area: ${roi.width}×${roi.height}px`);
    } else {
      this.showToast("Cleared crop area (checking full drawing)");
    }
  }

  private syncCanvasImage(): void {
    const isCompare = this.mode === "compare";
    const showingRefInCompare = isCompare && this.peekRefInCompare && this.refImage !== null;
    const active = showingRefInCompare ? this.refImage : isCompare ? this.wipImage : this.refImage;
    const activeRoi = showingRefInCompare ? null : isCompare ? this.wipRoiDisplay : this.refRoiDisplay;

    // Never leave Crop Box active while peeking Original Ref or when no image is loaded
    if ((showingRefInCompare || !active) && this.cropMode) {
      this.cropMode = false;
      this.inspector.setCropMode(false);
      this.elCropRoiBtn.classList.remove("btn-active");
    }

    this.elReplaceImageBtn.textContent = isCompare && !showingRefInCompare ? "Open Drawing…" : "Open…";
    this.elCanvasPanel.classList.toggle("is-empty", !active);
    this.elHeatmapBtn.classList.toggle("hidden", !isCompare || showingRefInCompare || !this.wipImage);
    this.elCropRoiBtn.classList.toggle("hidden", showingRefInCompare || !active);
    this.elClearCropBtn.classList.toggle("hidden", showingRefInCompare || !active || !activeRoi);
    this.elPeekRefBtn.classList.toggle("hidden", !isCompare || !this.refImage || !this.wipImage);
    this.elPeekRefBtn.classList.toggle("btn-active", showingRefInCompare);
    this.elCompareRefBanner.classList.toggle("hidden", !showingRefInCompare);
    if (showingRefInCompare) {
      this.elCompareRefBannerText.textContent = this.peekRefLabel || "Viewing Original Ref";
    }

    if (active) {
      this.elDropzone.classList.add("hidden");
      this.inspector.setImage(active.rgba, active.width, active.height);
      this.inspector.setRoi(activeRoi);
      this.elCanvasTitle.textContent = showingRefInCompare
        ? `Original Ref — ${active.name}`
        : isCompare
          ? `Your Drawing — ${active.name}`
          : active.name;
      const zoomHint = this.loupeMode
        ? "Eyedropper on: drag to pick a color"
        : this.cropMode
          ? "Drag a box around your pet or character"
          : "Tap to copy a color · Scroll or pinch to zoom";
      this.elCanvasFooterInfo.textContent = `${active.width}×${active.height}px · ${zoomHint}`;
      this.syncCanvasOverlay();
    } else {
      this.inspector.clearImage();
      this.inspector.setRoi(null);
      this.elDropzone.classList.remove("hidden");
      this.elDropzoneTitle.textContent = isCompare ? "Load your Oekaki drawing" : "Pick a character or pet ref";
      this.elDropzoneDesc.textContent = isCompare
        ? "Drop, paste, or open a screenshot of your Oekaki drawing to spot off-color spots or missed swatches."
        : "Drop, paste, or open any character ref or pet to grab its exact colors and gradients for Oekaki.";
      this.elLoadDemoBtn.textContent = isCompare ? "Try Sample Drawing" : "Try Sample Character";
      this.elLoadAcoBtn.classList.toggle("hidden", isCompare);
      this.elCanvasTitle.textContent = isCompare ? "Your Oekaki Drawing" : "Character / Pet Ref";
      this.elCanvasFooterInfo.textContent = "Drop, paste, or open a character ref or pet picture";
    }
  }

  private syncCanvasOverlay(): void {
    const showingRef = this.mode === "extract" || (this.mode === "compare" && this.peekRefInCompare);
    this.elClearHighlightBtn.classList.toggle("hidden", !showingRef || this.lockedHighlightOwner === null);

    if (this.mode === "compare" && !this.peekRefInCompare) {
      if (this.comparison && this.wipImage && this.showHeatmap) {
        this.inspector.showDriftHeatmap(
          this.comparison.driftMap,
          this.wipImage.analysisWidth,
          this.wipImage.analysisHeight,
          this.compareTolerance,
        );
      } else {
        this.inspector.clearOverlay();
      }
      return;
    }

    if (this.extraction && this.refImage && this.lockedHighlightOwner !== null) {
      this.inspector.highlightOwner(
        this.extraction.pixelOwner,
        this.refImage.analysisWidth,
        this.refImage.analysisHeight,
        this.refImage.analysisRgba,
        this.lockedHighlightOwner,
      );
    } else {
      this.inspector.clearOverlay();
    }
  }

  private syncHighlightClasses(): void {
    this.elSwatchGrid.querySelectorAll<HTMLElement>("[data-owner-idx]").forEach((el) => {
      const owner = Number(el.dataset.ownerIdx);
      el.classList.toggle("highlighted", this.lockedHighlightOwner !== null && owner === this.lockedHighlightOwner);
    });
    this.elGradientList.querySelectorAll<HTMLElement>("[data-owner-idx]").forEach((el) => {
      const owner = Number(el.dataset.ownerIdx);
      el.classList.toggle("highlighted", this.lockedHighlightOwner !== null && owner === this.lockedHighlightOwner);
    });
  }

  private handlePixelHover(sample: SampledPixel | null): void {
    if (!sample) {
      this.elLiveSample.innerHTML = "";
      return;
    }
    this.elLiveSample.innerHTML = `<span class="sample-dot" style="background:${sample.hex}"></span>${sample.hex} (${sample.x}, ${sample.y})`;
  }

  private handlePixelPick(sample: SampledPixel): void {
    if (sample.alpha < 16) return;
    if (this.mode === "compare" && !this.peekRefInCompare) {
      const match = findClosestReferenceColor(sample.rgb, this.swatches, this.gradients);
      if (!match) return;
      const copied = this.formatHexForCopy(match.hex);
      const kindTag = match.source === "gradient" ? " gradient" : "";
      const closeness =
        match.deltaE <= 0.02 ? "exact match" : match.deltaE <= 0.055 ? "close shade" : "different shade";
      void this.copyText(
        copied,
        `Drawing ${sample.hex} → Copied closest${kindTag} ref color ${copied} (${closeness})`,
      );
      return;
    }

    // In extract mode (or peeking reference): copy hex, and if eyedropper is active also pin as custom swatch
    const copied = this.formatHexForCopy(sample.hex);
    if (this.loupeMode && (this.mode === "extract" || this.peekRefInCompare)) {
      this.addCustomSwatch(sample.rgb);
      void this.copyText(copied, `Pinned & copied ${copied}`);
    } else {
      void this.copyText(copied, `Copied ${copied}`);
    }
  }

  private addCustomSwatch(rgb: RGB): void {
    const hex = rgbToHex(rgb);
    const exists = this.swatches.find((s) => s.hex === hex);
    if (exists) {
      exists.included = true;
      this.onPaletteMutated();
      this.showToast(`${hex} is already in palette`);
      return;
    }
    this.swatches.unshift({
      id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      rgb,
      hex,
      lab: rgbToOklab(rgb.r, rgb.g, rgb.b),
      pixelCount: 0,
      coverage: 0,
      role: "custom",
      included: true,
    });
    this.onPaletteMutated();
  }

  /**
   * Collect ordered RGB list to write into ChickenPaint .aco:
   * included flat swatches first, then included gradient stops/ramps (deduplicating exact hexes).
   */
  private getExportColors(): RGB[] {
    const out: RGB[] = [];
    const seen = new Set<string>();

    const pushUnique = (rgb: RGB) => {
      const hex = rgbToHex(rgb);
      if (seen.has(hex)) return;
      seen.add(hex);
      out.push(rgb);
    };

    for (const sw of this.swatches) {
      if (sw.included) pushUnique(sw.rgb);
    }
    for (const gr of this.gradients) {
      if (!gr.included) continue;
      for (const rgb of sampleGradientSwatches(gr)) {
        pushUnique(rgb);
      }
    }
    return out;
  }

  private downloadAco(): void {
    const colors = this.getExportColors();
    if (colors.length === 0) {
      this.showToast("Include at least one swatch or gradient first");
      return;
    }
    const bytes = writeAcoV1(colors);
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const slug = (this.refImage?.name ?? "palette").replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 40);
    a.href = url;
    a.download = `piyosuke-${slug}.aco`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    this.showToast(`Saved ${colors.length} Oekaki swatches (.aco)`);
  }

  private copyHexExport(): void {
    const colors = this.getExportColors();
    if (colors.length === 0) return;
    void this.copyText(formatHexList(colors, this.copyWithHash), `Copied ${colors.length} hex codes`);
  }

  private copyBbcodeExport(): void {
    const flat = this.swatches
      .filter((s) => s.included)
      .map((s) => ({ rgb: s.rgb, label: s.label || (s.role === "lineart" ? "lineart" : undefined) }));
    const grads = this.gradients
      .filter((g) => g.included)
      .map((g) => ({ stops: g.stops.map((s) => s.rgb), label: g.label }));
    if (flat.length === 0 && grads.length === 0) return;
    void this.copyText(formatChickenSmoothieBBCode(flat, grads), "Copied Chicken Smoothie Forum BBCode");
  }

  private async copyText(text: string, message: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.showToast(message);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      this.showToast(message);
    }
  }

  private showToast(message: string, undoAction?: { label: string; onUndo: () => void }): void {
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    if (this.toastClearTimer !== null) {
      window.clearTimeout(this.toastClearTimer);
      this.toastClearTimer = null;
    }

    this.elToast.innerHTML = "";
    const span = document.createElement("span");
    span.textContent = message;
    this.elToast.appendChild(span);

    if (undoAction) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "toast-undo";
      btn.textContent = undoAction.label;
      btn.addEventListener("click", () => {
        undoAction.onUndo();
        this.elToast.classList.remove("visible");
        this.elToast.innerHTML = "";
      });
      this.elToast.appendChild(btn);
    }

    this.elToast.classList.add("visible");
    this.toastTimer = window.setTimeout(
      () => {
        this.elToast.classList.remove("visible");
        this.toastClearTimer = window.setTimeout(() => {
          if (!this.elToast.classList.contains("visible")) {
            this.elToast.innerHTML = "";
          }
        }, 220);
      },
      undoAction ? 5000 : 2400,
    );
  }

  private renderAll(): void {
    this.renderLibraryBadge();
    this.renderExportBar();
    this.renderPaletteLists();
    this.renderComparePanel();
    this.renderLibraryView();
    this.renderCompanionView();
  }

  private renderLibraryBadge(): void {
    this.elLibraryBadge.textContent = String(this.library.length);
  }

  private renderExportBar(): void {
    const colors = this.getExportColors();
    const exportCount = colors.length;
    this.elExportAcoBtn.disabled = exportCount === 0;
    this.elExportAcoBtn.textContent =
      exportCount > 0 ? `Save for Oekaki (${exportCount})` : "Save for Oekaki (.aco)";
    this.elSaveCharBtn.disabled = exportCount === 0;
    this.elCopyHexBtn.disabled = exportCount === 0;
    this.elCopyBbBtn.disabled = exportCount === 0;
    this.elExportCardBtn.disabled = exportCount === 0;

    const activeSaved = this.activeCharacterId
      ? this.library.find((c) => c.id === this.activeCharacterId) ?? null
      : null;
    this.elSaveCharBtn.textContent = activeSaved ? "Update" : "Save";
    if (activeSaved) {
      this.elActiveCharPill.classList.remove("hidden");
      this.elActiveCharPill.innerHTML = "";
      const txt = document.createElement("span");
      txt.textContent = `Saved: ${activeSaved.name}${activeSaved.tags.length ? ` · ${activeSaved.tags.join(", ")}` : ""}`;
      const compBtn = document.createElement("button");
      compBtn.type = "button";
      compBtn.className = "btn btn-xs";
      compBtn.textContent = "Color Bar";
      compBtn.addEventListener("click", () => this.setMode("companion"));
      this.elActiveCharPill.append(txt, compBtn);
    } else {
      this.elActiveCharPill.classList.add("hidden");
    }

    // Preview exact ordered swatch grid written into ChickenPaint .aco
    this.elAcoPreviewStrip.innerHTML = "";
    if (exportCount === 0) {
      this.elAcoPreviewStrip.classList.add("hidden");
    } else {
      this.elAcoPreviewStrip.classList.remove("hidden");
      for (const rgb of colors) {
        const dot = document.createElement("span");
        dot.className = "aco-preview-dot";
        const hex = rgbToHex(rgb);
        dot.style.background = hex;
        dot.title = hex;
        this.elAcoPreviewStrip.appendChild(dot);
      }
    }
  }

  private renderPaletteLists(): void {
    this.elSwatchCount.textContent = String(this.swatches.length);
    this.elGradientCount.textContent = String(this.gradients.length);

    // Subtle ref-sheet palette-box nudge when many colors are extracted from an uncropped ref
    const showCropNudge =
      this.refImage !== null &&
      this.refRoiDisplay === null &&
      !this.cropNudgeDismissed &&
      this.swatches.length >= 10;
    this.elCropNudgeBar.classList.toggle("hidden", !showCropNudge);

    // Flat swatches
    this.elSwatchGrid.innerHTML = "";
    if (this.swatches.length === 0) {
      const p = document.createElement("p");
      p.className = "empty-note";
      p.style.gridColumn = "1 / -1";
      p.textContent = "Open a pet or character ref (or click Try Sample Pet) to pull its colors.";
      this.elSwatchGrid.appendChild(p);
    } else {
      this.swatches.forEach((sw, idx) => {
        const ownerIdx = this.extraction ? this.extraction.swatches.findIndex((s) => s.id === sw.id) : -1;
        const card = document.createElement("div");
        card.className = "swatch-card";
        if (ownerIdx !== -1) card.dataset.ownerIdx = String(ownerIdx);
        if (!sw.included) card.classList.add("excluded");
        if (ownerIdx !== -1 && this.lockedHighlightOwner === ownerIdx) card.classList.add("highlighted");

        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "swatch-chip";
        chip.style.backgroundColor = sw.hex;
        chip.style.color = contrastInk(sw.rgb);
        chip.title = `Tap to copy ${this.formatHexForCopy(sw.hex)} and highlight region`;

        const hexSpan = document.createElement("span");
        hexSpan.textContent = sw.hex;
        const pctSpan = document.createElement("span");
        pctSpan.style.fontSize = "11px";
        pctSpan.style.opacity = "0.82";
        pctSpan.textContent = sw.coverage > 0 ? `${(sw.coverage * 100).toFixed(1)}%` : "custom";
        chip.append(hexSpan, pctSpan);

        chip.addEventListener("click", () => {
          const copied = this.formatHexForCopy(sw.hex);
          void this.copyText(copied, `Copied ${copied}`);
          if (ownerIdx !== -1 && this.mode === "extract") {
            this.lockedHighlightOwner = this.lockedHighlightOwner === ownerIdx ? null : ownerIdx;
            this.syncCanvasOverlay();
            this.syncHighlightClasses();
          }
        });

        if (ownerIdx !== -1) {
          card.addEventListener("mouseenter", () => {
            if (this.mode === "extract" && this.extraction && this.refImage && this.lockedHighlightOwner === null) {
              this.inspector.highlightOwner(
                this.extraction.pixelOwner,
                this.refImage.analysisWidth,
                this.refImage.analysisHeight,
                this.refImage.analysisRgba,
                ownerIdx,
              );
            }
          });
          card.addEventListener("mouseleave", () => {
            if (this.mode === "extract" && this.lockedHighlightOwner === null) {
              this.inspector.clearOverlay();
            }
          });
        }

        const meta = document.createElement("div");
        meta.className = "swatch-meta";

        const role = document.createElement("span");
        role.className = `role-pill role-${sw.role}`;
        role.textContent = sw.role;

        const acts = document.createElement("div");
        acts.className = "swatch-actions";

        const restoreSwatchBtnFocus = (swatchId: string, action: string): void => {
          const target = this.elSwatchGrid.querySelector<HTMLButtonElement>(
            `button[data-swatch-id="${CSS.escape(swatchId)}"][data-swatch-action="${action}"]`,
          );
          if (target && !target.disabled) target.focus();
        };

        const toggleBtn = document.createElement("button");
        toggleBtn.type = "button";
        toggleBtn.className = "mini-btn";
        toggleBtn.dataset.swatchId = sw.id;
        toggleBtn.dataset.swatchAction = "toggle";
        toggleBtn.title = sw.included ? "Exclude from .aco & Compare" : "Include in .aco & Compare";
        toggleBtn.setAttribute("aria-label", toggleBtn.title);
        toggleBtn.textContent = sw.included ? "✓" : "○";
        toggleBtn.addEventListener("click", () => {
          sw.included = !sw.included;
          this.onPaletteMutated();
          restoreSwatchBtnFocus(sw.id, "toggle");
        });

        const upBtn = document.createElement("button");
        upBtn.type = "button";
        upBtn.className = "mini-btn";
        upBtn.dataset.swatchId = sw.id;
        upBtn.dataset.swatchAction = "up";
        upBtn.title = "Move earlier";
        upBtn.setAttribute("aria-label", "Move earlier");
        upBtn.textContent = "↑";
        upBtn.disabled = idx === 0;
        upBtn.addEventListener("click", () => {
          if (idx === 0) return;
          const tmp = this.swatches[idx - 1]!;
          this.swatches[idx - 1] = sw;
          this.swatches[idx] = tmp;
          this.renderExportBar();
          this.renderPaletteLists();
          restoreSwatchBtnFocus(sw.id, "up");
        });

        const downBtn = document.createElement("button");
        downBtn.type = "button";
        downBtn.className = "mini-btn";
        downBtn.dataset.swatchId = sw.id;
        downBtn.dataset.swatchAction = "down";
        downBtn.title = "Move later";
        downBtn.setAttribute("aria-label", "Move later");
        downBtn.textContent = "↓";
        downBtn.disabled = idx === this.swatches.length - 1;
        downBtn.addEventListener("click", () => {
          if (idx >= this.swatches.length - 1) return;
          const tmp = this.swatches[idx + 1]!;
          this.swatches[idx + 1] = sw;
          this.swatches[idx] = tmp;
          this.renderExportBar();
          this.renderPaletteLists();
          restoreSwatchBtnFocus(sw.id, "down");
        });

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "mini-btn danger";
        delBtn.title = "Remove swatch";
        delBtn.setAttribute("aria-label", `Remove ${sw.hex}`);
        delBtn.textContent = "×";
        delBtn.addEventListener("click", () => {
          this.lastRemovedSwatch = { swatch: sw, index: idx };
          this.swatches.splice(idx, 1);
          if (this.lockedHighlightOwner === ownerIdx) this.lockedHighlightOwner = null;
          this.onPaletteMutated();
          this.showToast(`Removed ${sw.hex}`, {
            label: "Undo",
            onUndo: () => {
              if (!this.lastRemovedSwatch) return;
              const { swatch, index } = this.lastRemovedSwatch;
              this.lastRemovedSwatch = null;
              this.swatches.splice(Math.min(index, this.swatches.length), 0, swatch);
              this.onPaletteMutated();
            },
          });
        });

        acts.append(toggleBtn, upBtn, downBtn, delBtn);
        meta.append(role, acts);

        const labelRow = document.createElement("div");
        labelRow.className = "swatch-label-row";
        const labelInput = document.createElement("input");
        labelInput.type = "text";
        labelInput.className = "swatch-label-input";
        labelInput.placeholder = "Label (e.g. Base fur)";
        labelInput.maxLength = 28;
        labelInput.value = sw.label ?? "";
        labelInput.setAttribute("aria-label", `Label for ${sw.hex}`);
        labelInput.addEventListener("input", () => {
          const val = labelInput.value.trim();
          sw.label = val || undefined;
        });
        labelRow.appendChild(labelInput);

        card.append(chip, meta, labelRow);
        this.elSwatchGrid.appendChild(card);
      });
    }

    // Detected gradients (hide panel entirely when empty to keep rail calm)
    this.elPanelGradients.classList.toggle("hidden", this.gradients.length === 0);
    this.elGradientList.innerHTML = "";
    if (this.gradients.length > 0) {
      this.gradients.forEach((gr, gi) => {
        const ownerIdx = GRADIENT_OWNER_OFFSET + gi;
        const card = document.createElement("div");
        card.className = "gradient-card";
        card.dataset.ownerIdx = String(ownerIdx);
        if (!gr.included) card.classList.add("excluded");
        if (this.lockedHighlightOwner === ownerIdx) card.classList.add("highlighted");

        const cssStops = gr.stops.map((s) => `${s.hex} ${Math.round(s.t * 100)}%`).join(", ");
        const bar = document.createElement("button");
        bar.type = "button";
        bar.className = "gradient-bar-btn";
        bar.style.background = `linear-gradient(90deg, ${cssStops})`;
        bar.title = "Tap to highlight this gradient region on the artwork";
        bar.addEventListener("click", () => {
          if (this.mode !== "extract") return;
          this.lockedHighlightOwner = this.lockedHighlightOwner === ownerIdx ? null : ownerIdx;
          this.syncCanvasOverlay();
          this.syncHighlightClasses();
        });

        card.addEventListener("mouseenter", () => {
          if (this.mode === "extract" && this.extraction && this.refImage && this.lockedHighlightOwner === null) {
            this.inspector.highlightOwner(
              this.extraction.pixelOwner,
              this.refImage.analysisWidth,
              this.refImage.analysisHeight,
              this.refImage.analysisRgba,
              ownerIdx,
            );
          }
        });
        card.addEventListener("mouseleave", () => {
          if (this.mode === "extract" && this.lockedHighlightOwner === null) {
            this.inspector.clearOverlay();
          }
        });

        const stopsRow = document.createElement("div");
        stopsRow.className = "gradient-stops-row";
        gr.stops.forEach((st, si) => {
          if (si > 0) {
            const arr = document.createElement("span");
            arr.className = "stop-arrow";
            arr.textContent = "→";
            stopsRow.appendChild(arr);
          }
          const pill = document.createElement("button");
          pill.type = "button";
          pill.className = "stop-pill";
          pill.title = `Copy stop ${this.formatHexForCopy(st.hex)}`;
          pill.innerHTML = `<span class="sample-dot" style="background:${st.hex}"></span>${st.hex}`;
          pill.addEventListener("click", () => {
            const copied = this.formatHexForCopy(st.hex);
            void this.copyText(copied, `Copied gradient stop ${copied}`);
          });
          stopsRow.appendChild(pill);
        });

        const ctrl = document.createElement("div");
        ctrl.className = "gradient-controls";

        const info = document.createElement("span");
        info.textContent =
          gr.kind === "radial"
            ? `Radial · ${Math.max(1, Math.round(gr.coverage * 100))}%`
            : `Linear · ${Math.max(1, Math.round(gr.coverage * 100))}%`;

        const stepPills = document.createElement("div");
        stepPills.className = "step-pills";
        const stepOptions: Array<{ label: string; value: number }> = [
          { label: "Key", value: 0 },
          { label: "3", value: 3 },
          { label: "5", value: 5 },
          { label: "7", value: 7 },
        ];
        for (const opt of stepOptions) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "step-pill" + (gr.rampSteps === opt.value ? " active" : "");
          b.textContent = opt.label;
          b.title = opt.value === 0 ? "Save only the main gradient colors" : `Save ${opt.value} smooth blend steps for Oekaki`;
          b.addEventListener("click", () => {
            gr.rampSteps = opt.value;
            this.renderExportBar();
            this.renderPaletteLists();
          });
          stepPills.appendChild(b);
        }

        const right = document.createElement("div");
        right.className = "toolbar-row";

        const preview = document.createElement("div");
        preview.className = "ramp-preview";
        for (const rgb of sampleGradientSwatches(gr)) {
          const hex = rgbToHex(rgb);
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "ramp-chip";
          chip.style.background = hex;
          chip.title = `Copy ramp swatch ${this.formatHexForCopy(hex)}`;
          chip.addEventListener("click", () => {
            const copied = this.formatHexForCopy(hex);
            void this.copyText(copied, `Copied ramp swatch ${copied}`);
          });
          preview.appendChild(chip);
        }

        const incBtn = document.createElement("button");
        incBtn.type = "button";
        incBtn.className = "btn btn-xs" + (gr.included ? " btn-active" : "");
        incBtn.textContent = gr.included ? "Included" : "Skipped";
        incBtn.addEventListener("click", () => {
          gr.included = !gr.included;
          this.onPaletteMutated();
        });

        right.append(preview, incBtn);
        ctrl.append(info, stepPills, right);
        card.append(bar, stopsRow, ctrl);
        this.elGradientList.appendChild(card);
      });
    }
  }

  private renderComparePanel(): void {
    this.elCompareBody.innerHTML = "";

    // Quick saved-character picker so collectors can audit a WIP against any saved OC in 1 tap
    if (this.library.length > 0) {
      const pickerBar = document.createElement("div");
      pickerBar.className = "compare-char-bar";
      const lbl = document.createElement("span");
      lbl.textContent = "Reference:";
      const sel = document.createElement("select");
      sel.id = "compare-char-select";
      sel.className = "companion-select";
      sel.setAttribute("aria-label", "Choose saved character reference for comparison");

      const wsOpt = document.createElement("option");
      wsOpt.value = "__workspace__";
      wsOpt.textContent = this.activeCharacterId
        ? "Current palette"
        : this.refImage
          ? `Open Ref (${this.refImage.name})`
          : "Pick a saved pet…";
      sel.appendChild(wsOpt);

      for (const c of this.library) {
        const opt = document.createElement("option");
        opt.value = c.id;
        opt.textContent = `${c.name} (${collectCharacterAcoColors(c).length} colors)`;
        if (c.id === this.activeCharacterId) opt.selected = true;
        sel.appendChild(opt);
      }

      sel.addEventListener("change", () => {
        if (sel.value === "__workspace__") return;
        const chosen = this.library.find((c) => c.id === sel.value);
        if (chosen) void this.loadSavedCharacter(chosen, "compare");
      });

      pickerBar.append(lbl, sel);
      this.elCompareBody.appendChild(pickerBar);
    }

    if (!this.hasActivePalette()) {
      const p = document.createElement("p");
      p.className = "empty-note";
      p.textContent =
        "Open a pet ref in Palette, import an .aco file, or pick one of your saved pets or characters above to check your drawing.";
      this.elCompareBody.appendChild(p);
      return;
    }

    const actions = document.createElement("div");
    actions.className = "controls-strip";

    const leftBtns = document.createElement("div");
    leftBtns.className = "toolbar-row";

    const loadWipBtn = document.createElement("button");
    loadWipBtn.type = "button";
    loadWipBtn.className = "btn btn-primary btn-xs";
    loadWipBtn.textContent = this.wipImage ? "Open Another Drawing…" : "Open Drawing Screenshot…";
    loadWipBtn.addEventListener("click", () => this.elWipFileInput.click());

    const demoWipBtn = document.createElement("button");
    demoWipBtn.type = "button";
    demoWipBtn.className = "btn btn-xs";
    demoWipBtn.textContent = "Try Sample Drawing";
    demoWipBtn.addEventListener("click", () => this.loadDemo(true));

    leftBtns.append(loadWipBtn, demoWipBtn);

    if (this.wipRoiDisplay) {
      const clearCropBtn = document.createElement("button");
      clearCropBtn.type = "button";
      clearCropBtn.className = "btn btn-soft btn-xs";
      clearCropBtn.textContent = "Clear Crop";
      clearCropBtn.addEventListener("click", () => {
        this.wipRoiDisplay = null;
        this.inspector.setRoi(null);
        this.runComparison();
        this.syncCanvasOverlay();
        this.renderComparePanel();
      });
      leftBtns.appendChild(clearCropBtn);
    }

    const bgToggle = document.createElement("label");
    bgToggle.className = "slider-group";
    bgToggle.style.cursor = "pointer";
    const bgChk = document.createElement("input");
    bgChk.type = "checkbox";
    bgChk.checked = this.ignoreCanvasBg;
    bgChk.addEventListener("change", () => {
      this.ignoreCanvasBg = bgChk.checked;
      this.runComparison();
      this.syncCanvasOverlay();
      this.renderComparePanel();
    });
    const bgSpan = document.createElement("span");
    bgSpan.textContent = "Ignore background";
    bgToggle.title = "Ignore white or neutral canvas background around your drawing";
    bgToggle.append(bgChk, bgSpan);

    actions.append(leftBtns, bgToggle);
    this.elCompareBody.appendChild(actions);

    if (!this.comparison || !this.wipImage) {
      const p = document.createElement("p");
      p.className = "empty-note";
      p.textContent =
        "Drop, paste, or open a screenshot of your Oekaki drawing to spot off-color spots or missed colors.";
      this.elCompareBody.appendChild(p);
      return;
    }

    const cmp = this.comparison;
    const matchPct = Math.round(cmp.matchRate * 100);
    const activeSwatches = this.swatches.filter((s) => s.included);
    const usedCount = activeSwatches.filter((s) => cmp.usedSwatchIds.has(s.id)).length;

    const stats = document.createElement("div");
    stats.className = "compare-summary";
    const matchCls = matchPct >= 92 ? "good" : matchPct >= 75 ? "warn" : "bad";
    stats.innerHTML = `
      <div class="stat-box"><div class="stat-val ${matchCls}">${matchPct}%</div><div class="stat-lbl">Matching</div></div>
      <div class="stat-box"><div class="stat-val">${usedCount}/${activeSwatches.length}</div><div class="stat-lbl">Colors Used</div></div>
      <div class="stat-box"><div class="stat-val ${cmp.driftedColors.length > 0 ? "warn" : "good"}">${cmp.driftedColors.length}</div><div class="stat-lbl">Off-Color</div></div>
    `;
    this.elCompareBody.appendChild(stats);

    // Reference swatch coverage checklist (tapping copies hex AND locates on reference when available)
    const covTitle = document.createElement("div");
    covTitle.className = "panel-header";
    covTitle.innerHTML = `<span class="panel-title">Ref Color Checklist</span>${
      this.refImage ? `<span style="font-size:11px;color:var(--muted)">Tap to copy &amp; see on ref</span>` : ""
    }`;
    this.elCompareBody.appendChild(covTitle);

    const covWrap = document.createElement("div");
    covWrap.className = "coverage-chips";
    covWrap.style.paddingTop = "10px";
    for (const sw of activeSwatches) {
      const used = cmp.usedSwatchIds.has(sw.id);
      const ownerIdx = this.extraction ? this.extraction.swatches.findIndex((s) => s.id === sw.id) : -1;
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "cov-chip" + (used ? "" : " missing");
      chip.title = used
        ? `${sw.hex} found in your drawing — tap to copy${ownerIdx !== -1 ? " & locate on reference" : ""}`
        : `${sw.hex} not yet used — tap to copy${ownerIdx !== -1 ? " & locate on reference" : ""}`;
      const labelSuffix = sw.label ? ` ${sw.label}` : "";
      const dot = document.createElement("span");
      dot.className = "sample-dot";
      dot.style.background = sw.hex;
      chip.append(dot, document.createTextNode(`${used ? "✓" : "○"} ${sw.hex}${labelSuffix}`));

      chip.addEventListener("click", () => {
        const copied = this.formatHexForCopy(sw.hex);
        void this.copyText(copied, `Copied ${copied}`);
        if (this.refImage && ownerIdx !== -1) {
          this.peekRefInCompare = true;
          this.peekRefLabel = `Locating ${sw.hex}${labelSuffix} on Reference`;
          this.lockedHighlightOwner = ownerIdx;
          this.syncCanvasImage();
        }
      });
      covWrap.appendChild(chip);
    }
    this.elCompareBody.appendChild(covWrap);

    // Off-palette drifted colors
    const driftTitle = document.createElement("div");
    driftTitle.className = "panel-header";
    driftTitle.innerHTML = `<span class="panel-title">Colors Looking Slightly Off</span>`;
    this.elCompareBody.appendChild(driftTitle);

    const driftList = document.createElement("div");
    driftList.className = "drift-list";
    driftList.style.paddingTop = "10px";

    if (cmp.driftedColors.length === 0) {
      const ok = document.createElement("p");
      ok.className = "empty-note";
      ok.textContent = "Spot on! Every colored area matches your ref palette.";
      driftList.appendChild(ok);
    } else {
      for (const d of cmp.driftedColors) {
        const row = document.createElement("div");
        row.className = "drift-row";

        const pair = document.createElement("div");
        pair.className = "drift-pair";
        pair.innerHTML = `
          <span class="drift-chip" style="background:${d.foundHex}" title="In your drawing"></span>
          <span>${d.foundHex}</span>
          <span class="stop-arrow">→</span>
          <span class="drift-chip" style="background:${d.closestRefHex}" title="Exact ref color"></span>
          <span>${d.closestRefHex}</span>
        `;

        const copiedRef = this.formatHexForCopy(d.closestRefHex);
        const fixBtn = document.createElement("button");
        fixBtn.type = "button";
        fixBtn.className = "btn btn-soft btn-xs";
        fixBtn.textContent = `Copy ${copiedRef}`;
        fixBtn.title = `${(d.coverage * 100).toFixed(1)}% of your drawing`;
        fixBtn.addEventListener("click", () =>
          void this.copyText(copiedRef, `Copied exact ref color ${copiedRef}`),
        );

        row.append(pair, fixBtn);
        driftList.appendChild(row);
      }
    }
    this.elCompareBody.appendChild(driftList);
  }

  private createThumbnailDataUrl(rgba: Uint8ClampedArray, width: number, height: number): string {
    const srcCanvas = document.createElement("canvas");
    srcCanvas.width = width;
    srcCanvas.height = height;
    const srcCtx = srcCanvas.getContext("2d", { colorSpace: "srgb" })!;
    const imgData = new ImageData(new Uint8ClampedArray(rgba), width, height);
    srcCtx.putImageData(imgData, 0, 0);

    const maxDim = 180;
    const scale = Math.min(1, maxDim / Math.max(width, height));
    const tw = Math.max(1, Math.round(width * scale));
    const th = Math.max(1, Math.round(height * scale));
    const dst = document.createElement("canvas");
    dst.width = tw;
    dst.height = th;
    const dctx = dst.getContext("2d", { colorSpace: "srgb" })!;
    dctx.drawImage(srcCanvas, 0, 0, tw, th);

    const webp = dst.toDataURL("image/webp", 0.85);
    return webp.startsWith("data:image/webp") ? webp : dst.toDataURL("image/png");
  }

  private rgbaToPngBlob(rgba: Uint8ClampedArray, width: number, height: number): Promise<Blob | null> {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { colorSpace: "srgb" })!;
    ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
    return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), "image/png"));
  }

  private toggleSaveCharacterPanel(): void {
    const opening = this.elSaveCharPanel.classList.contains("hidden");
    this.elSaveCharPanel.classList.toggle("hidden", !opening);
    if (!opening) return;

    const existing = this.activeCharacterId
      ? this.library.find((c) => c.id === this.activeCharacterId) ?? null
      : null;
    this.elCharNameInput.value = existing?.name ?? this.refImage?.name ?? "My Character";
    this.elCharTagsInput.value = existing ? existing.tags.join(", ") : "";
    this.elCharNotesInput.value = existing?.notes ?? "";
    this.elSaveCharCopyBtn.classList.toggle("hidden", !existing);
    this.elCharNameInput.focus();
    this.elCharNameInput.select();
  }

  private async saveCurrentCharacter(asNew: boolean): Promise<void> {
    const name = this.elCharNameInput.value.trim();
    if (!name) {
      this.showToast("Enter a character name first");
      return;
    }

    const existing =
      !asNew && this.activeCharacterId
        ? this.library.find((c) => c.id === this.activeCharacterId) ?? null
        : null;
    const now = Date.now();
    const id = existing
      ? existing.id
      : `char-${now}-${Math.random().toString(36).slice(2, 7)}`;

    let thumbnailDataUrl = existing?.thumbnailDataUrl;
    let refBlob: Blob | null = null;
    if (this.refImage) {
      thumbnailDataUrl = this.createThumbnailDataUrl(
        this.refImage.analysisRgba,
        this.refImage.analysisWidth,
        this.refImage.analysisHeight,
      );
      refBlob = await this.rgbaToPngBlob(this.refImage.rgba, this.refImage.width, this.refImage.height);
    }

    const saved: SavedCharacter = {
      id,
      name,
      tags: normalizeTags(this.elCharTagsInput.value),
      notes: this.elCharNotesInput.value.trim(),
      sourceUrl: this.activeSourceUrl ?? existing?.sourceUrl,
      thumbnailDataUrl,
      swatches: structuredClone(this.swatches),
      gradients: structuredClone(this.gradients),
      mergeTolerance: this.mergeTolerance,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    delete this.deletedIds[saved.id];
    this.persistDeletedIds();
    await this.libraryDb.saveCharacter(saved, refBlob);
    this.activeCharacterId = saved.id;
    this.library = await this.libraryDb.listCharacters();
    this.elSaveCharPanel.classList.add("hidden");
    this.markLibraryChanged();
    this.renderAll();
    this.showToast(existing ? `Updated “${saved.name}” in My Pets` : `Saved “${saved.name}” to My Pets`);
  }

  private async loadSavedCharacter(char: SavedCharacter, nextMode: AppMode): Promise<void> {
    this.activeCharacterId = char.id;
    this.activeSourceUrl = char.sourceUrl;
    this.mergeTolerance = char.mergeTolerance;
    this.elTolSlider.value = String(Math.round(char.mergeTolerance * 1000));
    this.elTolLabel.textContent = this.formatMergeToleranceLabel(char.mergeTolerance);
    this.swatches = structuredClone(char.swatches);
    this.gradients = structuredClone(char.gradients);
    this.extraction = null;
    this.refImage = null;
    this.refRoiDisplay = null;
    this.lockedHighlightOwner = null;

    if (this.wipImage) this.runComparison();
    this.setMode(nextMode);
    this.showToast(`Loaded “${char.name}”`);

    const loadId = char.id;
    let storedBlob = await this.libraryDb.getRefImageBlob(char.id);
    if (!storedBlob && char.sourceUrl && this.relayUrl && this.activeCharacterId === loadId) {
      const parsedSource = parseImageInputUrl(char.sourceUrl);
      if (parsedSource?.isCsHost) {
        const fetched = await this.fetchCsPetBlob(parsedSource.url, null);
        if (fetched && this.activeCharacterId === loadId) {
          storedBlob = fetched;
          void this.libraryDb.saveRefImageBlob(char.id, fetched);
        }
      }
    }
    if (storedBlob && this.activeCharacterId === loadId) {
      try {
        const bitmap = await createImageBitmap(storedBlob);
        const fullW = Math.max(1, bitmap.width);
        const fullH = Math.max(1, bitmap.height);
        const fullCanvas = document.createElement("canvas");
        fullCanvas.width = fullW;
        fullCanvas.height = fullH;
        const fullCtx = fullCanvas.getContext("2d", { colorSpace: "srgb" })!;
        fullCtx.drawImage(bitmap, 0, 0, fullW, fullH);
        const fullRgba = fullCtx.getImageData(0, 0, fullW, fullH).data;

        let analysisWidth = fullW;
        let analysisHeight = fullH;
        let analysisRgba = fullRgba;
        const scale = Math.min(1, MAX_ANALYSIS_DIM / Math.max(fullW, fullH));
        if (scale < 1) {
          analysisWidth = Math.max(1, Math.round(fullW * scale));
          analysisHeight = Math.max(1, Math.round(fullH * scale));
          const subCanvas = document.createElement("canvas");
          subCanvas.width = analysisWidth;
          subCanvas.height = analysisHeight;
          const subCtx = subCanvas.getContext("2d", { colorSpace: "srgb" })!;
          subCtx.imageSmoothingEnabled = false;
          subCtx.drawImage(bitmap, 0, 0, analysisWidth, analysisHeight);
          analysisRgba = subCtx.getImageData(0, 0, analysisWidth, analysisHeight).data;
        }
        bitmap.close();
        if (this.activeCharacterId !== loadId) return;
        this.refImage = {
          name: char.name,
          width: fullW,
          height: fullH,
          rgba: fullRgba,
          analysisWidth,
          analysisHeight,
          analysisRgba,
        };
        // Rebuild pixelOwner for interactive highlight masks without overwriting saved curated swatches/gradients
        this.extraction = extractPaletteAndGradients(analysisRgba, analysisWidth, analysisHeight, {
          mergeTolerance: this.mergeTolerance,
        });
        if (this.mode === "extract" || this.mode === "compare") {
          this.syncCanvasImage();
        }
        if (this.mode === "companion") {
          this.syncCompanionRefView();
        }
        this.renderComparePanel();
      } catch {
        // Keep curated swatches even if image blob decode fails
      }
    }
  }

  private async duplicateSavedCharacter(char: SavedCharacter): Promise<void> {
    const now = Date.now();
    const copy: SavedCharacter = {
      ...structuredClone(char),
      id: `char-${now}-${Math.random().toString(36).slice(2, 7)}`,
      name: `${char.name} (Copy)`,
      createdAt: now,
      updatedAt: now,
    };
    const blob = await this.libraryDb.getRefImageBlob(char.id);
    await this.libraryDb.saveCharacter(copy, blob);
    this.library = await this.libraryDb.listCharacters();
    this.markLibraryChanged();
    this.renderAll();
    this.showToast(`Made a copy of “${char.name}”`);
  }

  private async deleteSavedCharacter(char: SavedCharacter): Promise<void> {
    const prevBlob = await this.libraryDb.getRefImageBlob(char.id);
    const snapshot = structuredClone(char);
    await this.libraryDb.deleteCharacter(char.id);
    this.deletedIds[char.id] = Date.now();
    this.persistDeletedIds();
    this.selectedLibraryIds.delete(char.id);
    if (this.activeCharacterId === char.id) this.activeCharacterId = null;
    this.library = await this.libraryDb.listCharacters();
    this.markLibraryChanged();
    this.renderAll();
    this.showToast(`Deleted “${char.name}”`, {
      label: "Undo",
      onUndo: () => {
        void (async () => {
          const restored: SavedCharacter = { ...snapshot, updatedAt: Date.now() };
          delete this.deletedIds[restored.id];
          this.persistDeletedIds();
          await this.libraryDb.saveCharacter(restored, prevBlob);
          this.library = await this.libraryDb.listCharacters();
          this.markLibraryChanged();
          this.renderAll();
          this.showToast(`Restored “${restored.name}”`);
        })();
      },
    });
  }

  private downloadCharacterAco(char: SavedCharacter): void {
    const colors = collectCharacterAcoColors(char);
    if (colors.length === 0) {
      this.showToast(`“${char.name}” has no included swatches`);
      return;
    }
    const bytes = writeAcoV1(colors);
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const slug = char.name.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 40) || "character";
    a.href = url;
    a.download = `piyosuke-${slug}.aco`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    this.showToast(`Downloaded ${colors.length} swatches for “${char.name}”`);
  }

  private downloadLibraryPackAco(): void {
    const selected = this.library.filter((c) => this.selectedLibraryIds.has(c.id));
    if (selected.length === 0) return;
    const pack = buildMultiCharacterAcoPack(selected, false);
    if (pack.colors.length === 0) {
      this.showToast("Selected characters have no included swatches");
      return;
    }
    const bytes = writeAcoV1(pack.colors);
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `piyosuke-pack-${selected.length}chars.aco`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    this.showToast(`Downloaded ${pack.colors.length} swatches (${selected.length} characters)`);
  }

  private copyLibraryPackBbcode(): void {
    const selected = this.library.filter((c) => this.selectedLibraryIds.has(c.id));
    if (selected.length === 0) return;
    const pack = buildMultiCharacterAcoPack(selected, false);
    if (!pack.bbcode) return;
    void this.copyText(pack.bbcode, `Copied CS BBCode for ${selected.length} characters`);
  }

  private async importBatchFiles(files: File[]): Promise<void> {
    let imported = 0;
    let failed = 0;
    for (const file of files) {
      try {
        const cleanName = file.name.replace(/\.[^.]+$/, "") || "Imported";
        const now = Date.now() + imported;
        const id = `char-${now}-${Math.random().toString(36).slice(2, 6)}`;

        if (file.name.toLowerCase().endsWith(".aco")) {
          const colors = readAco(await file.arrayBuffer());
          if (colors.length === 0) {
            failed++;
            continue;
          }
          const swatches: ExtractedSwatch[] = colors.map((rgb, i) => ({
            id: `aco-${i + 1}`,
            rgb,
            hex: rgbToHex(rgb),
            lab: rgbToOklab(rgb.r, rgb.g, rgb.b),
            pixelCount: 0,
            coverage: 0,
            role: "custom",
            included: true,
          }));
          await this.libraryDb.saveCharacter({
            id,
            name: cleanName,
            tags: ["Imported .aco"],
            notes: "",
            swatches,
            gradients: [],
            mergeTolerance: this.mergeTolerance,
            createdAt: now,
            updatedAt: now,
          });
          imported++;
        } else if (file.type.startsWith("image/")) {
          const saved = await this.extractBlobToLibraryCharacter(file, cleanName, undefined);
          if (saved) imported++;
          else failed++;
        }
      } catch {
        failed++;
      }
    }

    this.library = await this.libraryDb.listCharacters();
    if (imported > 0) this.markLibraryChanged();
    this.renderAll();
    this.showToast(
      failed > 0
        ? `Imported ${imported} into My Pets (${failed} skipped)`
        : `Imported ${imported} pets into My Pets`,
    );
  }

  private async extractBlobToLibraryCharacter(
    blob: Blob,
    name: string,
    sourceUrl?: string,
    extra?: { tags?: string[]; notes?: string; artKey?: string },
  ): Promise<SavedCharacter | null> {
    const bitmap = await createImageBitmap(blob);
    const fullW = Math.max(1, bitmap.width);
    const fullH = Math.max(1, bitmap.height);
    const scale = Math.min(1, MAX_ANALYSIS_DIM / Math.max(fullW, fullH));
    const aw = Math.max(1, Math.round(fullW * scale));
    const ah = Math.max(1, Math.round(fullH * scale));
    const canvas = document.createElement("canvas");
    canvas.width = aw;
    canvas.height = ah;
    const ctx = canvas.getContext("2d", { colorSpace: "srgb" })!;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(bitmap, 0, 0, aw, ah);
    bitmap.close();

    const rgba = ctx.getImageData(0, 0, aw, ah).data;
    const res = extractPaletteAndGradients(rgba, aw, ah, { mergeTolerance: this.mergeTolerance });
    const thumb = this.createThumbnailDataUrl(rgba, aw, ah);
    const now = Date.now();
    const tags = extra?.tags
      ? normalizeTags(extra.tags)
      : sourceUrl
        ? ["Chicken Smoothie"]
        : [];
    const char: SavedCharacter = {
      id: `char-${now}-${Math.random().toString(36).slice(2, 7)}`,
      name,
      tags,
      notes: extra?.notes ?? "",
      sourceUrl,
      artKey: extra?.artKey,
      thumbnailDataUrl: thumb,
      swatches: res.swatches,
      gradients: res.gradients,
      mergeTolerance: this.mergeTolerance,
      createdAt: now,
      updatedAt: now,
    };
    await this.libraryDb.saveCharacter(char, blob);
    return char;
  }

  private setCsCollectionStatus(message: string, isError = false): void {
    this.elLibCsStatus.textContent = message;
    this.elLibCsStatus.classList.toggle("error", isError);
  }

  private stageCsCollectionPayload(payload: CsCollectionPayload): void {
    this.csStagedOwner = payload.owner;
    const byGroup = new Map<string, ImportedCsPet[]>();
    for (const pet of payload.pets) {
      const gName = pet.groupName || "Imported CS Pets";
      const list = byGroup.get(gName);
      if (list) list.push(pet);
      else byGroup.set(gName, [pet]);
    }
    this.csStagedGroups = Array.from(byGroup.entries()).map(([name, pets]) => ({ name, pets }));
    this.csSelectedGroupNames.clear();
    for (const g of this.csStagedGroups) {
      if (g.pets.length <= 200) this.csSelectedGroupNames.add(g.name);
    }
    if (this.csSelectedGroupNames.size === 0 && this.csStagedGroups.length > 0) {
      this.csSelectedGroupNames.add(this.csStagedGroups[0]!.name);
    }

    this.renderCsCollectionGroups();
    this.elLibCsGroupsWrap.classList.remove("hidden");

    const uniqueArt = new Set(payload.pets.map((p) => p.artKey || p.id)).size;
    const dupeCount = payload.pets.length - uniqueArt;
    this.setCsCollectionStatus(
      dupeCount > 0
        ? `Ready: ${payload.pets.length} pets scanned (${uniqueArt} unique designs, ${dupeCount} identical art will be skipped). Click Import Selected Pets.`
        : `Ready: ${payload.pets.length} pet${payload.pets.length === 1 ? "" : "s"} scanned. Click Import Selected Pets.`,
    );
  }

  private renderCsCollectionGroups(): void {
    const totalPets = this.csStagedGroups.reduce((acc, g) => acc + g.pets.length, 0);
    const selectedPets = this.csStagedGroups
      .filter((g) => this.csSelectedGroupNames.has(g.name))
      .reduce((acc, g) => acc + g.pets.length, 0);
    const ownerLabel = this.csStagedOwner ? `${this.csStagedOwner}'s Pets` : "Chicken Smoothie Pets";
    this.elLibCsOwnerSummary.textContent = `${ownerLabel} · ${this.csStagedGroups.length} group${this.csStagedGroups.length === 1 ? "" : "s"} (${totalPets.toLocaleString()} pets) · ${selectedPets.toLocaleString()} selected`;

    this.elLibCsGroupsList.replaceChildren();
    for (const group of this.csStagedGroups) {
      const label = document.createElement("label");
      label.className = "collection-group-item";
      label.title = `${group.name} (${group.pets.length.toLocaleString()} pets)`;

      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = this.csSelectedGroupNames.has(group.name);
      cb.disabled = this.csCollectionRunning;
      cb.addEventListener("change", () => {
        if (cb.checked) this.csSelectedGroupNames.add(group.name);
        else this.csSelectedGroupNames.delete(group.name);
        this.updateCsCollectionSelectedSummary();
      });

      const nameSpan = document.createElement("span");
      nameSpan.className = "collection-group-name";
      nameSpan.textContent = group.name;

      const countSpan = document.createElement("span");
      countSpan.className = group.pets.length > 200 ? "collection-group-count large" : "collection-group-count";
      countSpan.textContent = `${group.pets.length.toLocaleString()}`;

      label.append(cb, nameSpan, countSpan);
      this.elLibCsGroupsList.appendChild(label);
    }

    this.elLibCsImportBtn.disabled = this.csCollectionRunning || this.csSelectedGroupNames.size === 0;
  }

  private updateCsCollectionSelectedSummary(): void {
    const totalPets = this.csStagedGroups.reduce((acc, g) => acc + g.pets.length, 0);
    const selectedPets = this.csStagedGroups
      .filter((g) => this.csSelectedGroupNames.has(g.name))
      .reduce((acc, g) => acc + g.pets.length, 0);
    const ownerLabel = this.csStagedOwner ? `${this.csStagedOwner}'s Pets` : "Chicken Smoothie Pets";
    this.elLibCsOwnerSummary.textContent = `${ownerLabel} · ${this.csStagedGroups.length} group${this.csStagedGroups.length === 1 ? "" : "s"} (${totalPets.toLocaleString()} pets) · ${selectedPets.toLocaleString()} selected`;
    this.elLibCsImportBtn.disabled = this.csCollectionRunning || this.csSelectedGroupNames.size === 0;
  }

  private async runCsCollectionImport(): Promise<void> {
    if (this.csCollectionRunning) return;
    if (!this.relayUrl) {
      this.setCsCollectionStatus(
        "The CS link helper is turned off. Re-enable it under Palette → CS Link → Settings → Default.",
        true,
      );
      return;
    }

    const selectedGroups = this.csStagedGroups.filter((g) => this.csSelectedGroupNames.has(g.name));
    if (selectedGroups.length === 0) {
      this.setCsCollectionStatus("Select at least one pet group first.", true);
      return;
    }

    const dedupArt = this.elLibCsDedupChk.checked;
    const skipExisting = this.elLibCsSkipExistingChk.checked;
    const tagWithGroup = this.elLibCsTagGroupChk.checked;
    const maxPetsRaw = Number.parseInt(this.elLibCsMaxPetsInput.value, 10);
    const maxPets = Number.isFinite(maxPetsRaw) ? Math.max(1, Math.min(2000, maxPetsRaw)) : 200;

    // Collect existing CS pet IDs and art keys in Library for incremental sync
    const existingPetIds = new Set<string>();
    const seenArtKeys = new Set<string>();
    for (const c of this.library) {
      if (c.sourceUrl) {
        const idMatch = c.sourceUrl.match(/viewpet\.php\?id=(\d+)/i) ?? c.sourceUrl.match(/\/pet\/(\d+)/i);
        if (idMatch?.[1]) existingPetIds.add(idMatch[1]);
      }
      if (c.artKey) seenArtKeys.add(c.artKey.toUpperCase());
    }

    const totalTargetEstimate = Math.min(
      maxPets,
      selectedGroups.reduce((acc, g) => acc + g.pets.length, 0),
    );

    this.csCollectionRunning = true;
    this.csCollectionAbort = false;
    this.elLibCsImportBtn.disabled = true;
    this.elLibCsStopBtn.disabled = false;
    this.elLibCsStopBtn.classList.remove("hidden");
    this.elLibCsProgressTrack.classList.remove("hidden");
    this.elLibCsProgressFill.style.width = "0%";
    this.renderCsCollectionGroups();

    let imported = 0;
    let skippedExisting = 0;
    let skippedDupes = 0;
    let failed = 0;
    let hitCap = false;

    const updateProgress = (detail: string) => {
      const pct = totalTargetEstimate > 0 ? Math.min(100, Math.round((imported / totalTargetEstimate) * 100)) : 0;
      this.elLibCsProgressFill.style.width = `${pct}%`;
      const parts = [`${imported} imported`];
      if (skippedDupes > 0) parts.push(`${skippedDupes} duplicate art skipped`);
      if (skippedExisting > 0) parts.push(`${skippedExisting} already in library`);
      if (failed > 0) parts.push(`${failed} failed`);
      this.setCsCollectionStatus(`${detail} · ${parts.join(" · ")}`);
    };

    try {
      for (const group of selectedGroups) {
        if (this.csCollectionAbort || hitCap) break;
        for (const pet of group.pets) {
          if (this.csCollectionAbort) break;
          if (imported >= maxPets) {
            hitCap = true;
            break;
          }
          if (skipExisting && existingPetIds.has(pet.id)) {
            skippedExisting++;
            continue;
          }
          if (dedupArt && pet.artKey && seenArtKeys.has(pet.artKey)) {
            skippedDupes++;
            continue;
          }

          const displayName = pet.name
            ? pet.name
            : pet.adopted
              ? `CS Pet #${pet.id} (${pet.adopted})`
              : `CS Pet #${pet.id}`;
          updateProgress(`Importing ${displayName} (${group.name})`);

          const blob = await this.fetchCsPetBlob(pet.pngUrl, pet.fallbackUrl);
          if (!blob) {
            failed++;
            continue;
          }

          const tags = ["Chicken Smoothie"];
          if (tagWithGroup && group.name && group.name !== "Imported CS Pets") tags.push(group.name);
          const noteParts: string[] = [];
          if (pet.adopted) noteParts.push(`Adopted ${pet.adopted}`);
          if (this.csStagedOwner) noteParts.push(`Owner: ${this.csStagedOwner}`);

          try {
            await this.extractBlobToLibraryCharacter(blob, displayName, pet.pageUrl, {
              tags,
              notes: noteParts.join(" · "),
              artKey: pet.artKey ?? undefined,
            });
            imported++;
            existingPetIds.add(pet.id);
            if (pet.artKey) seenArtKeys.add(pet.artKey);

            if (imported % 5 === 0) {
              this.library = await this.libraryDb.listCharacters();
              this.renderAll();
            }
          } catch {
            failed++;
          }
        }
      }
    } finally {
      this.csCollectionRunning = false;
      this.elLibCsStopBtn.classList.add("hidden");
      this.elLibCsProgressFill.style.width = "100%";
      this.library = await this.libraryDb.listCharacters();
      this.renderAll();
      this.renderCsCollectionGroups();

      const summaryParts = [`${imported} imported`];
      if (skippedDupes > 0) summaryParts.push(`${skippedDupes} duplicate art skipped`);
      if (skippedExisting > 0) summaryParts.push(`${skippedExisting} already in library`);
      if (failed > 0) summaryParts.push(`${failed} failed`);
      const prefix = this.csCollectionAbort
        ? "Import stopped"
        : hitCap
          ? `Reached limit (${maxPets} pets)`
          : "Collection import complete";
      this.setCsCollectionStatus(`${prefix}: ${summaryParts.join(" · ")}.`, imported === 0 && failed > 0);
      if (imported > 0) {
        this.markLibraryChanged();
        this.showToast(`Imported ${imported} Chicken Smoothie pet${imported === 1 ? "" : "s"} into My Pets`);
      }
    }
  }

  private async fetchCsPetBlob(primaryUrl: string, fallbackUrl: string | null): Promise<Blob | null> {
    if (!this.relayUrl) return null;
    const candidates = fallbackUrl ? [primaryUrl, fallbackUrl] : [primaryUrl];
    for (const target of candidates) {
      const relayFetch = buildRelayFetchUrl(this.relayUrl, target);
      if (!relayFetch) continue;
      try {
        const res = await fetch(relayFetch, { mode: "cors", credentials: "omit" });
        if (!res.ok) continue;
        const ct = (res.headers.get("content-type") ?? "").toLowerCase();
        if (ct && !ct.startsWith("image/")) continue;
        return await res.blob();
      } catch {
        // try fallback
      }
    }
    return null;
  }

  private async importBatchUrls(rawText: string): Promise<void> {
    const urls = extractBatchImageUrls(rawText);
    if (urls.length === 0) {
      this.elLibBatchUrlStatus.textContent = "No valid image URLs or [img]…[/img] BBCodes found.";
      return;
    }

    this.elLibBatchUrlRunBtn.disabled = true;
    let imported = 0;
    let failed = 0;

    for (let i = 0; i < urls.length; i++) {
      const targetUrl = urls[i]!;
      const parsed = parseImageInputUrl(targetUrl);
      if (!parsed) continue;
      this.elLibBatchUrlStatus.textContent = `Importing ${i + 1}/${urls.length}…`;

      const useRelay = Boolean(this.relayUrl && parsed.isCsHost);
      const fetchUrl = useRelay ? buildRelayFetchUrl(this.relayUrl!, parsed.url) : parsed.url;
      if (!fetchUrl) {
        failed++;
        continue;
      }

      try {
        const res = await fetch(fetchUrl, { mode: "cors", credentials: "omit" });
        if (!res.ok) {
          failed++;
          continue;
        }
        const ct = (res.headers.get("content-type") ?? "").toLowerCase();
        if (ct && !ct.startsWith("image/")) {
          failed++;
          continue;
        }
        const blob = await res.blob();
        const name = parsed.suggestedName.replace(/\.[^.]+$/, "") || `cs-${i + 1}`;
        await this.extractBlobToLibraryCharacter(blob, name, parsed.url);
        imported++;
      } catch {
        failed++;
      }
    }

    this.elLibBatchUrlRunBtn.disabled = false;
    this.library = await this.libraryDb.listCharacters();
    if (imported > 0) this.markLibraryChanged();
    this.renderAll();

    if (imported === 0 && failed > 0 && !this.relayUrl) {
      this.elLibBatchUrlStatus.textContent =
        "Turn the CS link helper back on under Palette → CS Link → Settings → Default first.";
    } else {
      this.elLibBatchUrlStatus.textContent =
        failed > 0
          ? `Imported ${imported}/${urls.length} (${failed} couldn't load or were private).`
          : `Imported all ${imported} pets into My Pets!`;
      if (imported > 0) this.elLibBatchUrlTextarea.value = "";
    }
  }

  private markLibraryChanged(): void {
    this.lastLibraryChangeAt = Date.now();
    try {
      localStorage.setItem(LAST_CHANGE_STORAGE_KEY, String(this.lastLibraryChangeAt));
    } catch {
      // Ignore storage errors
    }
    if (this.autoBackupHandle) {
      void this.writeAutoBackupFile(true);
    }
    if (this.syncCode) {
      if (this.syncDebounceTimer !== null) window.clearTimeout(this.syncDebounceTimer);
      this.syncDebounceTimer = window.setTimeout(() => {
        this.syncDebounceTimer = null;
        void this.performSync(true);
      }, 1500);
    }
    this.renderDurabilityBar();
  }

  private blobToDataUrl(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ""));
      reader.onerror = () => reject(reader.error ?? new Error("Could not read image blob"));
      reader.readAsDataURL(blob);
    });
  }

  private dataUrlToBlob(dataUrl: string): Blob | null {
    const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/);
    if (!match?.[1] || !match[2]) return null;
    try {
      const bin = atob(match[2]);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Blob([bytes], { type: match[1] });
    } catch {
      return null;
    }
  }

  private async exportLibraryJson(includeFullRefs: boolean): Promise<void> {
    if (this.library.length === 0) {
      this.showToast("Save a pet or character first before making a backup");
      return;
    }

    let refImages: Record<string, string> | undefined;
    if (includeFullRefs) {
      refImages = {};
      for (const char of this.library) {
        const blob = await this.libraryDb.getRefImageBlob(char.id);
        if (!blob) continue;
        try {
          refImages[char.id] = await this.blobToDataUrl(blob);
        } catch {
          // Skip unreadable blob
        }
      }
    }

    const json = serializeLibraryBundle(this.library, {
      refImages,
      deletedIds: this.deletedIds,
    });
    const day = new Date().toISOString().slice(0, 10);
    const filename = includeFullRefs
      ? `piyosuke-my-pets-full-${day}.piyosuke.json`
      : `piyosuke-my-pets-${day}.piyosuke.json`;
    const blob = new Blob([json], { type: "application/json" });

    // On iPad/iPhone Safari, offer the native Share Sheet so saving straight to iCloud Drive / Files is 1 tap
    const isTouchDevice = navigator.maxTouchPoints > 0 && /iPad|iPhone|Macintosh/i.test(navigator.userAgent);
    if (isTouchDevice && typeof navigator.share === "function" && typeof File !== "undefined") {
      try {
        const file = new File([blob], filename, { type: "application/json" });
        if (navigator.canShare?.({ files: [file] })) {
          await navigator.share({
            files: [file],
            title: "Piyosuke My Pets Backup",
          });
          this.recordBackupCompleted();
          this.showToast(`Backed up ${this.library.length} pets`);
          return;
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        // Fall back to regular download below
      }
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    this.recordBackupCompleted();
    const refCount = refImages ? Object.keys(refImages).length : 0;
    this.showToast(
      includeFullRefs
        ? `Saved full backup (${this.library.length} pets, ${refCount} ref pictures)`
        : `Saved backup of ${this.library.length} pets`,
    );
  }

  private recordBackupCompleted(): void {
    this.lastBackupAt = Date.now();
    try {
      localStorage.setItem(LAST_BACKUP_STORAGE_KEY, String(this.lastBackupAt));
    } catch {
      // Ignore storage errors
    }
    this.renderDurabilityBar();
  }

  private async linkAutoBackupFile(): Promise<void> {
    const picker = (window as unknown as FileSystemPickerWindow).showSaveFilePicker;
    if (!picker) {
      this.showToast("Auto-backup files are supported on desktop Chrome/Edge — use Save Backup File here");
      return;
    }
    try {
      const handle = await picker({
        suggestedName: "piyosuke-my-pets.piyosuke.json",
        types: [{ description: "Piyosuke Backup File", accept: { "application/json": [".json"] } }],
      });
      this.autoBackupHandle = handle;
      await this.writeAutoBackupFile(false);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      this.showToast("Couldn't link auto-backup file");
    }
  }

  private async writeAutoBackupFile(silent: boolean): Promise<void> {
    if (!this.autoBackupHandle) return;
    try {
      const json = serializeLibraryBundle(this.library, { deletedIds: this.deletedIds });
      const writable = await this.autoBackupHandle.createWritable();
      await writable.write(json);
      await writable.close();
      this.recordBackupCompleted();
      if (!silent) {
        this.showToast(`Auto-saving backups to ${this.autoBackupHandle.name}`);
      }
    } catch {
      if (!silent) {
        this.showToast("Couldn't write to auto-backup file — pick it again under More ▾");
      }
      this.autoBackupHandle = null;
      this.renderDurabilityBar();
    }
  }

  private async importLibraryJsonFile(file: File): Promise<void> {
    try {
      const parsed = parseLibraryBundleFull(await file.text());
      const { merged, added, updated } = mergeLibraryCharacters(this.library, parsed.characters);
      const refBlobs = new Map<string, Blob>();
      for (const [id, dataUrl] of Object.entries(parsed.refImages)) {
        const blob = this.dataUrlToBlob(dataUrl);
        if (blob) refBlobs.set(id, blob);
      }
      await this.libraryDb.saveManyCharacters(merged, refBlobs);
      for (const c of parsed.characters) {
        delete this.deletedIds[c.id];
      }
      this.persistDeletedIds();
      this.library = await this.libraryDb.listCharacters();
      this.markLibraryChanged();
      this.renderAll();
      this.showToast(
        refBlobs.size > 0
          ? `Loaded backup: ${added} added, ${updated} updated (${refBlobs.size} ref pictures)`
          : `Loaded backup: ${added} added, ${updated} updated`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Invalid backup file";
      this.showToast(`Couldn't load backup: ${msg}`);
    }
  }

  private setSyncStatus(message: string, isError = false): void {
    this.elSyncStatusLine.textContent = message;
    this.elSyncStatusLine.classList.toggle("is-error", isError);
  }

  private async ensureSyncKeys(code: string): Promise<SyncKeyBundle> {
    const norm = normalizeSyncCode(code);
    if (this.syncKeys && this.syncKeys.normalizedCode === norm) return this.syncKeys;
    this.syncKeys = await deriveSyncKeys(norm);
    return this.syncKeys;
  }

  private async createNewSyncCode(): Promise<void> {
    if (this.syncInFlight) return;
    const freshCode = generateSyncCode();
    this.syncCode = freshCode;
    this.syncKeys = null;
    this.syncCodeVisible = true;
    localStorage.setItem(SYNC_CODE_STORAGE_KEY, freshCode);
    this.renderSyncPanel();
    this.renderDurabilityBar();
    await this.performSync(false);
  }

  private async connectExistingSyncCode(raw: string): Promise<void> {
    if (this.syncInFlight) return;
    const norm = normalizeSyncCode(raw);
    if (!isValidSyncCode(norm)) {
      this.setSyncStatus("Enter a 6-word Sync Code (e.g. amber-fox-clover-mist-peach-wren).", true);
      return;
    }
    this.syncCode = norm;
    this.syncKeys = null;
    this.syncCodeVisible = false;
    localStorage.setItem(SYNC_CODE_STORAGE_KEY, norm);
    this.elSyncCodeInput.value = "";
    this.renderSyncPanel();
    this.renderDurabilityBar();
    await this.performSync(false);
  }

  private disconnectSync(): void {
    if (this.syncDebounceTimer !== null) {
      window.clearTimeout(this.syncDebounceTimer);
      this.syncDebounceTimer = null;
    }
    this.syncCode = null;
    this.syncKeys = null;
    this.syncCodeVisible = false;
    this.lastSyncAt = 0;
    localStorage.removeItem(SYNC_CODE_STORAGE_KEY);
    localStorage.removeItem(LAST_SYNC_STORAGE_KEY);
    this.setSyncStatus("Disconnected — all your saved pets are still safe on this device.");
    this.renderSyncPanel();
    this.renderDurabilityBar();
    this.showToast("Disconnected sync on this device (local pets kept)");
  }

  private async performSync(silent: boolean): Promise<void> {
    if (!this.syncCode || this.syncInFlight) return;
    if (!this.relayUrl) {
      if (!silent) {
        this.setSyncStatus("Turn the default CS link helper back on under Palette → CS Link → Settings → Default.", true);
      }
      return;
    }

    this.syncInFlight = true;
    this.elSyncCreateBtn.disabled = true;
    this.elSyncConnectBtn.disabled = true;
    this.elSyncNowBarBtn.disabled = true;
    this.elSyncPanelNowBtn.disabled = true;
    if (!silent) this.setSyncStatus("Locking & syncing your pets…");
    this.renderDurabilityBar();

    try {
      const keys = await this.ensureSyncKeys(this.syncCode);
      const res = await runEncryptedSync({
        baseUrl: this.relayUrl,
        keys,
        localCharacters: this.library,
        localDeletedIds: this.deletedIds,
      });

      if (res.removedIds.length > 0) {
        await this.libraryDb.deleteManyCharacters(res.removedIds);
        for (const id of res.removedIds) {
          this.selectedLibraryIds.delete(id);
          if (this.activeCharacterId === id) this.activeCharacterId = null;
        }
      }
      if (res.mergedCharacters.length > 0) {
        await this.libraryDb.saveManyCharacters(res.mergedCharacters);
      }

      this.deletedIds = res.mergedDeletedIds;
      this.persistDeletedIds();
      this.library = await this.libraryDb.listCharacters();

      this.lastSyncAt = Date.now();
      localStorage.setItem(LAST_SYNC_STORAGE_KEY, String(this.lastSyncAt));
      this.renderAll();

      const parts: string[] = [];
      if (res.addedFromRemote > 0) parts.push(`${res.addedFromRemote} pulled from another device`);
      if (res.updatedFromRemote > 0) parts.push(`${res.updatedFromRemote} updated`);
      if (res.removedIds.length > 0) parts.push(`${res.removedIds.length} removed`);
      const summary = parts.length > 0 ? `Synced (${parts.join(", ")})` : "All synced up!";
      this.setSyncStatus(`${summary} · ${this.library.length} pet${this.library.length === 1 ? "" : "s"}`);
      if (!silent) this.showToast(summary);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not sync right now";
      this.setSyncStatus(`Sync error: ${msg}`, true);
      if (!silent) this.showToast(`Sync failed: ${msg}`);
    } finally {
      this.syncInFlight = false;
      this.elSyncCreateBtn.disabled = false;
      this.elSyncConnectBtn.disabled = false;
      this.elSyncNowBarBtn.disabled = false;
      this.elSyncPanelNowBtn.disabled = false;
      this.renderDurabilityBar();
    }
  }

  private formatRelativeTime(ts: number): string {
    if (!ts) return "never";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return "just now";
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }

  private renderSyncPanel(): void {
    const connected = Boolean(this.syncCode);
    this.elSyncSetupView.classList.toggle("hidden", connected);
    this.elSyncActiveView.classList.toggle("hidden", !connected);
    if (connected && this.syncCode) {
      this.elSyncCodeDisplay.textContent = this.syncCodeVisible
        ? this.syncCode
        : "••••••-••••••-••••••-••••••-••••••-••••••";
      this.elSyncRevealBtn.textContent = this.syncCodeVisible ? "Hide" : "Show";
    }
  }

  private renderDurabilityBar(): void {
    this.renderSyncPanel();
    this.elDurabilityText.classList.remove("is-warn", "is-ok");

    if (this.syncCode) {
      this.elQuickBackupBtn.classList.add("hidden");
      this.elSyncNowBarBtn.classList.remove("hidden");
      this.elSyncToggleBtn.textContent = "Sync Code…";
      if (this.syncInFlight) {
        this.elDurabilityText.textContent = "Syncing across your devices…";
      } else if (this.lastSyncAt > 0) {
        this.elDurabilityText.textContent = `Synced across devices · ${this.formatRelativeTime(this.lastSyncAt)}`;
        this.elDurabilityText.classList.add("is-ok");
      } else {
        this.elDurabilityText.textContent = "Sync connected — tap Sync Now";
      }
      return;
    }

    this.elSyncNowBarBtn.classList.add("hidden");
    this.elSyncToggleBtn.textContent = "Sync Devices";

    if (this.autoBackupHandle) {
      this.elQuickBackupBtn.classList.add("hidden");
      this.elDurabilityText.textContent = `Auto-saving backups to ${this.autoBackupHandle.name} · ${this.formatRelativeTime(this.lastBackupAt)}`;
      this.elDurabilityText.classList.add("is-ok");
      return;
    }

    const isIosSafariTab =
      /iPad|iPhone/i.test(navigator.userAgent) &&
      !(window.navigator as Navigator & { standalone?: boolean }).standalone &&
      !window.matchMedia?.("(display-mode: standalone)").matches;

    if (this.library.length === 0) {
      this.elQuickBackupBtn.classList.add("hidden");
      this.elDurabilityText.textContent = isIosSafariTab
        ? "Saved on this device · Tip: Add to Home Screen or turn on Sync Devices"
        : "Saved on this device · Turn on Sync Devices or back up to a file anytime";
      return;
    }

    const hasUnsavedBackup = this.lastBackupAt === 0 || this.lastLibraryChangeAt > this.lastBackupAt;
    if (hasUnsavedBackup) {
      this.elQuickBackupBtn.classList.remove("hidden");
      this.elDurabilityText.classList.add("is-warn");
      const base = this.lastBackupAt === 0 ? "Not backed up yet" : "New changes since last backup";
      this.elDurabilityText.textContent = isIosSafariTab
        ? `${base} · Add to Home Screen or save to iCloud Files so Safari keeps your pets`
        : `${base} · Save a backup file or turn on Sync Devices`;
    } else {
      this.elQuickBackupBtn.classList.add("hidden");
      this.elDurabilityText.classList.add("is-ok");
      this.elDurabilityText.textContent = `Backed up ${this.formatRelativeTime(this.lastBackupAt)}`;
    }
  }

  private async downloadPaletteCardPng(): Promise<void> {
    if (!this.hasActivePalette()) {
      this.showToast("Load or select a palette first");
      return;
    }

    const activeSaved = this.activeCharacterId
      ? this.library.find((c) => c.id === this.activeCharacterId) ?? null
      : null;

    let previewSource: HTMLCanvasElement | HTMLImageElement | null = null;
    if (this.refImage) {
      const c = document.createElement("canvas");
      c.width = this.refImage.analysisWidth;
      c.height = this.refImage.analysisHeight;
      const ctx = c.getContext("2d", { colorSpace: "srgb" })!;
      ctx.putImageData(
        new ImageData(
          new Uint8ClampedArray(this.refImage.analysisRgba),
          this.refImage.analysisWidth,
          this.refImage.analysisHeight,
        ),
        0,
        0,
      );
      previewSource = c;
    } else if (activeSaved?.thumbnailDataUrl) {
      previewSource = await new Promise<HTMLImageElement | null>((resolve) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => resolve(null);
        img.src = activeSaved.thumbnailDataUrl!;
      });
    }

    const theme = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
    const title = activeSaved?.name ?? this.refImage?.name ?? "Character Palette";
    const cardCanvas = renderPaletteCardCanvas(
      {
        title,
        tags: activeSaved?.tags ?? [],
        swatches: this.swatches,
        gradients: this.gradients,
        theme,
        hasPreview: previewSource !== null,
      },
      previewSource,
    );

    const blob = await new Promise<Blob | null>((resolve) => cardCanvas.toBlob((b) => resolve(b), "image/png"));
    if (!blob) {
      this.showToast("Could not render Palette Card PNG");
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const slug = title.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 40) || "palette";
    a.href = url;
    a.download = `piyosuke-card-${slug}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    this.showToast(`Saved Color Sheet Image for “${title}”`);
  }

  private renderLibraryView(): void {
    this.renderDurabilityBar();
    // Tag filter chips
    this.elLibTagChips.innerHTML = "";
    const allTags = collectAllTags(this.library);
    if (allTags.length > 0) {
      const allBtn = document.createElement("button");
      allBtn.type = "button";
      allBtn.className = "lib-tag-chip" + (this.libraryActiveTag === null ? " active" : "");
      allBtn.textContent = `All (${this.library.length})`;
      allBtn.addEventListener("click", () => {
        this.libraryActiveTag = null;
        this.renderLibraryView();
      });
      this.elLibTagChips.appendChild(allBtn);

      for (const item of allTags) {
        const b = document.createElement("button");
        b.type = "button";
        const isActive =
          this.libraryActiveTag !== null &&
          this.libraryActiveTag.toLowerCase() === item.tag.toLowerCase();
        b.className = "lib-tag-chip" + (isActive ? " active" : "");
        b.textContent = `${item.tag} (${item.count})`;
        b.addEventListener("click", () => {
          this.libraryActiveTag = isActive ? null : item.tag;
          this.renderLibraryView();
        });
        this.elLibTagChips.appendChild(b);
      }
    }

    this.syncLibraryPackBar();

    // Filtered grid
    this.elLibGrid.innerHTML = "";
    const visible = filterLibraryCharacters(this.library, this.librarySearch, this.libraryActiveTag);
    if (visible.length === 0) {
      const p = document.createElement("p");
      p.className = "empty-note";
      p.style.gridColumn = "1 / -1";
      p.textContent =
        this.library.length === 0
          ? "No saved pets yet! Click “+ Import My CS Pets” above, or open a ref in Palette and click Save."
          : "No pets match that search or group.";
      this.elLibGrid.appendChild(p);
      return;
    }

    for (const char of visible) {
      const card = document.createElement("article");
      card.className = "lib-card" + (this.selectedLibraryIds.has(char.id) ? " selected" : "");

      const top = document.createElement("div");
      top.className = "lib-card-top";

      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.className = "lib-card-check";
      chk.checked = this.selectedLibraryIds.has(char.id);
      chk.setAttribute("aria-label", `Select ${char.name} for multi-character .aco pack`);
      chk.addEventListener("change", () => {
        if (chk.checked) this.selectedLibraryIds.add(char.id);
        else this.selectedLibraryIds.delete(char.id);
        card.classList.toggle("selected", chk.checked);
        this.syncLibraryPackBar();
      });

      const activeColors = collectCharacterAcoColors(char);
      let thumbEl: HTMLElement;
      if (char.thumbnailDataUrl) {
        const img = document.createElement("img");
        img.className = "lib-thumb";
        img.src = char.thumbnailDataUrl;
        img.alt = char.name;
        thumbEl = img;
      } else {
        const mosaic = document.createElement("div");
        mosaic.className = "lib-thumb-mosaic";
        for (let i = 0; i < 4; i++) {
          const cell = document.createElement("span");
          const c = activeColors[i] ?? activeColors[0];
          cell.style.background = c ? rgbToHex(c) : "var(--surface-2)";
          mosaic.appendChild(cell);
        }
        thumbEl = mosaic;
      }

      const meta = document.createElement("div");
      meta.className = "lib-card-meta";
      const nameEl = document.createElement("div");
      nameEl.className = "lib-card-name";
      nameEl.textContent = char.name;
      const subEl = document.createElement("div");
      subEl.className = "lib-card-sub";
      const gradCount = char.gradients.filter((g) => g.included).length;
      subEl.textContent = `${activeColors.length} colors${gradCount > 0 ? ` · ${gradCount} gradient${gradCount === 1 ? "" : "s"}` : ""}`;
      meta.append(nameEl, subEl);

      if (char.tags.length > 0) {
        const tagsWrap = document.createElement("div");
        tagsWrap.className = "lib-card-tags";
        for (const t of char.tags.slice(0, 4)) {
          const pill = document.createElement("span");
          pill.className = "lib-card-tag";
          pill.textContent = t;
          tagsWrap.appendChild(pill);
        }
        meta.appendChild(tagsWrap);
      }

      top.append(chk, thumbEl, meta);

      const strip = document.createElement("div");
      strip.className = "lib-card-strip";
      for (const rgb of activeColors.slice(0, 16)) {
        const seg = document.createElement("span");
        seg.style.background = rgbToHex(rgb);
        strip.appendChild(seg);
      }

      card.append(top, strip);

      if (char.notes) {
        const notes = document.createElement("div");
        notes.className = "lib-card-notes";
        notes.textContent = char.notes;
        notes.title = char.notes;
        card.appendChild(notes);
      }

      const actions = document.createElement("div");
      actions.className = "lib-card-actions";

      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "btn btn-xs btn-primary";
      openBtn.textContent = "Open";
      openBtn.addEventListener("click", () => void this.loadSavedCharacter(char, "extract"));

      const acoBtn = document.createElement("button");
      acoBtn.type = "button";
      acoBtn.className = "btn btn-xs btn-soft";
      acoBtn.textContent = "Oekaki .aco";
      acoBtn.title = "Save swatch file for Chicken Smoothie Oekaki";
      acoBtn.addEventListener("click", () => this.downloadCharacterAco(char));

      const compBtn = document.createElement("button");
      compBtn.type = "button";
      compBtn.className = "btn btn-xs";
      compBtn.textContent = "Color Bar";
      compBtn.addEventListener("click", () => void this.loadSavedCharacter(char, "companion"));

      const moreDetails = document.createElement("details");
      moreDetails.className = "pop-menu";
      const moreSummary = document.createElement("summary");
      moreSummary.className = "btn btn-xs";
      moreSummary.textContent = "⋯";
      moreSummary.title = "More options";
      const moreList = document.createElement("div");
      moreList.className = "pop-menu-list";

      const cmpBtn = document.createElement("button");
      cmpBtn.type = "button";
      cmpBtn.className = "pop-menu-item";
      cmpBtn.textContent = "Check WIP";
      cmpBtn.addEventListener("click", () => void this.loadSavedCharacter(char, "compare"));

      const dupBtn = document.createElement("button");
      dupBtn.type = "button";
      dupBtn.className = "pop-menu-item";
      dupBtn.textContent = "Make Copy";
      dupBtn.title = "Make a copy (great for outfits or alt forms)";
      dupBtn.addEventListener("click", () => void this.duplicateSavedCharacter(char));

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "pop-menu-item danger";
      delBtn.textContent = "Delete";
      delBtn.title = "Delete from My Pets (you can Undo)";
      delBtn.addEventListener("click", () => void this.deleteSavedCharacter(char));

      moreList.append(cmpBtn, dupBtn, delBtn);
      moreDetails.append(moreSummary, moreList);
      actions.append(openBtn, acoBtn, compBtn, moreDetails);
      card.appendChild(actions);
      this.elLibGrid.appendChild(card);
    }
  }

  private syncLibraryPackBar(): void {
    const selectedChars = this.library.filter((c) => this.selectedLibraryIds.has(c.id));
    if (selectedChars.length > 0) {
      const totalSwatches = buildMultiCharacterAcoPack(selectedChars, false).colors.length;
      this.elLibPackBar.classList.remove("hidden");
      this.elLibPackSummary.textContent = `${selectedChars.length} selected · ${totalSwatches} swatches in combined .aco`;
    } else {
      this.elLibPackBar.classList.add("hidden");
    }
  }

  private syncCompanionRefView(): void {
    const activeSaved = this.activeCharacterId
      ? this.library.find((c) => c.id === this.activeCharacterId) ?? null
      : null;
    const hasRefImg = this.refImage !== null;
    const thumbSrc = activeSaved?.thumbnailDataUrl ?? null;
    const hasVisual = hasRefImg || Boolean(thumbSrc);

    this.elCompanionRefToggleBtn.classList.toggle("hidden", !hasVisual);
    this.elCompanionRefToggleBtn.textContent = this.companionShowRef ? "Hide Ref" : "Show Ref";
    this.elCompanionRefBox.classList.toggle("hidden", !hasVisual || !this.companionShowRef);
    if (!hasVisual || !this.companionShowRef) return;

    this.elCompanionRefMeta.innerHTML = "";
    const title = document.createElement("strong");
    title.textContent = activeSaved?.name ?? this.refImage?.name ?? "Character Ref";
    this.elCompanionRefMeta.appendChild(title);

    if (activeSaved && activeSaved.tags.length > 0) {
      for (const t of activeSaved.tags.slice(0, 3)) {
        const pill = document.createElement("span");
        pill.className = "lib-card-tag";
        pill.textContent = t;
        this.elCompanionRefMeta.appendChild(pill);
      }
    }
    if (activeSaved?.notes) {
      const note = document.createElement("span");
      note.style.fontSize = "11px";
      note.style.color = "var(--muted)";
      note.textContent = `· ${activeSaved.notes}`;
      this.elCompanionRefMeta.appendChild(note);
    }

    if (hasRefImg && this.refImage) {
      this.elCompanionRefViewport.classList.remove("hidden");
      this.elCompanionRefFallback.classList.add("hidden");
      this.companionInspector.setBackdrop(this.backdrop);
      this.companionInspector.setImage(this.refImage.rgba, this.refImage.width, this.refImage.height);
      this.companionInspector.setZoom(this.companionZoom);
      if (this.companionHighlightOwner !== null && this.extraction) {
        this.companionInspector.highlightOwner(
          this.extraction.pixelOwner,
          this.refImage.analysisWidth,
          this.refImage.analysisHeight,
          this.refImage.analysisRgba,
          this.companionHighlightOwner,
        );
        this.elCompanionClearHlBtn.classList.remove("hidden");
      } else {
        this.companionInspector.clearOverlay();
        this.elCompanionClearHlBtn.classList.add("hidden");
      }
    } else if (thumbSrc) {
      this.elCompanionRefViewport.classList.add("hidden");
      this.elCompanionRefFallback.classList.remove("hidden");
      this.elCompanionRefThumb.src = thumbSrc;
      this.elCompanionClearHlBtn.classList.add("hidden");
    }
  }

  private handleCompanionRefPick(sample: SampledPixel): void {
    const activeSwatches = this.swatches.filter((s) => s.included);
    const activeGradients = this.gradients.filter((g) => g.included);
    const closest = findClosestReferenceColor(sample.rgb, activeSwatches, activeGradients);

    let copyHex = sample.hex;
    let label = "";
    let matchedSwatchId: string | null = null;
    let ownerIdx: number | null = null;

    if (closest && closest.deltaE <= 0.045) {
      copyHex = closest.hex;
      if (closest.source === "swatch") {
        const sw = activeSwatches.find((s) => s.hex.toUpperCase() === closest.hex.toUpperCase());
        if (sw) {
          matchedSwatchId = sw.id;
          label = sw.label ? ` (${sw.label})` : "";
          if (this.extraction) {
            const idx = this.extraction.swatches.findIndex((s) => s.id === sw.id);
            if (idx !== -1) ownerIdx = idx;
          }
        }
      }
    }

    const copied = this.formatHexForCopy(copyHex);
    void this.copyText(copied, `Copied ${copied}${label}`);

    this.companionHighlightSwatchId = matchedSwatchId;
    this.companionHighlightOwner = ownerIdx;
    if (ownerIdx !== null && this.extraction && this.refImage) {
      this.companionInspector.highlightOwner(
        this.extraction.pixelOwner,
        this.refImage.analysisWidth,
        this.refImage.analysisHeight,
        this.refImage.analysisRgba,
        ownerIdx,
      );
      this.elCompanionClearHlBtn.classList.remove("hidden");
    } else {
      this.companionInspector.clearOverlay();
      this.elCompanionClearHlBtn.classList.add("hidden");
    }
    this.syncCompanionSwatchHighlight();
  }

  private syncCompanionSwatchHighlight(): void {
    this.elCompanionBody
      .querySelectorAll<HTMLButtonElement>(".companion-swatch-btn")
      .forEach((btn) => {
        const hit =
          this.companionHighlightSwatchId !== null &&
          btn.dataset.swatchId === this.companionHighlightSwatchId;
        btn.classList.toggle("is-highlighted", hit);
        if (hit) {
          btn.scrollIntoView({ block: "nearest", behavior: "smooth" });
        }
      });
  }

  private renderCompanionView(): void {
    // Populate character dropdown
    this.elCompanionSelect.innerHTML = "";
    const activeSaved = this.activeCharacterId
      ? this.library.find((c) => c.id === this.activeCharacterId) ?? null
      : null;

    const wsOpt = document.createElement("option");
    wsOpt.value = "__workspace__";
    wsOpt.textContent = activeSaved
      ? activeSaved.name
      : this.refImage
        ? `Current Character: ${this.refImage.name}`
        : "Current Character";
    if (!activeSaved) wsOpt.selected = true;
    this.elCompanionSelect.appendChild(wsOpt);

    for (const c of this.library) {
      const opt = document.createElement("option");
      opt.value = c.id;
      opt.textContent = c.name + (c.tags.length ? ` (${c.tags[0]})` : "");
      if (c.id === this.activeCharacterId) opt.selected = true;
      this.elCompanionSelect.appendChild(opt);
    }

    const activeSwatches = this.swatches.filter((s) => s.included);
    const activeGradients = this.gradients.filter((g) => g.included);
    const hasAny = activeSwatches.length > 0 || activeGradients.length > 0;
    this.elCompanionAcoBtn.disabled = !hasAny;
    this.elCompanionCardBtn.disabled = !hasAny;

    this.syncCompanionRefView();

    this.elCompanionBody.innerHTML = "";
    if (!hasAny) {
      const p = document.createElement("p");
      p.className = "empty-note";
      p.textContent =
        "Open a character ref in Palette or pick a saved character above—then view the ref & tap colors side-by-side while drawing in Oekaki!";
      this.elCompanionBody.appendChild(p);
      return;
    }

    // Large thumb-friendly swatch copy grid
    if (activeSwatches.length > 0) {
      const grid = document.createElement("div");
      grid.className = "companion-swatch-grid";
      for (const sw of activeSwatches) {
        const ownerIdx = this.extraction ? this.extraction.swatches.findIndex((s) => s.id === sw.id) : -1;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className =
          "companion-swatch-btn" + (this.companionHighlightSwatchId === sw.id ? " is-highlighted" : "");
        btn.dataset.swatchId = sw.id;
        btn.style.background = sw.hex;
        btn.style.color = contrastInk(sw.rgb);
        const hexSpan = document.createElement("span");
        hexSpan.textContent = this.formatHexForCopy(sw.hex);
        const lblSpan = document.createElement("span");
        lblSpan.className = "companion-swatch-lbl";
        lblSpan.textContent =
          sw.label || (sw.role === "lineart" ? "Lineart" : sw.role === "accent" ? "Accent" : "");
        btn.append(hexSpan, lblSpan);
        btn.addEventListener("click", () => {
          const copied = this.formatHexForCopy(sw.hex);
          void this.copyText(copied, `Copied ${copied}${sw.label ? ` (${sw.label})` : ""}`);
          if (ownerIdx !== -1 && this.extraction && this.refImage && this.companionShowRef) {
            const toggleOff = this.companionHighlightOwner === ownerIdx;
            this.companionHighlightOwner = toggleOff ? null : ownerIdx;
            this.companionHighlightSwatchId = toggleOff ? null : sw.id;
            if (toggleOff) {
              this.companionInspector.clearOverlay();
              this.elCompanionClearHlBtn.classList.add("hidden");
            } else {
              this.companionInspector.highlightOwner(
                this.extraction.pixelOwner,
                this.refImage.analysisWidth,
                this.refImage.analysisHeight,
                this.refImage.analysisRgba,
                ownerIdx,
              );
              this.elCompanionClearHlBtn.classList.remove("hidden");
            }
            this.syncCompanionSwatchHighlight();
          }
        });
        grid.appendChild(btn);
      }
      this.elCompanionBody.appendChild(grid);
    }

    // Gradients with 1-tap stop & ramp chips
    for (const gr of activeGradients) {
      const card = document.createElement("div");
      card.className = "companion-grad-card";
      const cssStops = gr.stops.map((s) => `${s.hex} ${Math.round(s.t * 100)}%`).join(", ");
      const bar = document.createElement("div");
      bar.className = "companion-grad-bar";
      bar.style.background = `linear-gradient(90deg, ${cssStops})`;

      const chips = document.createElement("div");
      chips.className = "companion-grad-chips";
      for (const rgb of sampleGradientSwatches(gr)) {
        const hex = rgbToHex(rgb);
        const pill = document.createElement("button");
        pill.type = "button";
        pill.className = "stop-pill";
        pill.innerHTML = `<span class="sample-dot" style="background:${hex}"></span>${this.formatHexForCopy(hex)}`;
        pill.addEventListener("click", () => {
          const copied = this.formatHexForCopy(hex);
          void this.copyText(copied, `Copied gradient color ${copied}`);
        });
        chips.appendChild(pill);
      }
      card.append(bar, chips);
      this.elCompanionBody.appendChild(card);
    }
  }

  private registerServiceWorker(): void {
    if ("serviceWorker" in navigator && window.location.protocol.startsWith("http")) {
      navigator.serviceWorker.register("./sw.js").catch(() => {
        // Ignore registration errors in restricted contexts
      });
    }
  }
}

document.addEventListener("DOMContentLoaded", () => {
  new PiyosukeApp().mount();
});
