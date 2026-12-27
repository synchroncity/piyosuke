/**
 * Pure Character Library domain logic:
 * - Tag normalization, search/filter, tag aggregation
 * - Per-character and multi-character ChickenPaint .aco pack + BBCode assembly
 * - Non-destructive JSON backup serialization/validation/merging
 * - Multi-line Chicken Smoothie BBCode / URL batch extraction
 */

import { formatChickenSmoothieBBCode } from "./aco.ts";
import { parseImageInputUrl } from "./csUrl.ts";
import {
  sampleGradientSwatches,
  type DetectedGradient,
  type ExtractedSwatch,
  type SwatchRole,
} from "./extract.ts";
import { clampByte, parseHex, rgbToHex, rgbToOklab, type RGB } from "./oklab.ts";

export interface SavedCharacter {
  id: string;
  name: string;
  tags: string[];
  notes: string;
  sourceUrl?: string;
  artKey?: string;
  thumbnailDataUrl?: string;
  swatches: ExtractedSwatch[];
  gradients: DetectedGradient[];
  mergeTolerance: number;
  createdAt: number;
  updatedAt: number;
}

export interface LibraryExportBundle {
  version: 1;
  exportedAt: number;
  characters: SavedCharacter[];
}

export interface MultiCharacterPack {
  colors: RGB[];
  bbcode: string;
  summary: Array<{ id: string; name: string; count: number }>;
}

const VALID_ROLES: Record<string, SwatchRole> = {
  fill: "fill",
  lineart: "lineart",
  accent: "accent",
  background: "background",
  custom: "custom",
};

/**
 * Splits a comma-separated tag string or array into clean, case-insensitively deduplicated tags.
 */
export function normalizeTags(raw: string | readonly string[]): string[] {
  const parts = typeof raw === "string" ? raw.split(",") : raw;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const cleaned = String(part).trim().replace(/\s+/g, " ");
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

/**
 * Collects active ChickenPaint .aco RGB colors for a single character (flat swatches + gradient ramps),
 * preserving swatch order and deduplicating exact hexes within that character.
 */
export function collectCharacterAcoColors(
  char: Pick<SavedCharacter, "swatches" | "gradients">,
): RGB[] {
  const colors: RGB[] = [];
  const seen = new Set<string>();

  for (const sw of char.swatches) {
    if (!sw.included) continue;
    const hex = rgbToHex(sw.rgb);
    if (seen.has(hex)) continue;
    seen.add(hex);
    colors.push(sw.rgb);
  }

  for (const g of char.gradients) {
    if (!g.included) continue;
    for (const rgb of sampleGradientSwatches(g)) {
      const hex = rgbToHex(rgb);
      if (seen.has(hex)) continue;
      seen.add(hex);
      colors.push(rgb);
    }
  }

  return colors;
}

/**
 * Builds a combined multi-character ChickenPaint .aco palette & grouped CS BBCode.
 * By default keeps each character's block intact (no cross-character dedupe) so artists
 * can visually find each character's swatches inside ChickenPaint's single swatch panel.
 */
export function buildMultiCharacterAcoPack(
  characters: readonly SavedCharacter[],
  dedupeAcrossCharacters = false,
): MultiCharacterPack {
  const colors: RGB[] = [];
  const globalSeen = new Set<string>();
  const summary: Array<{ id: string; name: string; count: number }> = [];
  const bbBlocks: string[] = [];

  for (const char of characters) {
    const charColors = collectCharacterAcoColors(char);
    let added = 0;
    for (const rgb of charColors) {
      if (dedupeAcrossCharacters) {
        const hex = rgbToHex(rgb);
        if (globalSeen.has(hex)) continue;
        globalSeen.add(hex);
      }
      colors.push(rgb);
      added++;
    }
    summary.push({ id: char.id, name: char.name, count: added });

    const flat = char.swatches
      .filter((s) => s.included)
      .map((s) => ({ rgb: s.rgb, label: s.label }));
    const grads = char.gradients
      .filter((g) => g.included)
      .map((g) => ({ stops: g.stops.map((s) => s.rgb), label: g.label }));

    const innerBb = formatChickenSmoothieBBCode(flat, grads);
    if (innerBb) {
      bbBlocks.push(`[b]=== ${char.name} ===[/b]\n${innerBb}`);
    }
  }

  return {
    colors,
    bbcode: bbBlocks.join("\n\n"),
    summary,
  };
}

/**
 * Filters and sorts saved characters by tag and free-text query
 * (matches character name, tags, notes, swatch labels, and swatch hexes).
 */
export function filterLibraryCharacters(
  characters: readonly SavedCharacter[],
  query: string,
  activeTag: string | null,
): SavedCharacter[] {
  const q = query.trim().toLowerCase();
  const tagKey = activeTag ? activeTag.trim().toLowerCase() : null;

  const filtered = characters.filter((char) => {
    if (tagKey) {
      const hasTag = char.tags.some((t) => t.toLowerCase() === tagKey);
      if (!hasTag) return false;
    }
    if (!q) return true;

    if (char.name.toLowerCase().includes(q)) return true;
    if (char.notes.toLowerCase().includes(q)) return true;
    if (char.tags.some((t) => t.toLowerCase().includes(q))) return true;
    if (
      char.swatches.some(
        (s) =>
          s.hex.toLowerCase().includes(q) ||
          (s.label ? s.label.toLowerCase().includes(q) : false),
      )
    ) {
      return true;
    }
    return false;
  });

  return filtered.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Aggregates all tags across the library sorted by usage count descending, then name ascending.
 */
export function collectAllTags(
  characters: readonly SavedCharacter[],
): Array<{ tag: string; count: number }> {
  const counts = new Map<string, { tag: string; count: number }>();
  for (const char of characters) {
    for (const tag of char.tags) {
      const key = tag.toLowerCase();
      const prev = counts.get(key);
      if (prev) {
        prev.count++;
      } else {
        counts.set(key, { tag, count: 1 });
      }
    }
  }
  return Array.from(counts.values()).sort(
    (a, b) => b.count - a.count || a.tag.localeCompare(b.tag),
  );
}

/**
 * Serializes a character collection to a versioned portable `.piyosuke.json` backup.
 */
export function serializeLibraryBundle(characters: readonly SavedCharacter[]): string {
  const bundle: LibraryExportBundle = {
    version: 1,
    exportedAt: Date.now(),
    characters: [...characters],
  };
  return JSON.stringify(bundle, null, 2);
}

function hydrateRgb(raw: unknown, fallbackHex?: string): RGB | null {
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (
      typeof obj.r === "number" &&
      typeof obj.g === "number" &&
      typeof obj.b === "number" &&
      Number.isFinite(obj.r) &&
      Number.isFinite(obj.g) &&
      Number.isFinite(obj.b)
    ) {
      return { r: clampByte(obj.r), g: clampByte(obj.g), b: clampByte(obj.b) };
    }
  }
  if (fallbackHex) return parseHex(fallbackHex);
  return null;
}

function hydrateSwatch(raw: unknown, idx: number): ExtractedSwatch | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  const hexHint = typeof s.hex === "string" ? s.hex : undefined;
  const rgb = hydrateRgb(s.rgb, hexHint);
  if (!rgb) return null;
  const hex = rgbToHex(rgb);
  const roleStr = typeof s.role === "string" ? s.role : "fill";
  return {
    id: typeof s.id === "string" && s.id.trim() ? s.id.trim() : `swatch-${idx + 1}`,
    rgb,
    hex,
    lab: rgbToOklab(rgb.r, rgb.g, rgb.b),
    pixelCount: typeof s.pixelCount === "number" && Number.isFinite(s.pixelCount) ? Math.max(0, s.pixelCount) : 0,
    coverage: typeof s.coverage === "number" && Number.isFinite(s.coverage) ? Math.max(0, Math.min(1, s.coverage)) : 0,
    role: VALID_ROLES[roleStr] ?? "fill",
    included: typeof s.included === "boolean" ? s.included : true,
    label: typeof s.label === "string" && s.label.trim() ? s.label.trim() : undefined,
  };
}

function hydrateGradient(raw: unknown, idx: number): DetectedGradient | null {
  if (!raw || typeof raw !== "object") return null;
  const g = raw as Record<string, unknown>;
  if (!Array.isArray(g.stops) || g.stops.length < 2) return null;

  const stops = [];
  for (let i = 0; i < g.stops.length; i++) {
    const st = g.stops[i] as Record<string, unknown> | null;
    if (!st || typeof st !== "object") continue;
    const rgb = hydrateRgb(st.rgb, typeof st.hex === "string" ? st.hex : undefined);
    if (!rgb) continue;
    const t =
      typeof st.t === "number" && Number.isFinite(st.t)
        ? Math.max(0, Math.min(1, st.t))
        : i / Math.max(1, g.stops.length - 1);
    stops.push({ t, rgb, hex: rgbToHex(rgb), lab: rgbToOklab(rgb.r, rgb.g, rgb.b) });
  }
  if (stops.length < 2) return null;

  return {
    id: typeof g.id === "string" && g.id.trim() ? g.id.trim() : `grad-${idx + 1}`,
    kind: g.kind === "radial" ? "radial" : "linear",
    angleDeg: typeof g.angleDeg === "number" && Number.isFinite(g.angleDeg) ? g.angleDeg : 90,
    stops,
    interpSpace: g.interpSpace === "oklab" ? "oklab" : "srgb",
    pixelCount: typeof g.pixelCount === "number" && Number.isFinite(g.pixelCount) ? Math.max(0, g.pixelCount) : 0,
    coverage: typeof g.coverage === "number" && Number.isFinite(g.coverage) ? Math.max(0, Math.min(1, g.coverage)) : 0,
    rampSteps: typeof g.rampSteps === "number" && Number.isFinite(g.rampSteps) ? Math.max(0, Math.min(16, Math.round(g.rampSteps))) : 5,
    included: typeof g.included === "boolean" ? g.included : true,
    label: typeof g.label === "string" && g.label.trim() ? g.label.trim() : undefined,
  };
}

/**
 * Parses and validates a `.piyosuke.json` backup file, rehydrating all OKLab fields safely.
 * Throws an Error with a clear message on invalid JSON or unsupported bundle structure.
 */
export function parseLibraryBundle(rawJson: string): SavedCharacter[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("File is not valid JSON");
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error("Backup file must be a JSON object");
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1 || !Array.isArray(obj.characters)) {
    throw new Error("Unsupported Piyosuke backup format (expected version 1 with characters array)");
  }

  const out: SavedCharacter[] = [];
  const now = Date.now();

  for (let i = 0; i < obj.characters.length; i++) {
    const raw = obj.characters[i];
    if (!raw || typeof raw !== "object") continue;
    const c = raw as Record<string, unknown>;
    const name = typeof c.name === "string" && c.name.trim() ? c.name.trim() : `Character ${i + 1}`;
    const id = typeof c.id === "string" && c.id.trim() ? c.id.trim() : `char-${now}-${i}`;

    const swatches: ExtractedSwatch[] = [];
    if (Array.isArray(c.swatches)) {
      for (let si = 0; si < c.swatches.length; si++) {
        const sw = hydrateSwatch(c.swatches[si], si);
        if (sw) swatches.push(sw);
      }
    }

    const gradients: DetectedGradient[] = [];
    if (Array.isArray(c.gradients)) {
      for (let gi = 0; gi < c.gradients.length; gi++) {
        const g = hydrateGradient(c.gradients[gi], gi);
        if (g) gradients.push(g);
      }
    }

    const thumb =
      typeof c.thumbnailDataUrl === "string" && c.thumbnailDataUrl.startsWith("data:image/")
        ? c.thumbnailDataUrl
        : undefined;

    out.push({
      id,
      name,
      tags: Array.isArray(c.tags) ? normalizeTags(c.tags.map(String)) : [],
      notes: typeof c.notes === "string" ? c.notes : "",
      sourceUrl: typeof c.sourceUrl === "string" && c.sourceUrl.trim() ? c.sourceUrl.trim() : undefined,
      artKey: typeof c.artKey === "string" && /^[0-9a-fA-F]{16,64}$/.test(c.artKey.trim())
        ? c.artKey.trim().toUpperCase()
        : undefined,
      thumbnailDataUrl: thumb,
      swatches,
      gradients,
      mergeTolerance:
        typeof c.mergeTolerance === "number" && Number.isFinite(c.mergeTolerance)
          ? Math.max(0.008, Math.min(0.06, c.mergeTolerance))
          : 0.022,
      createdAt: typeof c.createdAt === "number" && Number.isFinite(c.createdAt) ? c.createdAt : now,
      updatedAt: typeof c.updatedAt === "number" && Number.isFinite(c.updatedAt) ? c.updatedAt : now,
    });
  }

  return out;
}

/**
 * Non-destructively merges imported characters into an existing library by ID:
 * - New IDs are added
 * - Colliding IDs update only when the incoming entry has a newer or equal `updatedAt`
 */
export function mergeLibraryCharacters(
  existing: readonly SavedCharacter[],
  incoming: readonly SavedCharacter[],
): { merged: SavedCharacter[]; added: number; updated: number } {
  const byId = new Map<string, SavedCharacter>();
  for (const c of existing) {
    byId.set(c.id, c);
  }

  let added = 0;
  let updated = 0;
  for (const c of incoming) {
    const prev = byId.get(c.id);
    if (!prev) {
      byId.set(c.id, c);
      added++;
    } else if (c.updatedAt >= prev.updatedAt) {
      byId.set(c.id, c);
      updated++;
    }
  }

  const merged = Array.from(byId.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  return { merged, added, updated };
}

/**
 * Extracts all unique valid image URLs from a multi-line paste of Chicken Smoothie
 * `[url=...][img]...[/img][/url]` BBCode snippets or newline-separated image URLs.
 */
export function extractBatchImageUrls(rawText: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();

  const pushCandidate = (candidate: string) => {
    const parsed = parseImageInputUrl(candidate);
    if (!parsed) return;
    if (seen.has(parsed.url)) return;
    seen.add(parsed.url);
    urls.push(parsed.url);
  };

  // First extract every [img]...[/img] block across the whole text (multiple BBCodes may sit on one line)
  const bbRe = /\[img\]([\s\S]*?)\[\/img\]/gi;
  let match: RegExpExecArray | null;
  let foundBb = false;
  while ((match = bbRe.exec(rawText)) !== null) {
    foundBb = true;
    if (match[1]) pushCandidate(match[1]);
  }

  // Also scan individual tokens/lines for bare http(s) URLs not already captured inside [img]
  const stripped = foundBb ? rawText.replace(/\[url=[^\]]*\]|\[\/url\]|\[img\][\s\S]*?\[\/img\]/gi, "\n") : rawText;
  for (const line of stripped.split(/[\r\n\s]+/)) {
    if (!line) continue;
    pushCandidate(line);
  }

  return urls;
}
