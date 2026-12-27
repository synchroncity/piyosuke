/**
 * Pure parser for public Chicken Smoothie pet collection pages (`accounts/viewgroup.php`).
 * Runs inside the Cloudflare Worker (and unit tests) with zero external dependencies.
 */

export interface CsPetGroup {
  /** Empty string "" represents "Pets without a group" on Chicken Smoothie. */
  id: string;
  name: string;
  count: number;
}

export interface CsCollectionPet {
  id: string;
  name: string | null;
  adopted: string | null;
  /** 32-char artwork hash from static.chickensmoothie.com/pic.php?k=<artKey> for deduplication. */
  artKey: string | null;
  /** Lossless transparent RGBA PNG endpoint on Chicken Smoothie. */
  pngUrl: string;
  /** Fallback JPEG thumbnail URL if the transparent endpoint fails. */
  fallbackUrl: string | null;
  pageUrl: string;
}

export interface CsGroupPageResult {
  userid: string;
  username: string | null;
  groupId: string;
  groupName: string;
  groups: CsPetGroup[];
  pageStart: number;
  pageSize: number;
  nextPageStart: number | null;
  pets: CsCollectionPet[];
  notice: string | null;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: " ",
};

export function decodeHtmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    return NAMED_ENTITIES[body] ?? full;
  });
}

function stripTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

export function parseCsCollectionHtml(
  html: string,
  userid: string,
  requestedGroupId: string,
  pageStart: number,
): CsGroupPageResult {
  // 1. Extract owner username from `<h2>Name's pets</h2>` or `<title>... - Name's pets - Chicken Smoothie</title>`
  let username: string | null = null;
  const h2Match = html.match(/<h2[^>]*>\s*([\s\S]*?)'s\s+pets\s*<\/h2>/i);
  if (h2Match?.[1]) {
    username = stripTags(h2Match[1]);
  } else {
    const titleMatch = html.match(/<title[^>]*>[\s\S]*?-\s*([^<-]+?)'s\s+pets\s*-\s*Chicken Smoothie/i);
    if (titleMatch?.[1]) {
      username = stripTags(titleMatch[1]);
    }
  }

  // 2. Parse `<select name="groupid">...</select>`
  const groups: CsPetGroup[] = [];
  const selectMatch = html.match(/<select[^>]*\bname=["']groupid["'][^>]*>([\s\S]*?)<\/select>/i);
  if (selectMatch?.[1]) {
    const optRegex = /<option\b([^>]*)>([\s\S]*?)<\/option>/gi;
    let m: RegExpExecArray | null;
    while ((m = optRegex.exec(selectMatch[1])) !== null) {
      const attrs = m[1] ?? "";
      const valMatch = attrs.match(/\bvalue=["']([^"']*)["']/i);
      const id = valMatch?.[1] ? valMatch[1].trim() : "";
      const label = stripTags(m[2] ?? "");
      const countMatch = label.match(/^(.*?)\s*\((\d[\d,]*)\s+pets?\)\s*$/i);
      if (countMatch?.[2]) {
        const name = (countMatch[1] ?? "").trim() || (id === "" ? "Pets without a group" : `Group ${id}`);
        const count = Number.parseInt(countMatch[2].replace(/,/g, ""), 10);
        groups.push({ id, name, count: Number.isFinite(count) ? count : 0 });
      } else if (label) {
        groups.push({ id, name: label, count: 0 });
      }
    }
  }

  // Resolve current group name from parsed groups or fallback heading
  const activeGroup = groups.find((g) => g.id === requestedGroupId);
  let groupName = activeGroup?.name ?? (requestedGroupId === "" ? "Pets without a group" : `Group ${requestedGroupId}`);
  if (!activeGroup) {
    const allH2 = [...html.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/gi)].map((x) => stripTags(x[1] ?? ""));
    const specificH2 = allH2.find((t) => t && !/'s\s+pets$/i.test(t) && t.toLowerCase() !== "information");
    if (specificH2) groupName = specificH2;
  }

  // 3. Parse every `<dl class="pet" ... data-id="...">...</dl>`
  const pets: CsCollectionPet[] = [];
  const petRegex = /<dl\b[^>]*\bclass=["'][^"']*\bpet\b[^"']*["'][^>]*>([\s\S]*?)<\/dl>/gi;
  let pm: RegExpExecArray | null;
  while ((pm = petRegex.exec(html)) !== null) {
    const block = pm[0];
    const idMatch = block.match(/\bdata-id=["'](\d+)["']/i) ?? block.match(/viewpet\.php\?id=(\d+)/i);
    const id = idMatch?.[1];
    if (!id) continue;

    const imgMatch = block.match(/<img\b[^>]*\bsrc=["']([^"']+)["']/i);
    const rawImgSrc = imgMatch?.[1] ? decodeHtmlEntities(imgMatch[1]) : null;
    const artKeyMatch = rawImgSrc?.match(/[?&]k=([0-9a-fA-F]{16,64})/);
    const artKey = artKeyMatch?.[1] ? artKeyMatch[1].toUpperCase() : null;

    const nameMatch = block.match(/<span\b[^>]*\bclass=["'][^"']*\bpet-name\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
    const name = nameMatch?.[1] ? stripTags(nameMatch[1]) || null : null;

    const dateMatch = block.match(/<span\b[^>]*\bclass=["'][^"']*\bpet-adoption-date\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
    const adopted = dateMatch?.[1] ? stripTags(dateMatch[1]) || null : null;

    const fallbackUrl = rawImgSrc && /^https?:\/\//i.test(rawImgSrc)
      ? rawImgSrc.replace(/^http:\/\//i, "https://")
      : null;

    pets.push({
      id,
      name,
      adopted,
      artKey,
      pngUrl: `https://www.chickensmoothie.com/pet/${id}&trans=1.jpg`,
      fallbackUrl,
      pageUrl: `https://www.chickensmoothie.com/viewpet.php?id=${id}`,
    });
  }

  // 4. Detect next page offset from `Next >` link
  let nextPageStart: number | null = null;
  const nextLinkMatch = html.match(/<a\b[^>]*href=["']([^"']*pageStart=(\d+)[^"']*)["'][^>]*>\s*Next\s*(?:&gt;|>)\s*<\/a>/i);
  if (nextLinkMatch?.[2]) {
    const parsedNext = Number.parseInt(nextLinkMatch[2], 10);
    if (Number.isFinite(parsedNext) && parsedNext > pageStart) {
      nextPageStart = parsedNext;
    }
  }

  // 5. Capture CS informational notice if no groups and no pets found (e.g. private or empty account)
  let notice: string | null = null;
  if (groups.length === 0 && pets.length === 0) {
    const infoMatch = html.match(/<h2[^>]*>\s*Information\s*<\/h2>\s*<p[^>]*>([\s\S]*?)<\/p>/i);
    notice = infoMatch?.[1]
      ? stripTags(infoMatch[1])
      : "No public pets or groups found for this User ID (the account may be private or empty).";
  }

  return {
    userid,
    username,
    groupId: requestedGroupId,
    groupName,
    groups,
    pageStart,
    pageSize: pets.length,
    nextPageStart,
    pets,
    notice,
  };
}
