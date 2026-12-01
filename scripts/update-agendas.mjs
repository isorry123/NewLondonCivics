
// Finds new agenda / minutes / notice PDFs on newlondonct.gov and adds them to
// data/agendas.js. It only ADDS links, never removes. Run: npm run update
//
// Why a real browser? The city's "Agendas & Minutes" page fills its file list
// with JavaScript after you pick a board from the drop-down, so a plain
// fetch() sees an empty list. Playwright does what a person would do.

import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_FILE = path.join(ROOT, "data", "agendas.js");
const PAGE_URL = "https://newlondonct.gov/agendas-minutes";

// Key = board name used in data/agendas.js (and index.html's BOARDS).
// Value = the exact text of that board in the site's drop-down.
// To track another board, add a line here AND to BOARDS in index.html.
const BOARDS = {
  "City Council": "City Council",
  "Planning & Zoning Commission": "Planning & Zoning Commission",
};

// ---------- read the current "database" ----------
function readDb() {
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(DATA_FILE, "utf8"), ctx);
  return ctx.window.AGENDAS || {};
}

// Sort by the date in the file name (mm-dd-yy or mm-dd-yyyy), then by name.
function sortKey(url) {
  const name = decodeURIComponent(url.split("/").pop() || "");
  const m = name.match(/(\d{2})-(\d{2})-(\d{2,4})/);
  if (!m) return "9999-99-99|" + name;
  const y = m[3].length === 2 ? "20" + m[3] : m[3];
  return `${y}-${m[1]}-${m[2]}|${name}`;
}
const byDate = (a, b) => sortKey(a).localeCompare(sortKey(b), undefined, { numeric: true });

function writeDb(db) {
  const out =
    "// AUTO-MAINTAINED by scripts/update-agendas.mjs (runs on GitHub Actions).\n" +
    "// You can also add links by hand: paste a PDF URL into the right list.\n" +
    "// The script only ever ADDS links; it never deletes any.\n" +
    `window.AGENDAS_UPDATED = ${JSON.stringify(new Date().toISOString())};\n` +
    `window.AGENDAS = ${JSON.stringify(db, null, 2)};\n`;
  fs.writeFileSync(DATA_FILE, out);
}

// ---------- scrape ----------
async function pdfLinks(page) {
  const hrefs = await page.$$eval("a[href]", (as) => as.map((a) => a.href));
  return hrefs.filter((h) => {
    try {
      const u = new URL(h);
      return u.pathname.includes("/filestorage/") && /\.pdf/i.test(u.pathname);
    } catch { return false; }
  });
}

async function scrapeBoard(page, label) {
  await page.goto(PAGE_URL, { waitUntil: "networkidle" });
  const select = page
    .locator("select", { has: page.locator("option", { hasText: label }) })
    .first();
  await select.selectOption({ label });
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(3000);

  const found = new Set(await pdfLinks(page));

  // If the list is paged, keep clicking "next" / "load more" while it adds links.
  for (let i = 0; i < 30; i++) {
    const next = page
      .locator("a, button")
      .filter({ hasText: /^\s*(next|load more|show more|›|»)\s*$/i })
      .first();
    if (!(await next.isVisible().catch(() => false))) break;
    if (await next.isDisabled().catch(() => false)) break;
    const before = found.size;
    await next.click().catch(() => {});
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(1500);
    (await pdfLinks(page)).forEach((l) => found.add(l));
    if (found.size === before) break;
  }
  return [...found];
}

// ---------- main ----------
const db = readDb();
const browser = await chromium.launch();
const page = await browser.newPage();
let added = 0;
let failed = false;

for (const [board, label] of Object.entries(BOARDS)) {
  try {
    const links = await scrapeBoard(page, label);
    console.log(`${board}: found ${links.length} PDF links on the site`);
    if (links.length === 0) {
      failed = true;
      fs.mkdirSync(path.join(ROOT, "debug"), { recursive: true });
      const slug = board.replace(/\W+/g, "-").toLowerCase();
      await page.screenshot({ path: path.join(ROOT, "debug", `${slug}.png`), fullPage: true });
      fs.writeFileSync(path.join(ROOT, "debug", `${slug}.html`), await page.content());
      console.error(`  !! No links for "${board}". Saved debug/${slug}.png and .html`);
      continue;
    }
    const list = (db[board] ||= []);
    const known = new Set(list);
    for (const l of links) {
      if (known.has(l)) continue;
      list.push(l);
      added++;
      console.log("  + " + decodeURIComponent(l.split("/").pop()));
      if (!/\d{2}-\d{2}-\d{2,4}/.test(decodeURIComponent(l.split("/").pop()))) {
        console.warn("    (no date in file name; the page will not show this one)");
      }
    }
    list.sort(byDate);
  } catch (err) {
    failed = true;
    console.error(`!! "${board}" failed: ${err.message}`);
  }
}
await browser.close();

if (added > 0) {
  writeDb(db);
  console.log(`Added ${added} new link(s) to data/agendas.js`);
} else {
  console.log("Nothing new.");
}
process.exit(failed ? 1 : 0);
