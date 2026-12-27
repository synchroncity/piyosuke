/**
 * Parses a Chicken Smoothie forum topic page (`Forum/viewtopic.php?t=...`)
 * to extract its Oekaki character/reference artwork (or embedded CS pet/oekaki image)
 * plus clean title and artist name.
 */

export interface CsTopicResolveResult {
  title: string;
  artist: string | null;
  oekakiId: string | null;
  imageUrl: string;
  fallbackImageUrl: string | null;
  topicUrl: string;
}

const HTML_ENTITY_MAP: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  "#39": "'",
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&([a-z]+|#\d+|#x[0-9a-f]+);/gi, (full, entity: string) => {
    const key = entity.toLowerCase();
    const mapped = HTML_ENTITY_MAP[key];
    if (mapped !== undefined) return mapped;
    if (key.startsWith("#x")) {
      const code = Number.parseInt(key.slice(2), 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
    }
    if (key.startsWith("#")) {
      const code = Number.parseInt(key.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
    }
    return full;
  });
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

function normalizeCsImageHref(rawSrc: string): {
  oekakiId: string | null;
  imageUrl: string;
  fallbackImageUrl: string | null;
} | null {
  const decoded = decodeHtmlEntities(rawSrc).trim();
  if (!decoded) return null;

  let u: URL;
  try {
    u = new URL(decoded, "https://www.chickensmoothie.com/Forum/");
  } catch {
    return null;
  }

  const host = u.hostname.toLowerCase();
  if (host !== "chickensmoothie.com" && !host.endsWith(".chickensmoothie.com")) {
    return null;
  }
  u.protocol = "https:";

  // Oekaki dynamic image endpoint: request lossless PNG at full size with medium PNG fallback
  if (/\/oekaki\/image\/image\.php$/i.test(u.pathname)) {
    const id = u.searchParams.get("id")?.trim() ?? "";
    if (!/^\d{1,12}$/.test(id)) return null;
    const rev = u.searchParams.get("rev")?.trim() ?? "";

    const large = new URL("https://www.chickensmoothie.com/oekaki/image/image.php");
    large.searchParams.set("id", id);
    large.searchParams.set("size", "large");
    large.searchParams.set("format", "png");
    if (/^\d{1,14}$/.test(rev)) large.searchParams.set("rev", rev);

    const medium = new URL("https://www.chickensmoothie.com/oekaki/image/image.php");
    medium.searchParams.set("id", id);
    medium.searchParams.set("size", "medium");
    medium.searchParams.set("format", "png");
    if (/^\d{1,14}$/.test(rev)) medium.searchParams.set("rev", rev);

    return {
      oekakiId: id,
      imageUrl: large.toString(),
      fallbackImageUrl: medium.toString(),
    };
  }

  // Official Chicken Smoothie pet image: prefer lossless transparent PNG
  const petMatch = /^\/pet\/(\d{1,12})(?:[&.].*)?$/i.exec(u.pathname);
  if (petMatch && petMatch[1]) {
    const petId = petMatch[1];
    return {
      oekakiId: null,
      imageUrl: `https://www.chickensmoothie.com/pet/${petId}&trans=1.jpg`,
      fallbackImageUrl: u.toString(),
    };
  }

  return null;
}

export function parseCsTopicHtml(html: string, topicUrl: string): CsTopicResolveResult | null {
  // 1. Extract topic title from <title>View topic - <Title> - Chicken Smoothie</title>
  let title = "CS Character";
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (titleMatch && titleMatch[1]) {
    const rawTitle = stripTags(titleMatch[1]);
    const cleaned = rawTitle
      .replace(/^View\s+topic\s*[-–—:]\s*/i, "")
      .replace(/\s*[-–—]\s*Chicken\s+Smoothie$/i, "")
      .trim();
    if (cleaned) title = cleaned;
  }

  // 2. Prefer Oekaki topic header block:
  //    <h3><a href="./viewtopic.php?...">Lost by Error</a></h3>
  //    <ul class="ok-topic-head-images"><li class="ok-topic-head-image ..."><img src="/oekaki/image/image.php?id=..."/>
  let artist: string | null = null;
  const oekakiHeadIdx = html.search(/class=["'][^"']*ok-topic-head-images[^"']*["']/i);
  if (oekakiHeadIdx !== -1) {
    // Check heading immediately preceding ok-topic-head-images for "<Title> by <Artist>"
    const beforeSlice = html.slice(Math.max(0, oekakiHeadIdx - 400), oekakiHeadIdx);
    const h3Match = /<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(beforeSlice);
    if (h3Match && h3Match[1]) {
      const h3Text = stripTags(h3Match[1]);
      const byMatch = /^(.+?)\s+by\s+(.+)$/i.exec(h3Text);
      if (byMatch && byMatch[1] && byMatch[2]) {
        if (title === "CS Character") title = byMatch[1].trim();
        artist = byMatch[2].trim();
      }
    }

    const headSlice = html.slice(oekakiHeadIdx, oekakiHeadIdx + 3000);
    const imgMatch = /<img[^>]*\bsrc=["']([^"']+)["']/i.exec(headSlice);
    if (imgMatch && imgMatch[1]) {
      const normalized = normalizeCsImageHref(imgMatch[1]);
      if (normalized) {
        return {
          title,
          artist,
          oekakiId: normalized.oekakiId,
          imageUrl: normalized.imageUrl,
          fallbackImageUrl: normalized.fallbackImageUrl,
          topicUrl,
        };
      }
    }
  }

  // 3. Fallback: first Oekaki or CS pet image embedded in the first post body
  const postContentMatch = /<div[^>]*class=["'][^"']*\bcontent\b[^"']*["'][^>]*>([\s\S]{0,12000})/i.exec(html);
  const searchRegion = postContentMatch && postContentMatch[1] ? postContentMatch[1] : html;
  const imgRe = /<img[^>]*\bsrc=["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = imgRe.exec(searchRegion)) !== null) {
    if (!m[1]) continue;
    const normalized = normalizeCsImageHref(m[1]);
    if (normalized) {
      return {
        title,
        artist,
        oekakiId: normalized.oekakiId,
        imageUrl: normalized.imageUrl,
        fallbackImageUrl: normalized.fallbackImageUrl,
        topicUrl,
      };
    }
  }

  return null;
}
