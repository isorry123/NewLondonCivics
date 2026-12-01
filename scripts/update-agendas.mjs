// Finds new agenda / minutes / notice PDFs on newlondonct.gov and adds them to
// data/agendas.js. It only ADDS links, never removes. Run: npm run update
//
// The city's "Agendas & Minutes" page fills its file list with JavaScript after
// you pick a board, so we use a real browser (Playwright). We collect links two
// ways: from the page (and any iframes), and from the background requests the
// page makes while loading the list. Only links in the same city folders as the
// links we already have are accepted, so stray PDFs elsewhere on the page are ignored.

import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_FILE = path.join(ROOT, "data", "agendas.js");
const DEBUG_DIR = path.join(ROOT, "debug");
const PAGE_URL = "https://newlondonct.gov/agendas-minutes";

// Key = board name used in data/agendas.js (and index.html's BOARDS).
// Value = the exact text of that board in the site's drop-down.
const BOARDS = {
  "City Council": "City Council",
  "Planning & Zoning Commission": "Planning & Zoning Commission",
};

fs.mkdirSync(DEBUG_DIR, { recursive: true });
const slugOf = (s) => s.replace(/\W+/g, "-").toLowerCase();

// ---------- read / write the "database" ----------
function readDb() {
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(DATA_FILE, "utf8"), ctx);
  return ctx.window.AGENDAS || {};
}

function sortKey(url) {
  const name = decodeURIComponent(url.split("/").pop() || "");
  const m = name.match(/(\d{2})-(\d{2})-(\d{2,4})/);
  if (!m) return "9999-99-99|" + name;
  const y = m[3].length === 2 ? "20" + m[3] : m[3];
  return `${y}-${m[1]}-${m[2]}|${name}`;
}
const byDate = (a, b) => sortKey(a).localeCompare(sortKey(b), undefined, { numeric: true });

function writeDb(db) {
  fs.writeFileSync(
    DATA_FILE,
    "// AUTO-MAINTAINED by scripts/update-agendas.mjs (runs on GitHub Actions).\n" +
    "// You can also add links by hand: paste a PDF URL into the right list.\n" +
    "// The script only ever ADDS links; it never deletes any.\n" +
    `window.AGENDAS_UPDATED = ${JSON.stringify(new Date().toISOString())};\n` +
    `window.AGENDAS = ${JSON.stringify(db, null, 2)};\n`
  );
}

// ---------- scraping ----------
const normalize = (h) => { try { return new URL(h, PAGE_URL).href; } catch { return null; } };
const isFilePdf = (h) => {
  try { const u = new URL(h); return u.pathname.includes("/filestorage/") && /\.pdf/i.test(u.pathname); }
  catch { return false; }
};

async function anchorLinks(page) {
  const out = [];
  for (const frame of page.frames()) {
    try {
      const hrefs = await frame.$$eval("a[href]", (as) => as.map((a) => a.href));
      out.push(...hrefs);
    } catch {}
  }
  return out.filter(isFilePdf);
}

async function scrapeBoard(page, board, label) {
  const slug = slugOf(board);
  const fromNetwork = new Set();
  const netLog = [];

  const onResponse = async (res) => {
    try {
      const url = res.url();
      const type = res.headers()["content-type"] || "";
      netLog.push(`${res.status()} ${type.split(";")[0]} ${url}`);
      if (!/json|html|text|xml|javascript/i.test(type)) return;
      const body = (await res.text()).replace(/\\\//g, "/");
      for (const m of body.matchAll(/(?:https?:\/\/newlondonct\.gov)?\/filestorage\/[^"'\s<>\\]+?\.pdf/gi)) {
        const n = normalize(m[0]);
        if (n) fromNetwork.add(n);
      }
    } catch {}
  };
  page.on("response", onResponse);

  try {
    await page.goto(PAGE_URL, { waitUntil: "networkidle" });

    const selects = page.locator("select");
    const nSelects = await selects.count();
    console.log(`  page has ${nSelects} drop-down(s)`);
    const target = page
      .locator("select", { has: page.locator("option", { hasText: label }) })
      .first();
    if ((await target.count()) === 0) throw new Error(`No drop-down contains "${label}"`);

    const optionTexts = await target.locator("option").allTextContents();
    console.log(`  drop-down has ${optionTexts.length} options; selecting "${label}"`);
    netLog.push("---- selecting board ----");
    await target.selectOption({ label });
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(4000);
    console.log(`  page URL now: ${page.url()}`);

    // Paged lists: keep clicking next / load more while it adds links.
    const seen = () => new Set([...fromNetwork]).size;
    for (let i = 0; i < 30; i++) {
      const next = page.locator("a, button").filter({ hasText: /^\s*(next|load more|show more|›|»)\s*$/i }).first();
      if (!(await next.isVisible().catch(() => false))) break;
      if (await next.isDisabled().catch(() => false)) break;
      const before = seen() + (await anchorLinks(page)).length;
      await next.click().catch(() => {});
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.waitForTimeout(1500);
      if (seen() + (await anchorLinks(page)).length === before) break;
    }

    const all = new Set([...(await anchorLinks(page)), ...fromNetwork]);

    // Always save debug info so we can see what the page did.
    await page.screenshot({ path: path.join(DEBUG_DIR, `${slug}.png`), fullPage: true }).catch(() => {});
    fs.writeFileSync(path.join(DEBUG_DIR, `${slug}.html`), await page.content());
    fs.writeFileSync(path.join(DEBUG_DIR, `${slug}-network.txt`), netLog.join("\n"));

    return [...all];
  } finally {
    page.off("response", onResponse);
  }
}

// ---------- main ----------
const db = readDb();
// Use the Google Chrome that GitHub's runners already have (no download needed).
// On your own computer without Chrome, run: npx playwright install chromium
// and change channel: "chrome" to nothing.
const browser = await chromium.launch({ channel: "chrome" });
let added = 0;
let failed = false;

for (const [board, label] of Object.entries(BOARDS)) {
  console.log(`\n${board}`);
  const page = await browser.newPage();
  try {
    const found = await scrapeBoard(page, board, label);
    const list = (db[board] ||= []);
    const known = new Set(list);

    // Only trust links in the same folders as links we already have.
    const dirs = [...new Set(list.map((u) => u.slice(0, u.lastIndexOf("/") + 1)))];
    const accepted = dirs.length ? found.filter((u) => dirs.some((d) => u.startsWith(d))) : found;
    const rejected = found.filter((u) => !accepted.includes(u));
    console.log(`  found ${found.length} PDF links; ${accepted.length} in the expected folder(s)`);
    rejected.forEach((u) => console.log("  ignored (other folder): " + decodeURIComponent(u.split("/").pop())));

    if (accepted.length === 0) {
      failed = true;
      console.error(`  !! Nothing usable for "${board}". See the debug files.`);
      continue;
    }
    for (const u of accepted) {
      if (known.has(u)) continue;
      list.push(u);
      added++;
      const name = decodeURIComponent(u.split("/").pop());
      console.log("  + " + name);
      if (!/\d{2}-\d{2}-\d{2,4}/.test(name)) console.warn("    (no date in file name; the page will not show it)");
    }
    list.sort(byDate);
  } catch (err) {
    failed = true;
    console.error(`  !! "${board}" failed: ${err.message}`);
  } finally {
    await page.close();
  }
}
await browser.close();

if (added > 0) {
  writeDb(db);
  console.log(`\nAdded ${added} new link(s) to data/agendas.js`);
} else {
  console.log("\nNothing new.");
}
process.exit(failed ? 1 : 0);
