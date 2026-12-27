/**
 * Reference Palette Card PNG generator:
 * Produces a crisp, shareable character palette sheet (thumbnail + labeled hex tiles + gradient ramps)
 * suitable for Chicken Smoothie threads, adopt shops, and Toyhouse profiles.
 */

import type { DetectedGradient, ExtractedSwatch } from "./extract.ts";
import { contrastInk, rgbToHex } from "./oklab.ts";

export interface PaletteCardInput {
  title: string;
  tags: readonly string[];
  swatches: readonly ExtractedSwatch[];
  gradients: readonly DetectedGradient[];
  theme: "light" | "dark";
  hasPreview: boolean;
}

export interface PaletteCardLayout {
  width: number;
  height: number;
  padding: number;
  headerHeight: number;
  previewRect: { x: number; y: number; width: number; height: number } | null;
  swatchOriginX: number;
  swatchOriginY: number;
  swatchCols: number;
  tileWidth: number;
  tileHeight: number;
  tileGap: number;
  swatchRows: number;
  gradientOriginY: number;
  gradientRowHeight: number;
  footerHeight: number;
}

/**
 * Computes deterministic pixel geometry for the Reference Palette Card PNG.
 */
export function computePaletteCardLayout(input: PaletteCardInput): PaletteCardLayout {
  const width = 1200;
  const padding = 40;
  const headerHeight = input.tags.length > 0 ? 96 : 72;
  const footerHeight = 40;

  const activeSwatches = input.swatches.filter((s) => s.included);
  const activeGradients = input.gradients.filter((g) => g.included);

  const previewSize = 300;
  const previewGap = 28;
  const previewRect = input.hasPreview
    ? { x: padding, y: padding + headerHeight, width: previewSize, height: previewSize }
    : null;

  const swatchOriginX = previewRect ? previewRect.x + previewRect.width + previewGap : padding;
  const swatchOriginY = padding + headerHeight;
  const availSwatchW = width - padding - swatchOriginX;
  const swatchCols = previewRect ? 4 : 6;
  const tileGap = 14;
  const tileWidth = Math.floor((availSwatchW - tileGap * (swatchCols - 1)) / swatchCols);
  const tileHeight = 104;
  const swatchRows = Math.max(1, Math.ceil(Math.max(1, activeSwatches.length) / swatchCols));
  const swatchesBlockH = swatchRows * tileHeight + Math.max(0, swatchRows - 1) * tileGap;

  const topSectionBottom = Math.max(
    swatchOriginY + swatchesBlockH,
    previewRect ? previewRect.y + previewRect.height : 0,
  );

  const gradientRowHeight = 76;
  const gradientOriginY = topSectionBottom + (activeGradients.length > 0 ? 32 : 0);
  const gradientsBlockH =
    activeGradients.length > 0
      ? 28 + activeGradients.length * gradientRowHeight
      : 0;

  const height = Math.max(
    420,
    (activeGradients.length > 0 ? gradientOriginY + gradientsBlockH : topSectionBottom) +
      padding +
      footerHeight,
  );

  return {
    width,
    height,
    padding,
    headerHeight,
    previewRect,
    swatchOriginX,
    swatchOriginY,
    swatchCols,
    tileWidth,
    tileHeight,
    tileGap,
    swatchRows,
    gradientOriginY,
    gradientRowHeight,
    footerHeight,
  };
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

/**
 * Renders a complete Reference Palette Card to an HTMLCanvasElement (ready for `toBlob("image/png")`).
 */
export function renderPaletteCardCanvas(
  input: PaletteCardInput,
  previewSource: HTMLCanvasElement | HTMLImageElement | null,
): HTMLCanvasElement {
  const layout = computePaletteCardLayout({ ...input, hasPreview: previewSource !== null });
  const canvas = document.createElement("canvas");
  canvas.width = layout.width;
  canvas.height = layout.height;
  const ctx = canvas.getContext("2d", { colorSpace: "srgb" })!;

  const isDark = input.theme === "dark";
  const bg = isDark ? "#181a20" : "#f6f3ec";
  const surface = isDark ? "#232630" : "#fffdf9";
  const border = isDark ? "#383d4d" : "#dfd8ca";
  const fg = isDark ? "#f2f1ed" : "#1d1b18";
  const muted = isDark ? "#a1a6b4" : "#666057";
  const accent = isDark ? "#f0843c" : "#d96b27";

  const activeSwatches = input.swatches.filter((s) => s.included);
  const activeGradients = input.gradients.filter((g) => g.included);

  // Background
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, layout.width, layout.height);

  // Header
  ctx.fillStyle = fg;
  ctx.font = '700 30px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textBaseline = "top";
  ctx.fillText(input.title || "Character Palette", layout.padding, layout.padding);

  const meta = `${activeSwatches.length} flat swatches${
    activeGradients.length > 0 ? ` · ${activeGradients.length} gradients` : ""
  }`;
  ctx.fillStyle = muted;
  ctx.font = '500 15px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  const metaW = ctx.measureText(meta).width;
  ctx.fillText(meta, layout.width - layout.padding - metaW, layout.padding + 10);

  if (input.tags.length > 0) {
    let tx = layout.padding;
    const ty = layout.padding + 44;
    ctx.font = '600 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    for (const tag of input.tags.slice(0, 8)) {
      const tw = ctx.measureText(tag).width + 20;
      if (tx + tw > layout.width - layout.padding) break;
      drawRoundedRect(ctx, tx, ty, tw, 26, 13);
      ctx.fillStyle = surface;
      ctx.fill();
      ctx.strokeStyle = border;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = accent;
      ctx.fillText(tag, tx + 10, ty + 6);
      tx += tw + 8;
    }
  }

  // Reference artwork preview
  if (layout.previewRect && previewSource) {
    const pr = layout.previewRect;
    drawRoundedRect(ctx, pr.x, pr.y, pr.width, pr.height, 14);
    ctx.fillStyle = surface;
    ctx.fill();
    ctx.strokeStyle = border;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.save();
    drawRoundedRect(ctx, pr.x + 8, pr.y + 8, pr.width - 16, pr.height - 16, 10);
    ctx.clip();
    const sw = previewSource instanceof HTMLImageElement ? previewSource.naturalWidth : previewSource.width;
    const sh = previewSource instanceof HTMLImageElement ? previewSource.naturalHeight : previewSource.height;
    if (sw > 0 && sh > 0) {
      const box = pr.width - 16;
      const scale = Math.min(box / sw, box / sh);
      const dw = sw * scale;
      const dh = sh * scale;
      const dx = pr.x + 8 + (box - dw) / 2;
      const dy = pr.y + 8 + (box - dh) / 2;
      ctx.drawImage(previewSource, dx, dy, dw, dh);
    }
    ctx.restore();
  }

  // Swatch tiles
  for (let i = 0; i < activeSwatches.length; i++) {
    const sw = activeSwatches[i]!;
    const col = i % layout.swatchCols;
    const row = Math.floor(i / layout.swatchCols);
    const x = layout.swatchOriginX + col * (layout.tileWidth + layout.tileGap);
    const y = layout.swatchOriginY + row * (layout.tileHeight + layout.tileGap);

    drawRoundedRect(ctx, x, y, layout.tileWidth, layout.tileHeight, 12);
    ctx.fillStyle = surface;
    ctx.fill();
    ctx.strokeStyle = border;
    ctx.lineWidth = 1;
    ctx.stroke();

    // Color well
    ctx.save();
    drawRoundedRect(ctx, x + 6, y + 6, layout.tileWidth - 12, 54, 8);
    ctx.fillStyle = sw.hex;
    ctx.fill();
    ctx.strokeStyle = "rgba(0,0,0,0.12)";
    ctx.lineWidth = 1;
    ctx.stroke();

    // Hex label inside or below well
    const ink = contrastInk(sw.rgb);
    ctx.fillStyle = ink;
    ctx.font = '700 13px ui-monospace, "SF Mono", Menlo, monospace';
    ctx.fillText(sw.hex, x + 14, y + 25);
    ctx.restore();

    // Part label / role under well
    const caption = sw.label || (sw.role === "custom" ? "Custom" : sw.role === "lineart" ? "Lineart" : sw.role === "accent" ? "Accent" : "");
    ctx.fillStyle = caption ? fg : muted;
    ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    const labelText = caption || sw.hex;
    ctx.fillText(labelText.slice(0, 18), x + 10, y + 72);
  }

  // Gradients section
  if (activeGradients.length > 0) {
    ctx.fillStyle = muted;
    ctx.font = '700 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText("GRADIENTS", layout.padding, layout.gradientOriginY);

    const barWidth = layout.width - layout.padding * 2;
    for (let gi = 0; gi < activeGradients.length; gi++) {
      const g = activeGradients[gi]!;
      const gy = layout.gradientOriginY + 26 + gi * layout.gradientRowHeight;

      const grad = ctx.createLinearGradient(layout.padding, gy, layout.padding + barWidth, gy);
      for (const stop of g.stops) {
        grad.addColorStop(Math.max(0, Math.min(1, stop.t)), stop.hex);
      }

      drawRoundedRect(ctx, layout.padding, gy, barWidth, 32, 8);
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.strokeStyle = border;
      ctx.lineWidth = 1;
      ctx.stroke();

      const stopLine =
        (g.label ? `${g.label}: ` : "") +
        g.stops.map((s) => rgbToHex(s.rgb)).join(" → ") +
        `  (${g.kind === "radial" ? "Radial" : `Linear ${Math.round(g.angleDeg)}°`})`;
      ctx.fillStyle = fg;
      ctx.font = '600 13px ui-monospace, "SF Mono", Menlo, monospace';
      ctx.fillText(stopLine, layout.padding + 2, gy + 40);
    }
  }

  // Footer
  ctx.fillStyle = muted;
  ctx.font = '500 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.fillText(
    "Made with Piyosuke — Chicken Smoothie Oekaki Palette Studio",
    layout.padding,
    layout.height - layout.footerHeight + 8,
  );

  return canvas;
}
