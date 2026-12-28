import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const distDir = path.join(root, "dist");
const publicDir = path.join(root, "public");

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });

// 1. Bundle TypeScript app with Bun.build
const result = await Bun.build({
  entrypoints: [path.join(root, "src/app.ts")],
  outdir: distDir,
  target: "browser",
  format: "esm",
  minify: true,
  sourcemap: "external",
});

if (!result.success) {
  for (const msg of result.logs) console.error(msg);
  process.exit(1);
}

// 2. Copy static web / PWA files (inject optional Cloudflare Web Analytics beacon into hosted index.html only)
await cp(path.join(root, "src/styles.css"), path.join(distDir, "styles.css"));
for (const file of [
  "manifest.webmanifest",
  "sw.js",
  "icon.svg",
  "icon-maskable.svg",
  "apple-touch-icon.png",
  "Send-to-Piyosuke.shortcut",
]) {
  await cp(path.join(publicDir, file), path.join(distDir, file));
}

// 3. Emit hosted index.html (with optional cookie-free CF Web Analytics) and standalone HTML
const [html, css, js, iconSvg] = await Promise.all([
  readFile(path.join(publicDir, "index.html"), "utf8"),
  readFile(path.join(root, "src/styles.css"), "utf8"),
  readFile(path.join(distDir, "app.js"), "utf8"),
  readFile(path.join(publicDir, "icon.svg"), "utf8"),
]);

const cfBeaconToken = (process.env.CF_WEB_ANALYTICS_TOKEN ?? "").trim();
const hasValidCfBeacon = /^[a-f0-9]{16,64}$/i.test(cfBeaconToken);
const hostedHtml = hasValidCfBeacon
  ? html.replace(
      /<\/body>/i,
      `    <script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token":"${cfBeaconToken}"}'></script>\n  </body>`,
    )
  : html;
await writeFile(path.join(distDir, "index.html"), hostedHtml, "utf8");

const inlineIconHref = `data:image/svg+xml;base64,${Buffer.from(iconSvg, "utf8").toString("base64")}`;

// Escape closing script tags safely for inline embedding
const safeJs = js.replace(/<\/script/gi, "<\\/script");
const standalone = html
  .replace(/<link rel="manifest"[^>]*>\s*/i, "")
  .replace(/<link rel="apple-touch-icon"[^>]*>\s*/i, "")
  .replace(/href="\.\/icon\.svg"/gi, `href="${inlineIconHref}"`)
  .replace(/<link rel="stylesheet" href="\.\/styles\.css"\s*\/?>/i, `<style>\n${css}\n</style>`)
  .replace(
    /<script type="module" src="\.\/app\.js"><\/script>/i,
    `<script type="module">\n${safeJs}\n</script>`,
  );

const standalonePath = path.join(distDir, "piyosuke-standalone.html");
await writeFile(standalonePath, standalone, "utf8");

console.log(
  `Built dist/ (app.js: ${(js.length / 1024).toFixed(1)} KB, piyosuke-standalone.html: ${(standalone.length / 1024).toFixed(1)} KB, cfWebAnalytics: ${hasValidCfBeacon ? "on" : "off"})`,
);
