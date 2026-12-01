/* Live site check: opens each page of the live site on a desktop and an
   iPhone, the way a visitor gets it, and fails if something is broken:
   a page that doesn't load, a script error, missing content, text you
   can't read (e.g. black on black), a dead link on the site, or a sign-up
   form that's gone or whose server doesn't answer. Sign-ups are never sent.

   Run by .github/workflows/site-check.yml every morning and after every
   push to main; a failure opens an issue (GitHub emails it) and the issue
   is closed again when the site passes.

   Config: site-check.json next to this script ({ pages: [...] }).
   Each page: { url, expect: [{ selector, min }], signup: true }.
   Usage: node scripts/site-check.js [config.json] */
var playwright = require("playwright");
var fs = require("fs");
var path = require("path");

var configFile = process.argv[2] || path.join(__dirname, "site-check.json");
var config = JSON.parse(fs.readFileSync(configFile, "utf8"));
var DEVICES = [
  ["desktop", { viewport: { width: 1440, height: 900 } }],
  ["iPhone", playwright.devices["iPhone 13"]]
];
var problems = [];
var passed = [];
fs.mkdirSync("site-check", { recursive: true });

function fail(where, what) { problems.push(where + ": " + what); }

/* Text that is (nearly) the same colour as what's behind it, e.g. black on
   black. Walks up from each text element to the first solid background. */
function unreadableText() {
  function rgb(c) {
    var m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    var p = m[1].split(/[ ,\/]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  }
  function lum(c) {
    return [c.r, c.g, c.b].map(function (v) {
      v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    }).reduce(function (s, v, i) { return s + v * [0.2126, 0.7152, 0.0722][i]; }, 0);
  }
  function behind(el) {
    for (var e = el; e; e = e.parentElement) {
      var cs = getComputedStyle(e);
      if (cs.backgroundImage !== "none" || e.tagName === "VIDEO" || e.tagName === "IMG") return null; // over a picture: can't judge
      var c = rgb(cs.backgroundColor);
      if (c && c.a > 0.5) return c;
    }
    return { r: 255, g: 255, b: 255, a: 1 }; // browsers default to white
  }
  var bad = [], checked = 0;
  var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  var seen = new Set();
  while (walker.nextNode() && checked < 400) {
    var t = walker.currentNode;
    var el = t.parentElement;
    if (!el || seen.has(el) || !t.textContent.trim()) continue;
    seen.add(el);
    var cs = getComputedStyle(el);
    var box = el.getBoundingClientRect();
    if (cs.visibility === "hidden" || cs.display === "none" || parseFloat(cs.opacity) === 0 || !box.width || !box.height) continue;
    // anything faded out by an ancestor (menus, hover titles) isn't on show
    var hidden = false;
    for (var a = el; a; a = a.parentElement) {
      var acs = getComputedStyle(a);
      if (parseFloat(acs.opacity) < 0.05 || acs.visibility === "hidden") { hidden = true; break; }
    }
    if (hidden) continue;
    checked++;
    var fg = rgb(cs.color), bg = behind(el);
    if (!fg || !bg || fg.a < 0.2) continue;
    var l1 = lum(fg), l2 = lum(bg);
    var ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    if (ratio < 1.6) bad.push('"' + t.textContent.trim().slice(0, 40) + '" (' + cs.color + " on " + "rgb(" + bg.r + ", " + bg.g + ", " + bg.b + "))");
  }
  return { checked: checked, bad: bad };
}


/* A frame's script can hang (video players, ads): give up on it after 10s */
function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise(function (_, reject) { setTimeout(function () { reject(new Error("timed out")); }, ms); })]);
}

(async function () {
  var browser = await playwright.chromium.launch();
  var links = new Set();
  var signupUrls = new Set();
  var origin = new URL(config.pages[0].url).origin;

  for (var d = 0; d < DEVICES.length; d++) {
    for (var i = 0; i < config.pages.length; i++) {
      var spec = config.pages[i];
      var where = spec.url + " (" + DEVICES[d][0] + ")";
      console.log("checking " + where);
      var context = await browser.newContext(DEVICES[d][1]);
      var page = await context.newPage();
      var errors = [];
      page.on("pageerror", function (e) { errors.push(e.message); });
      try {
        var res = await page.goto(spec.url, { waitUntil: "load", timeout: 45000 });
        if (!res || res.status() >= 400) fail(where, "page answered " + (res ? res.status() : "nothing"));
      } catch (e) {
        fail(where, "page didn't load (" + e.message.split("\n")[0] + ")");
        await context.close();
        continue;
      }
      await page.waitForTimeout(spec.wait || 4000);

      for (var k = 0; k < (spec.expect || []).length; k++) {
        var ex = spec.expect[k];
        var n = await page.locator(ex.selector).count();
        if (n < (ex.min || 1)) fail(where, "expected at least " + (ex.min || 1) + " of " + ex.selector + ", found " + n);
      }
      if (errors.length) fail(where, "script error: " + errors.slice(0, 3).join(" | "));

      // Check every frame: some sites (eltio.studio) show their page in an iframe
      var text = { checked: 0, bad: [] };
      for (var f of page.frames()) {
        try {
          var ft = await withTimeout(f.evaluate(unreadableText), 10000);
          text.checked += ft.checked; text.bad = text.bad.concat(ft.bad);
        } catch (e) {}
      }
      if (text.checked === 0) fail(where, "no visible text at all");
      if (text.bad.length) fail(where, text.bad.length + " bits of text can't be seen against their background, e.g. " + text.bad.slice(0, 3).join("; "));

      if (spec.signup) {
        var forms = await page.locator("form[data-signup]").count();
        if (!forms) fail(where, "sign-up form is missing");
        var su = await page.evaluate(function () {
          var s = [].slice.call(document.scripts).map(function (x) { return x.src; }).filter(function (s) { return /signup\.js/.test(s); })[0];
          return s || null;
        });
        if (su) signupUrls.add(su);
      }

      var hrefs = [];
      for (var f2 of page.frames()) {
        try {
          hrefs = hrefs.concat(await withTimeout(f2.evaluate(function () {
            return [].slice.call(document.querySelectorAll("a[href]")).map(function (a) { return a.href; });
          }), 10000));
        } catch (e) {}
      }
      hrefs.forEach(function (h) {
        var u = new URL(h);
        if (u.origin === origin && !/^(mailto|tel):/.test(h)) { u.hash = ""; links.add(u.href); }
      });

      await withTimeout(page.screenshot({ path: "site-check/" + i + "-" + DEVICES[d][0] + ".png" }), 20000).catch(function () {});
      if (!problems.some(function (p) { return p.indexOf(where) === 0; })) passed.push(where + ": OK (" + text.checked + " bits of text readable)");
      await context.close();
    }
  }

  // Links on the site go somewhere
  var api = await playwright.request.newContext();
  console.log("checking " + links.size + " links");
  for (var link of links) {
    try {
      var r = await api.get(link, { timeout: 30000, maxRedirects: 5 });
      if (r.status() >= 400) fail(link, "link on the site answers " + r.status());
    } catch (e) { fail(link, "link on the site doesn't answer"); }
  }

  // Sign-up forms: their server answers (GET only, nothing is sent)
  for (var s of signupUrls) {
    try {
      var js = await (await api.get(s)).text();
      var m = js.match(/https:\/\/script\.google\.com\/macros\/s\/[^'"]+\/exec/);
      if (!m) { fail(s, "sign-up script has no form server address"); continue; }
      var g = await api.get(m[0], { timeout: 30000, maxRedirects: 5 });
      if (g.status() >= 500 || g.status() === 404) fail(s, "sign-up form server answers " + g.status());
      else passed.push("sign-up form server answers " + g.status());
    } catch (e) { fail(s, "sign-up form server doesn't answer"); }
  }
  await browser.close();

  var report = (problems.length ? "## Broken\n\n" + problems.map(function (p) { return "- " + p; }).join("\n") + "\n\n" : "## All good\n\n") +
    "## Checked\n\n" + passed.map(function (p) { return "- " + p; }).join("\n") + "\n- " + links.size + " links on the site\n";
  fs.writeFileSync("site-check/report.md", report);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  console.log(report);
  process.exit(problems.length ? 1 : 0);
})();
