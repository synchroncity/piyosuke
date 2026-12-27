/**
 * Browser-side Chicken Smoothie pet collection parser, `#pets=` handoff codec,
 * and same-origin bookmarklet generator.
 *
 * Works with both public and private (logged-in) CS pet groups because collection
 * metadata comes from the user's own browser session or saved page HTML, while
 * lossless transparent pet PNGs are fetched through the Cloudflare image relay.
 */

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


export interface ImportedCsPet {
  id: string;
  name: string | null;
  adopted: string | null;
  artKey: string | null;
  groupName: string | null;
  pngUrl: string;
  fallbackUrl: string | null;
  pageUrl: string;
}

export interface CsCollectionPayload {
  owner: string | null;
  pets: ImportedCsPet[];
}

export const DEFAULT_APP_URL = "https://synchroncity.github.io/piyosuke/";

function stripTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

export function makeImportedCsPet(
  id: string,
  opts?: {
    name?: string | null;
    adopted?: string | null;
    artKey?: string | null;
    groupName?: string | null;
    fallbackUrl?: string | null;
  },
): ImportedCsPet {
  const artKey =
    opts?.artKey && /^[0-9a-fA-F]{16,64}$/.test(opts.artKey.trim())
      ? opts.artKey.trim().toUpperCase()
      : null;
  return {
    id,
    name: opts?.name?.trim() || null,
    adopted: opts?.adopted?.trim() || null,
    artKey,
    groupName: opts?.groupName?.trim() || null,
    pngUrl: `https://www.chickensmoothie.com/pet/${id}&trans=1.jpg`,
    fallbackUrl: opts?.fallbackUrl ?? (artKey ? `https://static.chickensmoothie.com/pic.php?k=${artKey}&bg=e6ebf2` : null),
    pageUrl: `https://www.chickensmoothie.com/viewpet.php?id=${id}`,
  };
}

/**
 * Parses either:
 * 1. Saved/pasted Chicken Smoothie `accounts/viewgroup.php` HTML (`<dl class="pet" ...>`), OR
 * 2. Any pasted text containing CS pet links (`viewpet.php?id=...`, `/pet/<id>.jpg`, BBCode).
 */
export function parseCsPetsFromTextOrHtml(raw: string): CsCollectionPayload {
  const trimmed = raw.trim();
  if (!trimmed) return { owner: null, pets: [] };

  // 1. Check for full CS viewgroup HTML `<dl class="pet" ...>`
  const petRegex = /<dl\b[^>]*\bclass=["'][^"']*\bpet\b[^"']*["'][^>]*>([\s\S]*?)<\/dl>/gi;
  const htmlPets: ImportedCsPet[] = [];

  let owner: string | null = null;
  const h2Owner = trimmed.match(/<h2[^>]*>\s*([\s\S]*?)(?:'|&#0*39;)s\s+pets\s*<\/h2>/i);
  if (h2Owner?.[1]) {
    owner = stripTags(h2Owner[1]);
  } else {
    const titleOwner = trimmed.match(/<title[^>]*>[\s\S]*?-\s*([^<-]+?)(?:'|&#0*39;)s\s+pets\s*-\s*Chicken Smoothie/i);
    if (titleOwner?.[1]) owner = stripTags(titleOwner[1]);
  }

  // Active group name from selected <option> or secondary <h2>
  let groupName: string | null = null;
  const selectedOpt = trimmed.match(/<option\b[^>]*\bselected(?:=["']selected["'])?[^>]*>([\s\S]*?)<\/option>/i);
  if (selectedOpt?.[1]) {
    const label = stripTags(selectedOpt[1]);
    const strippedCount = label.replace(/\s*\(\d[\d,]*\s+pets?\)\s*$/i, "").trim();
    if (strippedCount) groupName = strippedCount;
  }

  let pm: RegExpExecArray | null;
  while ((pm = petRegex.exec(trimmed)) !== null) {
    const block = pm[0];
    const idMatch = block.match(/\bdata-id=["'](\d{1,12})["']/i) ?? block.match(/viewpet\.php\?id=(\d{1,12})/i);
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

    const fallbackUrl =
      rawImgSrc && /^https?:\/\//i.test(rawImgSrc) ? rawImgSrc.replace(/^http:\/\//i, "https://") : null;

    htmlPets.push(makeImportedCsPet(id, { name, adopted, artKey, groupName, fallbackUrl }));
  }

  if (htmlPets.length > 0) {
    return { owner, pets: htmlPets };
  }

  // 2. Fallback: extract CS pet IDs from `viewpet.php?id=<id>` or `chickensmoothie.com/pet/<id>` links/BBCode
  const seenIds = new Set<string>();
  const linkPets: ImportedCsPet[] = [];
  const linkRegex =
    /chickensmoothie\.com\/(?:viewpet\.php\?(?:[^"'\s\]]*&amp;|[^"'\s\]]*&)?id=(\d{1,12})|pet\/(\d{1,12})(?:[.&/?#"'\]\s]|$))/gi;
  let lm: RegExpExecArray | null;
  while ((lm = linkRegex.exec(trimmed)) !== null) {
    const id = lm[1] ?? lm[2];
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    linkPets.push(makeImportedCsPet(id));
  }

  return { owner: null, pets: linkPets };
}

/**
 * Compact wire format for `#pets=<base64url>` handoff from the CS bookmarklet:
 * { v: 1, o?: owner, g?: string[] (group table), p: Array<[id, name?, adopted?, artKey?, groupIdx?]> }
 */
interface CompactPetsWire {
  v: 1;
  o?: string;
  g?: string[];
  p: Array<[string, string?, string?, string?, number?]>;
}

function toBase64UrlUtf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64UrlUtf8(b64url: string): string | null {
  try {
    const normalized = b64url.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (normalized.length % 4)) % 4;
    const bin = atob(normalized + "=".repeat(padLen));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

export function encodeCsPetsHandoff(payload: CsCollectionPayload): string {
  const groupIndex = new Map<string, number>();
  const groups: string[] = [];
  const tuples: CompactPetsWire["p"] = [];

  for (const pet of payload.pets) {
    if (!/^\d{1,12}$/.test(pet.id)) continue;
    let gIdx: number | undefined;
    if (pet.groupName) {
      const existing = groupIndex.get(pet.groupName);
      if (existing !== undefined) {
        gIdx = existing;
      } else {
        gIdx = groups.length;
        groups.push(pet.groupName);
        groupIndex.set(pet.groupName, gIdx);
      }
    }
    tuples.push([
      pet.id,
      pet.name ?? "",
      pet.adopted ?? "",
      pet.artKey ?? "",
      gIdx,
    ]);
  }

  const wire: CompactPetsWire = { v: 1, p: tuples };
  if (payload.owner) wire.o = payload.owner;
  if (groups.length > 0) wire.g = groups;
  return toBase64UrlUtf8(JSON.stringify(wire));
}

export function decodeCsPetsHandoff(hash: string): CsCollectionPayload | null {
  const cleanHash = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!cleanHash) return null;
  const params = new URLSearchParams(cleanHash);
  const encoded = params.get("pets");
  if (!encoded) return null;

  const jsonStr = fromBase64UrlUtf8(encoded);
  if (!jsonStr) return null;

  let raw: unknown;
  try {
    raw = JSON.parse(jsonStr);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const wire = raw as Partial<CompactPetsWire>;
  if (wire.v !== 1 || !Array.isArray(wire.p)) return null;

  const owner = typeof wire.o === "string" && wire.o.trim() ? wire.o.trim() : null;
  const groups = Array.isArray(wire.g)
    ? wire.g.map((x) => (typeof x === "string" ? x.trim() : ""))
    : [];

  const pets: ImportedCsPet[] = [];
  const seen = new Set<string>();
  for (const row of wire.p) {
    if (!Array.isArray(row) || typeof row[0] !== "string") continue;
    const id = row[0].trim();
    if (!/^\d{1,12}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const name = typeof row[1] === "string" && row[1].trim() ? row[1].trim() : null;
    const adopted = typeof row[2] === "string" && row[2].trim() ? row[2].trim() : null;
    const artKey = typeof row[3] === "string" && row[3].trim() ? row[3].trim() : null;
    const gIdx = typeof row[4] === "number" && Number.isInteger(row[4]) ? row[4] : -1;
    const groupName = gIdx >= 0 && gIdx < groups.length && groups[gIdx] ? groups[gIdx]! : null;
    pets.push(makeImportedCsPet(id, { name, adopted, artKey, groupName }));
  }

  return pets.length > 0 ? { owner, pets } : null;
}

/**
 * Generates a self-contained `javascript:` bookmarklet that works on Chicken Smoothie:
 * - On an Oekaki / Reference Sheet thread (`viewtopic.php`): grabs the character drawing & title and opens it in Piyosuke's Palette tab.
 * - On an individual pet page (`viewpet.php`): opens that pet's lossless transparent PNG in Piyosuke.
 * - On any `accounts/viewgroup.php` page (public or private): walks the selected group(s) and opens Piyosuke with `#pets=<encoded>`.
 */
export function buildCsCollectionBookmarklet(appUrl: string = DEFAULT_APP_URL): string {
  const cleanUrl = appUrl.replace(/#.*$/, "");
  const code = `(async()=>{if(!/chickensmoothie\\.com$/i.test(location.hostname)){alert("Open a Chicken Smoothie character thread, pet page, or 'My pets' page first, then click this bookmark.");return;}const app=${JSON.stringify(cleanUrl)};if(/viewtopic\\.php/i.test(location.pathname)){const img=document.querySelector('.ok-topic-head-images img')||document.querySelector('img[src*="/oekaki/image/image.php"]')||document.querySelector('.content img[src*="/pet/"]');if(!img||!img.src){alert("No Oekaki drawing or CS pet image found on this thread.");return;}const iu=new URL(img.src,location.href);if(/image\\.php$/i.test(iu.pathname)){iu.searchParams.set("size","large");iu.searchParams.set("format","png");}const t=document.title.replace(/^View\\s+topic\\s*[-–—:]\\s*/i,"").replace(/\\s*[-–—]\\s*Chicken\\s+Smoothie$/i,"").trim();window.open(app+"#cs-ref="+encodeURIComponent(iu.toString())+(t?"&name="+encodeURIComponent(t):""),"_blank");return;}if(/viewpet\\.php/i.test(location.pathname)){const id=new URL(location.href).searchParams.get("id");if(!id||!/^\\d+$/.test(id)){alert("Could not find pet ID on this page.");return;}const nm=(document.querySelector(".pet-name,h2")?.textContent||"").trim();window.open(app+"#cs-ref="+encodeURIComponent("https://www.chickensmoothie.com/pet/"+id+"&trans=1.jpg")+(nm?"&name="+encodeURIComponent(nm):""),"_blank");return;}if(!/viewgroup\\.php/i.test(location.pathname)){alert("Open a Chicken Smoothie Oekaki thread, pet page, or 'My pets' page first, then click this bookmark.");return;}const u=new URL(location.href);const sel=document.querySelector('select[name="groupid"]');const allOpts=sel?[...sel.options].map((o)=>{const t=o.textContent.trim();const cm=t.match(/^(.*?)\\s*\\((\\d[\\d,]*)\\s+pets?\\)\\s*$/i);return{id:o.value,name:cm?cm[1].trim()||"Pets without a group":t,count:cm?parseInt(cm[2].replace(/,/g,""),10):0,sel:o.selected};}).filter((x)=>x.count>0):[];const cur=allOpts.find((x)=>x.sel)||allOpts[0]||{id:u.searchParams.get("groupid")||"",name:"Pets without a group",count:1};let targets=[cur];if(allOpts.length>1){const small=allOpts.filter((x)=>x.count<=200);const pickAll=confirm("Send ALL "+small.length+" non-empty groups (<=200 pets each) to Piyosuke?\\n\\nClick OK for all groups, or Cancel for just '"+cur.name+"' ("+cur.count+" pets).");if(pickAll&&small.length)targets=small;}const h2=document.querySelector("h2");const om=h2&&h2.textContent.match(/^(.+?)'s\\s+pets/i);const owner=om?om[1].trim():"";const seen=new Set();const rows=[];const gNames=targets.map((t)=>t.name);for(let gi=0;gi<targets.length&&rows.length<1500;gi++){const g=targets[gi];let start=0;for(let p=0;p<20&&rows.length<1500;p++){const pu=new URL(u.toString());if(g.id)pu.searchParams.set("groupid",g.id);else pu.searchParams.delete("groupid");pu.searchParams.set("pageSize","100");if(start>0)pu.searchParams.set("pageStart",String(start));else pu.searchParams.delete("pageStart");const html=await(await fetch(pu.toString(),{credentials:"include"})).text();const doc=new DOMParser().parseFromString(html,"text/html");doc.querySelectorAll("dl.pet").forEach((dl)=>{const id=dl.getAttribute("data-id")||(dl.id||"").replace(/^p/,"");if(!/^\\d+$/.test(id)||seen.has(id)||rows.length>=1500)return;seen.add(id);const img=dl.querySelector("img");const km=img&&img.src.match(/[?&]k=([0-9a-fA-F]{16,64})/);const nm=dl.querySelector(".pet-name");const dt=dl.querySelector(".pet-adoption-date");rows.push([id,nm?nm.textContent.trim():"",dt?dt.textContent.trim():"",km?km[1].toUpperCase():"",gi]);});const next=[...doc.querySelectorAll("a")].find((a)=>/^Next\\s*>/i.test(a.textContent.trim()));const nm=next&&next.getAttribute("href")&&next.getAttribute("href").match(/pageStart=(\\d+)/);if(!nm||Number(nm[1])<=start)break;start=Number(nm[1]);}}if(!rows.length){alert("No pets found.");return;}const wire=JSON.stringify({v:1,o:owner||undefined,g:gNames,p:rows});const bytes=new TextEncoder().encode(wire);let bin="";for(let i=0;i<bytes.length;i++)bin+=String.fromCharCode(bytes[i]);const b64=btoa(bin).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"");window.open(app+"#pets="+b64,"_blank");})();`;
  return `javascript:${code}`;
}
