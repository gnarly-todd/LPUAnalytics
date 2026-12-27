// Run against the Pages production bundle with the runner's Chrome. Serve
// only the built site. Block external calls: no live user scans in CI.
const { chromium } = require("playwright-core");
const { spawn } = require("node:child_process");
const assert = require("node:assert/strict");
const root = "http://127.0.0.1:4173";
const server = spawn("python3", ["-m","http.server","4173","--bind","127.0.0.1"], {stdio:"ignore",cwd:"dist-pages"});
async function run() {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== root) return route.abort();
      const path = url.pathname.replace(/^\/[^/]+\//, "/");
      return route.continue({url: root + path});
    });
    await page.goto(root + "/LPUAnalytics/");
    await page.locator(".home-summary-counts").waitFor();
    const previews = [];
    const issues = [];
    for (const width of [320,390,768,1440]) {
      await page.setViewportSize({width,height:850});
      for (const screen of ["home","analysis","community","lpu-insights","explorer","wishlist-owners","compare"]) {
        await page.evaluate(id => { location.hash = "#/" + id; }, screen);
        await page.locator('[data-screen="' + screen + '"]').waitFor();
        const result = await page.evaluate(() => {
          const nodes = Array.from(document.querySelectorAll("h1,h2,h3,button,input,select,summary,.panel,.lock-card,.home-summary-counts > div,.profile-load-notice,.screen-heading-figure,.home-lock-photo"));
          const issues = nodes.filter(node => {
            const box = node.getBoundingClientRect();
            if (!box.width || node.closest(".heatmap-scroll,.wishlist-owner-scroll,[class*=scroll]")) return false;
            return box.left < -1 || box.right > innerWidth + 1;
          }).map(node => node.className || node.localName).slice(0, 5);
          const art = document.querySelector(".home-lock-photo img,.screen-heading-art");
          return {issues, art:art && [art.clientWidth, art.naturalWidth], height: document.body.scrollHeight};
        });
        console.log("Layout",width,screen,JSON.stringify(result));
        if (result.issues.length) issues.push({ width, screen, issues:result.issues });
        if (process.env.LAYOUT_PREVIEW && [390,1440].includes(width)) {
          await page.waitForTimeout(250);
          previews.push(await page.screenshot({type:"jpeg",quality:75}));
        }
        assert.equal(await page.locator("h1").count(),1);
        if (width === 390 && screen === "analysis")
          await page.locator("button[aria-label*='theme']").first().click();
      }
    }
    if (previews.length) {
      const {execFileSync} = require("node:child_process");
      const fs = require("node:fs");
      previews.forEach((img,i) => fs.writeFileSync("/tmp/layout"+i+".jpg",img));
      const buf = execFileSync("python3", ["-c", [
        "from PIL import Image",
        "import sys",
        "out = Image.new('RGB',(1470,1010),'#888')",
        "for i in range(14):",
        "  img=Image.open('/tmp/layout%d.jpg'%i)",
        "  img.thumbnail((208,452) if i<7 else (360,210))",
        "  out.paste(img, (i*210,0) if i<7 else (((i-7)%4)*366,458+((i-7)//4)*214))",
        "out.crop((0,0,1470,884)).save(sys.stdout.buffer,format='JPEG',quality=62)",
      ].join("\n")]);
      console.log("preview:"+buf.toString("base64"));
    }
    await page.evaluate(() => { location.hash = "#/home"; });
    await page.getByRole("button", {name:"Wishlist locks",exact:true}).click();
    await page.locator(".lock-card .mechanism-tags button").first().click();
    assert.match(await page.locator(".collection-tabs .active").innerText(),/Wishlist/);
    await page.getByRole("button", {name:"Clear filters"}).click();
    assert.equal(await page.locator(".filter-bar select").nth(2).inputValue(),"All");
    await page.evaluate(() => {
      const id = "fixture-empty-profile-00001";
      const entry = { id, name: "VeryLongDisplayName".repeat(5), url: "https://lpubelts.com/#/profile/" + id };
      localStorage.setItem("todd-lock-analytics-profiles-v1", JSON.stringify([entry]));
      localStorage.setItem("todd-lock-analytics-active-profile-v1", id);
      localStorage.setItem("lpu-profile-" + id, JSON.stringify({ ...entry, locks: [], refreshedAt: "2026-12-01" }));
      location.hash = "#/home";
    });
    await page.setViewportSize({ width: 320, height: 800 });
    await page.reload();
    await page.locator("h1").filter({hasText:"VeryLongDisplayName"}).waitFor();
    assert(await page.getByRole("button", {name:"Find a challenge"}).isDisabled());
    assert(await page.locator("h1").evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    assert.equal(await page.locator(".home-progress").count(),0);
    assert.deepEqual(issues, []);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
run().catch(error => { console.error(error); process.exitCode=1; }).finally(() => server.kill());
