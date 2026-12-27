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
        assert.equal(await page.locator("h1").count(),1);
        if (width === 390 && screen === "analysis")
          await page.locator("button[aria-label*='theme']").first().click();
      }
    }
    await page.evaluate(() => { location.hash = "#/home"; });
    await page.getByRole("button", {name:"Wishlist locks",exact:true}).click();
    await page.locator(".lock-card .mechanism-tags button").first().click();
    assert.match(await page.locator(".collection-tabs .active").innerText(),/Wishlist/);
    await page.getByRole("button", {name:"Clear filters"}).click();
    assert.equal(await page.locator(".filter-bar select").nth(2).inputValue(),"All");
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
run().catch(error => { console.error(error); process.exitCode=1; }).finally(() => server.kill());
