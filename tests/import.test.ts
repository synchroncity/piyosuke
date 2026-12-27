import { describe, expect, test } from "bun:test";
import {
  DEFAULT_RELAY_URL,
  buildCsGroupPageRelayUrl,
  buildCsTopicRelayUrl,
  buildRelayFetchUrl,
  isAllowedCsHost,
  normalizeRelayUrl,
  parseCsCollectionInput,
  parseImageInputUrl,
  resolveEffectiveRelayUrl,
} from "../src/core/csUrl.ts";
import { parseCsTopicHtml } from "../worker/src/csTopic.ts";
import {
  buildCsCollectionBookmarklet,
  decodeCsPetsHandoff,
  encodeCsPetsHandoff,
  parseCsPetsFromTextOrHtml,
} from "../src/core/csCollection.ts";
import { decodeHtmlEntities, parseCsCollectionHtml, type CsGroupPageResult } from "../worker/src/csCollection.ts";
import {
  decodeBase64Image,
  detectImageMimeFromBytes,
  parseInboundHandoff,
} from "../src/core/handoff.ts";
import worker from "../worker/src/index.ts";
import {
  WORKER_MAX_IMAGE_BYTES,
  isAllowedCsHost as workerIsAllowedCsHost,
  isAllowedImageContentType,
  resolveAllowedOrigin,
  validateTargetUrl,
} from "../worker/src/policy.ts";

// Minimal valid 1x1 PNG header + body bytes for magic-byte & base64 tests
const SAMPLE_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

describe("csUrl — Chicken Smoothie URL & BBCode parsing", () => {
  test("isAllowedCsHost strictly matches chickensmoothie.com and subdomains", () => {
    expect(isAllowedCsHost("chickensmoothie.com")).toBe(true);
    expect(isAllowedCsHost("www.chickensmoothie.com")).toBe(true);
    expect(isAllowedCsHost("STATIC.ChickenSmoothie.com.")).toBe(true);

    expect(isAllowedCsHost("evil-chickensmoothie.com")).toBe(false);
    expect(isAllowedCsHost("chickensmoothie.com.evil.com")).toBe(false);
    expect(isAllowedCsHost("example.com")).toBe(false);
    expect(isAllowedCsHost("")).toBe(false);
    expect(isAllowedCsHost("www..chickensmoothie.com")).toBe(false);
  });

  test("parseImageInputUrl extracts BBCode [img] URLs, upgrades CS http -> https, and derives names", () => {
    const bbcode =
      "[url=https://www.chickensmoothie.com/Forum/viewtopic.php?t=123][img]http://www.chickensmoothie.com/oekaki/image/image.php?id=98765&size=large&format=png&rev=2[/img][/url]";
    const parsed = parseImageInputUrl(bbcode);
    expect(parsed).not.toBeNull();
    expect(parsed!.url).toBe(
      "https://www.chickensmoothie.com/oekaki/image/image.php?id=98765&size=large&format=png&rev=2",
    );
    expect(parsed!.isCsHost).toBe(true);
    expect(parsed!.suggestedName).toBe("oekaki-98765.png");

    const pet = parseImageInputUrl("<https://www.chickensmoothie.com/pet/44123.jpg>");
    expect(pet).not.toBeNull();
    expect(pet!.isCsHost).toBe(true);
    expect(pet!.suggestedName).toBe("44123.jpg");

    const external = parseImageInputUrl("https://images.example.org/ref.webp");
    expect(external).not.toBeNull();
    expect(external!.isCsHost).toBe(false);
    expect(external!.suggestedName).toBe("ref.webp");
  });

  test("parseImageInputUrl rejects non-http protocols and embedded credentials", () => {
    expect(parseImageInputUrl("javascript:alert(1)")).toBeNull();
    expect(parseImageInputUrl("data:image/png;base64,iVBORw0KGgo=")).toBeNull();
    expect(parseImageInputUrl("https://user:pass@www.chickensmoothie.com/pet/1.png")).toBeNull();
    expect(parseImageInputUrl("   ")).toBeNull();
  });

  test("normalizeRelayUrl and buildRelayFetchUrl enforce https or localhost", () => {
    expect(normalizeRelayUrl("https://piyosuke-cs-relay.zac.workers.dev///")).toBe(
      "https://piyosuke-cs-relay.zac.workers.dev",
    );
    expect(normalizeRelayUrl("http://localhost:8787/")).toBe("http://localhost:8787");
    expect(normalizeRelayUrl("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    expect(normalizeRelayUrl("http://evil.example.com")).toBeNull();
    expect(normalizeRelayUrl("https://u:p@relay.workers.dev")).toBeNull();

    const built = buildRelayFetchUrl(
      "https://piyosuke-cs-relay.zac.workers.dev/",
      "http://www.chickensmoothie.com/pet/10.png",
    );
    expect(built).toBe(
      "https://piyosuke-cs-relay.zac.workers.dev/?url=https%3A%2F%2Fwww.chickensmoothie.com%2Fpet%2F10.png",
    );

    expect(resolveEffectiveRelayUrl(null)).toBe(DEFAULT_RELAY_URL);
    expect(resolveEffectiveRelayUrl("")).toBe(DEFAULT_RELAY_URL);
    expect(resolveEffectiveRelayUrl("none")).toBeNull();
    expect(resolveEffectiveRelayUrl("https://custom.workers.dev/")).toBe("https://custom.workers.dev");
  });
});

describe("handoff — iOS Shortcut & deep-link parsing", () => {
  test("detectImageMimeFromBytes validates raster magic bytes and rejects SVG/HTML", () => {
    expect(detectImageMimeFromBytes(SAMPLE_PNG_BYTES)).toBe("image/png");
    expect(detectImageMimeFromBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(detectImageMimeFromBytes(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toBe("image/gif");
    expect(
      detectImageMimeFromBytes(
        new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]),
      ),
    ).toBe("image/webp");
    expect(detectImageMimeFromBytes(new TextEncoder().encode("<svg onload=alert(1)>"))).toBeNull();
    expect(detectImageMimeFromBytes(new TextEncoder().encode("<html>login</html>"))).toBeNull();
  });

  test("decodeBase64Image handles raw, URL-safe, and data-URI base64 while rejecting spoofed headers", () => {
    const stdB64 = toBase64(SAMPLE_PNG_BYTES);
    const urlSafeB64 = stdB64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

    const d1 = decodeBase64Image(stdB64);
    expect(d1?.mime).toBe("image/png");
    expect(Array.from(d1!.bytes)).toEqual(Array.from(SAMPLE_PNG_BYTES));

    const d2 = decodeBase64Image(urlSafeB64);
    expect(d2?.mime).toBe("image/png");
    expect(Array.from(d2!.bytes)).toEqual(Array.from(SAMPLE_PNG_BYTES));

    const d3 = decodeBase64Image(`data:image/png;base64,${stdB64}`);
    expect(d3?.mime).toBe("image/png");

    // Spoofed PNG data URI wrapping an SVG payload must be rejected
    const fakeSvg = btoa("<svg xmlns='http://www.w3.org/2000/svg'></svg>");
    expect(decodeBase64Image(`data:image/png;base64,${fakeSvg}`)).toBeNull();
  });

  test("parseInboundHandoff parses #img (recovering '+' from spaces), #url, ?from=shortcut, and ?relay", () => {
    // '+' in raw unencoded hash gets decoded to ' ' by URLSearchParams; verify recovery
    // 0x3e at byte index 8 (third byte of triplet) produces 6-bit value 62 ('+') in standard base64
    const stdB64 = toBase64(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x3e, 0x00, 0x00]));
    expect(stdB64).toContain("+");
    const hImg = parseInboundHandoff("", `#img=${stdB64}&name=wolf-ref&mode=compare`);
    expect(hImg).not.toBeNull();
    if (!hImg || hImg.kind !== "image") throw new Error("Expected image handoff");
    expect(hImg.rawBase64).toBe(stdB64);
    expect(hImg.name).toBe("wolf-ref");
    expect(hImg.mode).toBe("compare");
    expect(decodeBase64Image(hImg.rawBase64)?.mime).toBe("image/png");

    const hUrl = parseInboundHandoff(
      "?relay=https%3A%2F%2Frelay.workers.dev",
      "#url=https%3A%2F%2Fwww.chickensmoothie.com%2Fpet%2F1.png",
    );
    expect(hUrl).toEqual({
      kind: "url",
      rawUrl: "https://www.chickensmoothie.com/pet/1.png",
      mode: null,
      relay: "https://relay.workers.dev",
    });

    const hClip = parseInboundHandoff("?from=shortcut&mode=extract", "");
    expect(hClip).toEqual({
      kind: "clipboard",
      mode: "extract",
      relay: null,
    });

    const hCfg = parseInboundHandoff("?relay=https%3A%2F%2Frelay.workers.dev%2F", "");
    expect(hCfg).toEqual({
      kind: "config",
      relay: "https://relay.workers.dev",
    });

    // Disallowed insecure relay URL must be ignored
    expect(parseInboundHandoff("?relay=http%3A%2F%2Fevil.com", "")).toBeNull();
  });
});

describe("worker — Cloudflare CORS relay security policy & fetch handler", () => {
  test("validateTargetUrl strictly allows HTTPS default-port chickensmoothie.com hosts", () => {
    expect(workerIsAllowedCsHost("www.chickensmoothie.com")).toBe(true);
    expect(workerIsAllowedCsHost("notchickensmoothie.com")).toBe(false);

    const ok = validateTargetUrl("https://www.chickensmoothie.com/oekaki/image/image.php?id=55");
    expect(ok.ok).toBe(true);

    expect(validateTargetUrl("http://www.chickensmoothie.com/pet/1.png").ok).toBe(false);
    const upgraded = validateTargetUrl("http://www.chickensmoothie.com/oekaki/image/image.php?id=1", true);
    expect(upgraded.ok).toBe(true);
    if (upgraded.ok) expect(upgraded.url.protocol).toBe("https:");
    expect(validateTargetUrl("http://evil.example/pet/1.png", true).ok).toBe(false);
    expect(validateTargetUrl("http://www.chickensmoothie.com:8080/pet/1.png", true).ok).toBe(false);
    expect(validateTargetUrl("https://www.chickensmoothie.com:8443/pet/1.png").ok).toBe(false);
    expect(validateTargetUrl("https://u:p@www.chickensmoothie.com/pet/1.png").ok).toBe(false);
    const badHost = validateTargetUrl("https://evil.example/pet/1.png");
    expect(badHost.ok).toBe(false);
    if (!badHost.ok) expect(badHost.status).toBe(403);
  });

  test("resolveAllowedOrigin restricts to configured origins and localhost wildcard", () => {
    const cfg = "https://synchroncity.github.io,http://localhost:*,http://127.0.0.1:*";
    expect(resolveAllowedOrigin("https://synchroncity.github.io", cfg)).toBe("https://synchroncity.github.io");
    expect(resolveAllowedOrigin("http://localhost:5173", cfg)).toBe("http://localhost:5173");
    expect(resolveAllowedOrigin("http://127.0.0.1:4123", cfg)).toBe("http://127.0.0.1:4123");
    expect(resolveAllowedOrigin("https://synchroncity.github.io.evil.com", cfg)).toBeNull();
    expect(resolveAllowedOrigin("https://evil.com", cfg)).toBeNull();
  });

  test("isAllowedImageContentType allows raster images and rejects SVG/HTML", () => {
    expect(isAllowedImageContentType("image/png")).toBe(true);
    expect(isAllowedImageContentType("image/jpeg; charset=binary")).toBe(true);
    expect(isAllowedImageContentType("image/webp")).toBe(true);
    expect(isAllowedImageContentType("image/gif")).toBe(true);
    expect(isAllowedImageContentType("image/svg+xml")).toBe(false);
    expect(isAllowedImageContentType("text/html; charset=utf-8")).toBe(false);
    expect(isAllowedImageContentType(null)).toBe(false);
  });

  test("worker.fetch enforces origin, redirect host validation, raster MIME, and size cap", async () => {
    const origFetch = globalThis.fetch;
    try {
      // 1. Disallowed origin -> 403
      const rBadOrigin = await worker.fetch(
        new Request("https://relay.workers.dev/?url=https%3A%2F%2Fwww.chickensmoothie.com%2Fpet%2F1.png", {
          headers: { Origin: "https://attacker.example" },
        }),
        {},
      );
      expect(rBadOrigin.status).toBe(403);

      // 2. OPTIONS preflight for allowed origin -> 204
      const rPreflight = await worker.fetch(
        new Request("https://relay.workers.dev/?url=https%3A%2F%2Fwww.chickensmoothie.com%2Fpet%2F1.png", {
          method: "OPTIONS",
          headers: { Origin: "https://synchroncity.github.io" },
        }),
        {},
      );
      expect(rPreflight.status).toBe(204);
      expect(rPreflight.headers.get("Access-Control-Allow-Origin")).toBe("https://synchroncity.github.io");

      // 3. Redirect to disallowed external host -> 403 (SSRF / open-redirect guard)
      globalThis.fetch = (async () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example/secret.png" },
        })) as unknown as typeof fetch;

      const rBadRedirect = await worker.fetch(
        new Request("https://relay.workers.dev/?url=https%3A%2F%2Fwww.chickensmoothie.com%2Fpet%2F1.png", {
          headers: { Origin: "https://synchroncity.github.io" },
        }),
        {},
      );
      expect(rBadRedirect.status).toBe(403);

      // 4. Redirect within chickensmoothie.com (including CS's http:// 302) -> upgrades to https & returns image
      let callCount = 0;
      globalThis.fetch = (async (input: string | URL | Request) => {
        callCount++;
        const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (callCount === 1) {
          expect(u).toBe("https://www.chickensmoothie.com/pet/1.png");
          return new Response(null, {
            status: 302,
            headers: { Location: "http://static.chickensmoothie.com/pet/1.png" },
          });
        }
        expect(u).toBe("https://static.chickensmoothie.com/pet/1.png");
        return new Response(SAMPLE_PNG_BYTES, {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }) as unknown as typeof fetch;

      const rOk = await worker.fetch(
        new Request("https://relay.workers.dev/?url=https%3A%2F%2Fwww.chickensmoothie.com%2Fpet%2F1.png", {
          headers: { Origin: "https://synchroncity.github.io" },
        }),
        {},
      );
      expect(rOk.status).toBe(200);
      expect(rOk.headers.get("Access-Control-Allow-Origin")).toBe("https://synchroncity.github.io");
      expect(rOk.headers.get("X-Content-Type-Options")).toBe("nosniff");
      const outBytes = new Uint8Array(await rOk.arrayBuffer());
      expect(Array.from(outBytes)).toEqual(Array.from(SAMPLE_PNG_BYTES));

      // 5. Upstream returns HTML login page -> 415
      globalThis.fetch = (async () =>
        new Response("<html>Login</html>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        })) as unknown as typeof fetch;

      const rHtml = await worker.fetch(
        new Request("https://relay.workers.dev/?url=https%3A%2F%2Fwww.chickensmoothie.com%2Foekaki%2F1", {
          headers: { Origin: "https://synchroncity.github.io" },
        }),
        {},
      );
      expect(rHtml.status).toBe(415);

      // 6. Upstream advertises Content-Length > 15 MiB -> 413
      globalThis.fetch = (async () =>
        new Response(null, {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            "Content-Length": String(WORKER_MAX_IMAGE_BYTES + 1),
          },
        })) as unknown as typeof fetch;

      const rTooBig = await worker.fetch(
        new Request("https://relay.workers.dev/?url=https%3A%2F%2Fwww.chickensmoothie.com%2Fpet%2Fhuge.png", {
          headers: { Origin: "https://synchroncity.github.io" },
        }),
        {},
      );
      expect(rTooBig.status).toBe(413);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

const SAMPLE_CS_VIEWGROUP_HTML = `<!doctype html>
<html>
<head><title>***DREAM DESIGNS*** - NobleChinchi's pets - Chicken Smoothie</title></head>
<body>
  <h2>NobleChinchi's pets</h2>
  <select name="groupid">
    <option value="">Pets without a group (144 pets)</option>
    <option value="8314882">**** My Love &amp; I **** (16 pets)</option>
    <option value="6459341" selected="selected">***DREAM DESIGNS*** (74 pets)</option>
    <option value="6456142">1 - Common/UnCommon (15,046 pets)</option>
    <option value="6585456">*-------* (0 pets)</option>
  </select>
  <dl class="pet" data-id="519238529" id="p519238529">
    <dt><a href="/viewpet.php?id=519238529"><img src="https://static.chickensmoothie.com/pic.php?k=f99b15e080b0a20e0ef3cc7327547763&amp;bg=e6ebf2" alt="Pet" /></a></dt>
    <dd class="pet-name-row"><label><span class="pet-name" dir="ltr">Kailash &amp; Co</span></label></dd>
    <dd class="pet-date-row"><span class="pet-date"><span class="pet-adoption-date">2026-06-30</span></span></dd>
  </dl>
  <dl class="pet" data-id="519238530" id="p519238530">
    <dt><a href="/viewpet.php?id=519238530"><img src="https://static.chickensmoothie.com/pic.php?k=F99B15E080B0A20E0EF3CC7327547763&bg=e6ebf2" alt="Pet" /></a></dt>
    <dd class="pet-date-row"><span class="pet-date"><span class="pet-adoption-date">2026-06-30</span></span></dd>
  </dl>
  <div class="pagination">
    Pages: &lt; Prev 1 <a href="/accounts/viewgroup.php?userid=1840&amp;groupid=6459341&amp;pageStart=20">2</a>
    <a href="/accounts/viewgroup.php?userid=1840&amp;groupid=6459341&amp;pageStart=20">Next &gt;</a>
  </div>
</body>
</html>`;

describe("Chicken Smoothie pet collection importer", () => {
  test("parseCsCollectionInput accepts User IDs, viewgroup URLs, profile URLs, and wishlist URLs", () => {
    expect(parseCsCollectionInput("1840")).toEqual({ userid: "1840" });
    expect(
      parseCsCollectionInput("https://www.chickensmoothie.com/accounts/viewgroup.php?userid=1840"),
    ).toEqual({ userid: "1840" });
    expect(
      parseCsCollectionInput("https://www.chickensmoothie.com/accounts/viewgroup.php?groupid=6459341&userid=1840"),
    ).toEqual({ userid: "1840", groupid: "6459341" });
    expect(
      parseCsCollectionInput("https://www.chickensmoothie.com/Forum/memberlist.php?mode=viewprofile&u=1840"),
    ).toEqual({ userid: "1840" });
    expect(
      parseCsCollectionInput("https://www.chickensmoothie.com/items/collection/1840"),
    ).toEqual({ userid: "1840" });
    expect(
      parseCsCollectionInput("https://www.chickensmoothie.com/archive/wishlist/1840/"),
    ).toEqual({ userid: "1840" });
    expect(
      parseCsCollectionInput("[url=https://www.chickensmoothie.com/accounts/viewgroup.php?userid=42]My Pets[/url]"),
    ).toEqual({ userid: "42" });

    // Reject invalid / non-CS inputs
    expect(parseCsCollectionInput("")).toBeNull();
    expect(parseCsCollectionInput("not-a-user")).toBeNull();
    expect(parseCsCollectionInput("https://evil.example/accounts/viewgroup.php?userid=1840")).toBeNull();
    expect(parseCsCollectionInput("https://www.chickensmoothie.com/accounts/viewgroup.php?userid=abc")).toBeNull();
  });

  test("buildCsGroupPageRelayUrl builds validated /cs/group-page URLs and clamps pageSize", () => {
    expect(
      buildCsGroupPageRelayUrl(DEFAULT_RELAY_URL, { userid: "1840", groupid: "6459341", pageStart: 100, pageSize: 500 }),
    ).toBe(`${DEFAULT_RELAY_URL}/cs/group-page?userid=1840&groupid=6459341&pageStart=100&pageSize=100`);

    expect(buildCsGroupPageRelayUrl(DEFAULT_RELAY_URL, { userid: "1840" })).toBe(
      `${DEFAULT_RELAY_URL}/cs/group-page?userid=1840`,
    );

    expect(buildCsGroupPageRelayUrl(DEFAULT_RELAY_URL, { userid: "bad" })).toBeNull();
    expect(buildCsGroupPageRelayUrl(DEFAULT_RELAY_URL, { userid: "1840", groupid: "bad" })).toBeNull();
    expect(buildCsGroupPageRelayUrl("http://evil.example", { userid: "1840" })).toBeNull();
  });

  test("decodeHtmlEntities and parseCsCollectionHtml extract groups, named/unnamed pets, artKeys, and pagination", () => {
    expect(decodeHtmlEntities("A &amp; B &lt;3&#39;s &#x2605;")).toBe("A & B <3's ★");

    const parsed = parseCsCollectionHtml(SAMPLE_CS_VIEWGROUP_HTML, "1840", "6459341", 0);
    expect(parsed.username).toBe("NobleChinchi");
    expect(parsed.groupName).toBe("***DREAM DESIGNS***");
    expect(parsed.groups).toEqual([
      { id: "", name: "Pets without a group", count: 144 },
      { id: "8314882", name: "**** My Love & I ****", count: 16 },
      { id: "6459341", name: "***DREAM DESIGNS***", count: 74 },
      { id: "6456142", name: "1 - Common/UnCommon", count: 15046 },
      { id: "6585456", name: "*-------*", count: 0 },
    ]);
    expect(parsed.nextPageStart).toBe(20);
    expect(parsed.notice).toBeNull();
    expect(parsed.pets).toHaveLength(2);
    expect(parsed.pets[0]).toEqual({
      id: "519238529",
      name: "Kailash & Co",
      adopted: "2026-06-30",
      artKey: "F99B15E080B0A20E0EF3CC7327547763",
      pngUrl: "https://www.chickensmoothie.com/pet/519238529&trans=1.jpg",
      fallbackUrl: "https://static.chickensmoothie.com/pic.php?k=f99b15e080b0a20e0ef3cc7327547763&bg=e6ebf2",
      pageUrl: "https://www.chickensmoothie.com/viewpet.php?id=519238529",
    });
    // Second pet shares identical artKey (case-normalized) and has no custom name
    expect(parsed.pets[1]!.name).toBeNull();
    expect(parsed.pets[1]!.artKey).toBe(parsed.pets[0]!.artKey);

    // Empty / Information page reports notice cleanly
    const emptyParsed = parseCsCollectionHtml(
      `<html><body><h2>Information</h2><p>You dont have any pets yet.</p></body></html>`,
      "1",
      "",
      0,
    );
    expect(emptyParsed.groups).toEqual([]);
    expect(emptyParsed.pets).toEqual([]);
    expect(emptyParsed.notice).toContain("You dont have any pets yet");
  });

  test("worker /cs/group-page enforces origin, validates IDs, blocks private redirects, and returns parsed JSON", async () => {
    const origFetch = globalThis.fetch;
    try {
      // Disallowed origin -> 403
      const rBadOrigin = await worker.fetch(
        new Request("https://relay.workers.dev/cs/group-page?userid=1840", {
          headers: { Origin: "https://evil.example" },
        }),
        {},
      );
      expect(rBadOrigin.status).toBe(403);

      // Invalid userid -> 400
      const rBadUser = await worker.fetch(
        new Request("https://relay.workers.dev/cs/group-page?userid=1840;drop", {
          headers: { Origin: "https://synchroncity.github.io" },
        }),
        {},
      );
      expect(rBadUser.status).toBe(400);

      // Invalid groupid -> 400
      const rBadGroup = await worker.fetch(
        new Request("https://relay.workers.dev/cs/group-page?userid=1840&groupid=abc", {
          headers: { Origin: "https://synchroncity.github.io" },
        }),
        {},
      );
      expect(rBadGroup.status).toBe(400);

      // Upstream redirect (private / login-required group) -> 403
      globalThis.fetch = (async () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://www.chickensmoothie.com/Forum/ucp.php?mode=login" },
        })) as unknown as typeof fetch;

      const rPrivate = await worker.fetch(
        new Request("https://relay.workers.dev/cs/group-page?userid=1840&groupid=999", {
          headers: { Origin: "https://synchroncity.github.io" },
        }),
        {},
      );
      expect(rPrivate.status).toBe(403);

      // Valid public page -> 200 JSON with CORS headers and parsed pets
      let fetchedUrl = "";
      globalThis.fetch = (async (input: string | URL | Request) => {
        fetchedUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        return new Response(SAMPLE_CS_VIEWGROUP_HTML, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }) as unknown as typeof fetch;

      const rOk = await worker.fetch(
        new Request("https://relay.workers.dev/cs/group-page?userid=1840&groupid=6459341&pageSize=100", {
          headers: { Origin: "https://synchroncity.github.io" },
        }),
        {},
      );
      expect(rOk.status).toBe(200);
      expect(rOk.headers.get("Access-Control-Allow-Origin")).toBe("https://synchroncity.github.io");
      expect(fetchedUrl).toBe("https://www.chickensmoothie.com/accounts/viewgroup.php?userid=1840&groupid=6459341&pageSize=100");
      const json = (await rOk.json()) as CsGroupPageResult;
      expect(json.username).toBe("NobleChinchi");
      expect(json.groups).toHaveLength(5);
      expect(json.pets).toHaveLength(2);
      expect(json.nextPageStart).toBe(20);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("parseCsPetsFromTextOrHtml parses full viewgroup HTML and raw viewpet/pet links", () => {
    const fromHtml = parseCsPetsFromTextOrHtml(SAMPLE_CS_VIEWGROUP_HTML);
    expect(fromHtml.owner).toBe("NobleChinchi");
    expect(fromHtml.pets).toHaveLength(2);
    expect(fromHtml.pets[0]!.name).toBe("Kailash & Co");
    expect(fromHtml.pets[0]!.groupName).toBe("***DREAM DESIGNS***");
    expect(fromHtml.pets[0]!.pngUrl).toBe("https://www.chickensmoothie.com/pet/519238529&trans=1.jpg");

    const fromLinks = parseCsPetsFromTextOrHtml(`
      https://www.chickensmoothie.com/viewpet.php?id=519238529
      [url=https://www.chickensmoothie.com/viewpet.php?id=519238528][img]https://www.chickensmoothie.com/pet/519238528.jpg[/img][/url]
      https://www.chickensmoothie.com/viewpet.php?id=519238529
      https://evil.example/viewpet.php?id=999
    `);
    expect(fromLinks.pets.map((p) => p.id)).toEqual(["519238529", "519238528"]);
    expect(fromLinks.pets[0]!.pngUrl).toBe("https://www.chickensmoothie.com/pet/519238529&trans=1.jpg");
  });

  test("encodeCsPetsHandoff / decodeCsPetsHandoff round-trips Unicode names, groups, and artKeys", () => {
    const input = parseCsPetsFromTextOrHtml(SAMPLE_CS_VIEWGROUP_HTML);
    input.pets[0]!.name = "❤︎ Tux Noble ❤︎";
    const encoded = encodeCsPetsHandoff(input);
    const decoded = decodeCsPetsHandoff(`#pets=${encoded}`);
    expect(decoded).not.toBeNull();
    expect(decoded!.owner).toBe("NobleChinchi");
    expect(decoded!.pets).toHaveLength(2);
    expect(decoded!.pets[0]!.name).toBe("❤︎ Tux Noble ❤︎");
    expect(decoded!.pets[0]!.groupName).toBe("***DREAM DESIGNS***");
    expect(decoded!.pets[0]!.artKey).toBe("F99B15E080B0A20E0EF3CC7327547763");
    expect(decoded!.pets[1]!.name).toBeNull();

    // Reject malformed and unsupported-version payloads cleanly
    expect(decodeCsPetsHandoff("")).toBeNull();
    expect(decodeCsPetsHandoff("#pets=not-valid-base64!!!")).toBeNull();
    expect(decodeCsPetsHandoff("#img=abc")).toBeNull();
    const badVersion = btoa(JSON.stringify({ v: 2, p: [["519238529"]] }));
    expect(decodeCsPetsHandoff(`#pets=${badVersion}`)).toBeNull();
  });

  test("buildCsCollectionBookmarklet supports Oekaki topics, viewpet, and viewgroup with valid JS syntax", () => {
    const url = buildCsCollectionBookmarklet("https://synchroncity.github.io/piyosuke/");
    expect(url.startsWith("javascript:")).toBe(true);
    expect(url).toContain("https://synchroncity.github.io/piyosuke/");
    expect(url).toContain("#pets=");
    expect(url).toContain("#cs-ref=");
    expect(url).toContain("viewtopic");
    // Parse JS body via Function constructor to verify zero syntax errors
    const jsBody = url.slice("javascript:".length);
    expect(() => new Function(jsBody)).not.toThrow();
  });
});

describe("CS Oekaki Forum Topic & Pet Page URL Support", () => {
  test("parseImageInputUrl converts viewpet.php, viewtopic.php, BBCode [url], and upgrades format=auto to png", () => {
    const petPage = parseImageInputUrl("https://www.chickensmoothie.com/viewpet.php?id=519238529");
    expect(petPage).toEqual({
      url: "https://www.chickensmoothie.com/pet/519238529&trans=1.jpg",
      isCsHost: true,
      suggestedName: "cs-pet-519238529.png",
    });

    const topic = parseImageInputUrl("https://www.chickensmoothie.com/Forum/viewtopic.php?f=128&t=5162036&p=123#p123");
    expect(topic).not.toBeNull();
    expect(topic!.isCsHost).toBe(true);
    expect(topic!.topicParams).toEqual({ t: "5162036", f: "128" });

    const bbTopic = parseImageInputUrl(
      "[url=https://www.chickensmoothie.com/Forum/viewtopic.php?t=5162036]Lost ref[/url]",
    );
    expect(bbTopic?.topicParams).toEqual({ t: "5162036" });

    const oekakiAuto = parseImageInputUrl(
      "https://www.chickensmoothie.com/oekaki/image/image.php?id=4425043&size=medium&format=auto",
    );
    expect(oekakiAuto?.url).toContain("format=png");
    expect(oekakiAuto?.url).not.toContain("format=auto");

    expect(buildCsTopicRelayUrl(DEFAULT_RELAY_URL, { t: "5162036", f: "128" })).toBe(
      `${DEFAULT_RELAY_URL}/cs/topic?t=5162036&f=128`,
    );
    expect(buildCsTopicRelayUrl(DEFAULT_RELAY_URL, { t: "5162036&evil=1" })).toBeNull();
  });

  test("parseCsTopicHtml extracts Oekaki drawing, title, artist, and lossless large+medium PNG URLs", () => {
    const sampleHtml = `
      <html>
        <head><title>View topic - Lost &amp; Found - Chicken Smoothie</title></head>
        <body>
          <h3><a href="./viewtopic.php?f=128&amp;t=5162036">Lost &amp; Found by Error</a></h3>
          <ul class="ok-topic-head-images">
            <li class="ok-topic-head-image large">
              <img src="/oekaki/image/image.php?id=4425043&amp;size=medium&amp;format=auto&amp;rev=1797748729"/>
            </li>
          </ul>
        </body>
      </html>
    `;
    const parsed = parseCsTopicHtml(sampleHtml, "https://www.chickensmoothie.com/Forum/viewtopic.php?f=128&t=5162036");
    expect(parsed).not.toBeNull();
    expect(parsed!.title).toBe("Lost & Found");
    expect(parsed!.artist).toBe("Error");
    expect(parsed!.oekakiId).toBe("4425043");
    expect(parsed!.imageUrl).toBe(
      "https://www.chickensmoothie.com/oekaki/image/image.php?id=4425043&size=large&format=png&rev=1797748729",
    );
    expect(parsed!.fallbackImageUrl).toBe(
      "https://www.chickensmoothie.com/oekaki/image/image.php?id=4425043&size=medium&format=png&rev=1797748729",
    );
  });

  test("parseCsTopicHtml falls back to embedded CS pet image and ignores external hosts", () => {
    const petPostHtml = `
      <html><head><title>View topic - My Wolf - Chicken Smoothie</title></head>
      <body><div class="content">
        <img src="https://evil.example/tracker.png"/>
        <img src="https://www.chickensmoothie.com/pet/519238529.jpg"/>
      </div></body></html>
    `;
    const parsed = parseCsTopicHtml(petPostHtml, "https://www.chickensmoothie.com/Forum/viewtopic.php?t=99");
    expect(parsed?.title).toBe("My Wolf");
    expect(parsed?.imageUrl).toBe("https://www.chickensmoothie.com/pet/519238529&trans=1.jpg");

    const externalSpoofHtml = `<html><body><div class="content"><img src="https://evil.example/pet/519238529.jpg"/><img src="https://evil.example/oekaki/image/image.php?id=4425043"/></div></body></html>`;
    expect(parseCsTopicHtml(externalSpoofHtml, "https://www.chickensmoothie.com/Forum/viewtopic.php?t=99")).toBeNull();
  });

  test("Worker /cs/topic rejects invalid IDs and disallowed origins, and resolves mocked Oekaki HTML", async () => {
    const badIdRes = await worker.fetch(
      new Request("https://relay.example/cs/topic?t=abc", {
        headers: { Origin: "https://synchroncity.github.io" },
      }),
      {},
    );
    expect(badIdRes.status).toBe(400);

    const badOriginRes = await worker.fetch(
      new Request("https://relay.example/cs/topic?t=5162036", {
        headers: { Origin: "https://evil.example" },
      }),
      {},
    );
    expect(badOriginRes.status).toBe(403);

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        `<title>View topic - Luna Ref - Chicken Smoothie</title>
         <ul class="ok-topic-head-images"><li class="ok-topic-head-image"><img src="/oekaki/image/image.php?id=777&amp;size=medium&amp;format=auto"/></li></ul>`,
        { status: 200, headers: { "Content-Type": "text/html" } },
      )) as unknown as typeof fetch;
    try {
      const okRes = await worker.fetch(
        new Request("https://relay.example/cs/topic?t=5162036&f=128", {
          headers: { Origin: "https://synchroncity.github.io" },
        }),
        {},
      );
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("Access-Control-Allow-Origin")).toBe("https://synchroncity.github.io");
      const body = (await okRes.json()) as { title: string; imageUrl: string; oekakiId: string };
      expect(body.title).toBe("Luna Ref");
      expect(body.oekakiId).toBe("777");
      expect(body.imageUrl).toContain("size=large&format=png");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
