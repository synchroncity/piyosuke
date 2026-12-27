import { describe, expect, test } from "bun:test";
import { writeAcoV1, readAco } from "../src/core/aco.ts";
import { extractPaletteAndGradients, type DetectedGradient, type ExtractedSwatch } from "../src/core/extract.ts";
import {
  buildMultiCharacterAcoPack,
  collectAllTags,
  collectCharacterAcoColors,
  extractBatchImageUrls,
  filterLibraryCharacters,
  mergeLibraryCharacters,
  normalizeTags,
  parseLibraryBundle,
  serializeLibraryBundle,
  type SavedCharacter,
} from "../src/core/library.ts";
import { rgbToHex, rgbToOklab } from "../src/core/oklab.ts";
import { computePaletteCardLayout } from "../src/core/paletteCard.ts";

function makeSwatch(
  hex: string,
  r: number,
  g: number,
  b: number,
  opts: Partial<ExtractedSwatch> = {},
): ExtractedSwatch {
  return {
    id: opts.id ?? `sw-${hex}`,
    rgb: { r, g, b },
    hex,
    lab: rgbToOklab(r, g, b),
    pixelCount: opts.pixelCount ?? 100,
    coverage: opts.coverage ?? 0.2,
    role: opts.role ?? "fill",
    included: opts.included ?? true,
    label: opts.label,
  };
}

function makeGrad(
  id: string,
  included = true,
  rampSteps = 3,
): DetectedGradient {
  const s0 = { r: 240, g: 100, b: 80 };
  const s1 = { r: 60, g: 40, b: 140 };
  return {
    id,
    kind: "linear",
    angleDeg: 90,
    stops: [
      { t: 0, rgb: s0, hex: rgbToHex(s0), lab: rgbToOklab(s0.r, s0.g, s0.b) },
      { t: 1, rgb: s1, hex: rgbToHex(s1), lab: rgbToOklab(s1.r, s1.g, s1.b) },
    ],
    interpSpace: "srgb",
    pixelCount: 400,
    coverage: 0.3,
    rampSteps,
    included,
    label: "Sunset wing",
  };
}

function makeChar(overrides: Partial<SavedCharacter>): SavedCharacter {
  return {
    id: overrides.id ?? "char-1",
    name: overrides.name ?? "Luna",
    tags: overrides.tags ?? ["Main OCs", "Wolf"],
    notes: overrides.notes ?? "Multiply 30% shading",
    sourceUrl: overrides.sourceUrl,
    thumbnailDataUrl: overrides.thumbnailDataUrl,
    swatches: overrides.swatches ?? [
      makeSwatch("#E85D3F", 0xe8, 0x5d, 0x3f, { label: "Base fur" }),
      makeSwatch("#1D7A72", 0x1d, 0x7a, 0x72, { label: "Eyes" }),
      makeSwatch("#FFFFFF", 0xff, 0xff, 0xff, { role: "background", included: false }),
    ],
    gradients: overrides.gradients ?? [],
    mergeTolerance: overrides.mergeTolerance ?? 0.022,
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 2000,
  };
}

describe("Extract ROI Crop — isolate one character from a litter / ref sheet", () => {
  test("extractPaletteAndGradients with roi extracts only colors inside the cropped region", () => {
    const w = 160;
    const h = 80;
    const rgba = new Uint8ClampedArray(w * h * 4);

    // Left half (pup 1): warm orange + dark brown on white border
    // Right half (pup 2): vivid cyan + magenta on white border
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = (y * w + x) * 4;
        let r = 255, g = 255, b = 255;
        if (x >= 10 && x < 70 && y >= 10 && y < 70) {
          if (y < 40) { r = 232; g = 93; b = 63; } // #E85D3F
          else { r = 64; g = 34; b = 28; } // #40221C
        } else if (x >= 90 && x < 150 && y >= 10 && y < 70) {
          if (y < 40) { r = 34; g = 198; b = 224; } // #22C6E0
          else { r = 214; g = 48; b = 152; } // #D63098
        }
        rgba[p] = r;
        rgba[p + 1] = g;
        rgba[p + 2] = b;
        rgba[p + 3] = 255;
      }
    }

    const full = extractPaletteAndGradients(rgba, w, h);
    const fullHexes = full.swatches.filter((s) => s.included).map((s) => s.hex);
    expect(fullHexes).toContain("#E85D3F");
    expect(fullHexes).toContain("#22C6E0");

    // Crop strictly around right pup (x=80..160) -> must exclude left pup's orange & brown!
    const rightOnly = extractPaletteAndGradients(rgba, w, h, {
      roi: { x: 80, y: 0, width: 80, height: 80 },
    });
    const rightHexes = rightOnly.swatches.filter((s) => s.included).map((s) => s.hex);
    expect(rightHexes).toContain("#22C6E0");
    expect(rightHexes).toContain("#D63098");
    expect(rightHexes).not.toContain("#E85D3F");
    expect(rightHexes).not.toContain("#40221C");

    // Pixels outside ROI must stay unassigned (-1) so highlight masks align 1:1
    expect(rightOnly.pixelOwner[20 * w + 20]).toBe(-1);
    expect(rightOnly.pixelOwner[20 * w + 110]).toBeGreaterThanOrEqual(0);
  });
});

describe("Character Library — tags, search, multi-char .aco pack, backup & batch URLs", () => {
  test("normalizeTags trims, collapses spaces, and deduplicates case-insensitively", () => {
    expect(normalizeTags(" Main OCs , wolf, main ocs , Adopt   Shop , , ")).toEqual([
      "Main OCs",
      "wolf",
      "Adopt Shop",
    ]);
  });

  test("collectCharacterAcoColors excludes disabled swatches/gradients and deduplicates within character", () => {
    const char = makeChar({
      swatches: [
        makeSwatch("#E85D3F", 0xe8, 0x5d, 0x3f),
        makeSwatch("#E85D3F", 0xe8, 0x5d, 0x3f, { id: "dup" }),
        makeSwatch("#000000", 0, 0, 0, { included: false }),
      ],
      gradients: [makeGrad("g1", true, 3), makeGrad("g2", false, 5)],
    });
    const colors = collectCharacterAcoColors(char);
    const hexes = colors.map(rgbToHex);
    expect(hexes.length).toBe(4); // 1 unique flat + 3 gradient ramp steps
    expect(hexes).not.toContain("#000000");
  });

  test("buildMultiCharacterAcoPack combines characters into one valid ChickenPaint .aco and grouped BBCode", () => {
    const c1 = makeChar({ id: "c1", name: "Luna" });
    const c2 = makeChar({
      id: "c2",
      name: "Sol",
      swatches: [
        makeSwatch("#E85D3F", 0xe8, 0x5d, 0x3f, { label: "Shared accent" }),
        makeSwatch("#F1BF2D", 0xf1, 0xbf, 0x2d, { label: "Gold mane" }),
      ],
    });

    const packKeepBlocks = buildMultiCharacterAcoPack([c1, c2], false);
    expect(packKeepBlocks.colors.length).toBe(4); // 2 from Luna + 2 from Sol
    expect(packKeepBlocks.summary).toEqual([
      { id: "c1", name: "Luna", count: 2 },
      { id: "c2", name: "Sol", count: 2 },
    ]);
    expect(packKeepBlocks.bbcode).toContain("[b]=== Luna ===[/b]");
    expect(packKeepBlocks.bbcode).toContain("[b]=== Sol ===[/b]");
    expect(packKeepBlocks.bbcode).toContain("#F1BF2D (Gold mane)");

    // Round-trip through real ChickenPaint v1 .aco binary writer/reader
    const decoded = readAco(writeAcoV1(packKeepBlocks.colors));
    expect(decoded.map(rgbToHex)).toEqual(["#E85D3F", "#1D7A72", "#E85D3F", "#F1BF2D"]);

    // With cross-character dedupe enabled, shared #E85D3F appears once
    const packDeduped = buildMultiCharacterAcoPack([c1, c2], true);
    expect(packDeduped.colors.map(rgbToHex)).toEqual(["#E85D3F", "#1D7A72", "#F1BF2D"]);
  });

  test("filterLibraryCharacters and collectAllTags match name, tags, notes, swatch labels, and hexes", () => {
    const c1 = makeChar({ id: "c1", name: "Luna", tags: ["Main OCs", "Wolf"], updatedAt: 100 });
    const c2 = makeChar({
      id: "c2",
      name: "Mochi",
      tags: ["Adopt Shop", "Cat"],
      notes: "Pastel cream tabby",
      swatches: [makeSwatch("#F6D5A0", 0xf6, 0xd5, 0xa0, { label: "Cream ear" })],
      updatedAt: 300,
    });
    const c3 = makeChar({ id: "c3", name: "Aether", tags: ["Main OCs", "Dragon"], updatedAt: 200 });

    const all = [c1, c2, c3];
    // Sorted by updatedAt descending
    expect(filterLibraryCharacters(all, "", null).map((c) => c.id)).toEqual(["c2", "c3", "c1"]);
    // Filter by tag (case-insensitive)
    expect(filterLibraryCharacters(all, "", "main ocs").map((c) => c.id)).toEqual(["c3", "c1"]);
    // Search by swatch label
    expect(filterLibraryCharacters(all, "cream ear", null).map((c) => c.id)).toEqual(["c2"]);
    // Search by hex (with or without #)
    expect(filterLibraryCharacters(all, "#F6D5A0", null).map((c) => c.id)).toEqual(["c2"]);
    expect(filterLibraryCharacters(all, "f6d5a0", null).map((c) => c.id)).toEqual(["c2"]);
    // Search by notes
    expect(filterLibraryCharacters(all, "tabby", null).map((c) => c.id)).toEqual(["c2"]);

    expect(collectAllTags(all)).toEqual([
      { tag: "Main OCs", count: 2 },
      { tag: "Adopt Shop", count: 1 },
      { tag: "Cat", count: 1 },
      { tag: "Dragon", count: 1 },
      { tag: "Wolf", count: 1 },
    ]);
  });

  test("serializeLibraryBundle, parseLibraryBundle, and mergeLibraryCharacters round-trip and merge non-destructively", () => {
    const c1 = makeChar({ id: "c1", name: "Luna v1", updatedAt: 1000, gradients: [makeGrad("g1")] });
    const c2 = makeChar({ id: "c2", name: "Sol", updatedAt: 1500 });

    const json = serializeLibraryBundle([c1, c2]);
    const restored = parseLibraryBundle(json);
    expect(restored.length).toBe(2);
    expect(restored[0]!.name).toBe("Luna v1");
    expect(restored[0]!.gradients.length).toBe(1);
    expect(restored[0]!.swatches[0]!.lab.L).toBeGreaterThan(0);

    // Reject corrupt JSON or wrong version
    expect(() => parseLibraryBundle("{not json")).toThrow();
    expect(() => parseLibraryBundle(JSON.stringify({ version: 99, characters: [] }))).toThrow();

    // Non-destructive merge: keeps local newer c1, adds incoming c3, updates older c2
    const local = [
      makeChar({ id: "c1", name: "Luna LOCAL NEWER", updatedAt: 5000 }),
      makeChar({ id: "c2", name: "Sol OLD", updatedAt: 1000 }),
    ];
    const incoming = [
      makeChar({ id: "c1", name: "Luna STALE", updatedAt: 2000 }),
      makeChar({ id: "c2", name: "Sol UPDATED", updatedAt: 3000 }),
      makeChar({ id: "c3", name: "New Character", updatedAt: 4000 }),
    ];
    const merged = mergeLibraryCharacters(local, incoming);
    expect(merged.added).toBe(1);
    expect(merged.updated).toBe(1);
    expect(merged.merged.map((c) => [c.id, c.name])).toEqual([
      ["c1", "Luna LOCAL NEWER"],
      ["c3", "New Character"],
      ["c2", "Sol UPDATED"],
    ]);
  });

  test("extractBatchImageUrls pulls multiple CS [img] BBCodes and bare URLs while ignoring [url] wrapper links", () => {
    const bulk = `
      [url=https://www.chickensmoothie.com/pet/111.html][img]http://www.chickensmoothie.com/pet/111.jpg[/img][/url]
      [url=https://www.chickensmoothie.com/Forum/viewtopic.php?t=2]
        [img]https://www.chickensmoothie.com/oekaki/image/image.php?id=222&format=png[/img]
      [/url]
      [img]https://www.chickensmoothie.com/pet/111.jpg[/img]
      https://static.chickensmoothie.com/art/333.png
      javascript:alert(1)
    `;
    expect(extractBatchImageUrls(bulk)).toEqual([
      "https://www.chickensmoothie.com/pet/111.jpg",
      "https://www.chickensmoothie.com/oekaki/image/image.php?id=222&format=png",
      "https://static.chickensmoothie.com/art/333.png",
    ]);
  });
});

describe("Palette Card PNG layout geometry", () => {
  test("computePaletteCardLayout adapts columns for preview vs no-preview and expands height for gradients", () => {
    const swatches = Array.from({ length: 10 }, (_, i) =>
      makeSwatch(`#1122${String(10 + i).padStart(2, "0")}`, 0x11, 0x22, 10 + i),
    );
    const withPreview = computePaletteCardLayout({
      title: "Luna",
      tags: ["Main OCs"],
      swatches,
      gradients: [],
      theme: "dark",
      hasPreview: true,
    });
    expect(withPreview.previewRect).not.toBeNull();
    expect(withPreview.swatchCols).toBe(4);
    expect(withPreview.swatchRows).toBe(3);

    const noPreview = computePaletteCardLayout({
      title: "Luna",
      tags: [],
      swatches,
      gradients: [],
      theme: "light",
      hasPreview: false,
    });
    expect(noPreview.previewRect).toBeNull();
    expect(noPreview.swatchCols).toBe(6);
    expect(noPreview.swatchRows).toBe(2);

    const withGrads = computePaletteCardLayout({
      title: "Luna",
      tags: ["Main OCs"],
      swatches,
      gradients: [makeGrad("g1"), makeGrad("g2")],
      theme: "dark",
      hasPreview: true,
    });
    expect(withGrads.height).toBeGreaterThan(withPreview.height);
  });
});
