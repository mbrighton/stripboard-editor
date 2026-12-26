// The printed header and footer rules: the page's text goes into CSS strings
// safely, and browsers that cannot draw margin boxes get no rule at all.
const path = require("path");
const OUT = path.join(__dirname, "out");
const { pageFrameCss, cssString, supportsMarginBoxes, chromiumVersion } = require(path.join(OUT, "components/print/pageFrame.js"));

let failed = 0;
function ok(cond, label) {
  console.log(`  ${cond ? "ok  " : "FAIL"} ${label}`);
  if (!cond) failed++;
}
const CHROME = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
const OLD = CHROME.replace("159", "120");
const FIREFOX = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:130.0) Gecko/20100101 Firefox/130.0";
const SAFARI = "Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

console.log("\nprint header and footer");
ok(chromiumVersion(CHROME) === 159 && chromiumVersion(FIREFOX) === null && chromiumVersion(SAFARI) === null, "reads the Chromium version, and only that");
ok(supportsMarginBoxes(CHROME) && !supportsMarginBoxes(OLD) && !supportsMarginBoxes(FIREFOX) && !supportsMarginBoxes(SAFARI), "margin boxes are used from Chromium 131 only");
ok(pageFrameCss("Amp", "Dec 16, 2026, 3:00 PM", FIREFOX) === "", "other browsers get no rule, so their margin stays 0");
const css = pageFrameCss("Amp", "Dec 16, 2026, 3:00 PM", CHROME);
ok(css.includes('content: "Amp"') && css.includes('"Printed Dec 16, 2026, 3:00 PM"') && css.includes('"Page " counter(page) " of " counter(pages)'), "name, print time and page X of Y");
ok(cssString('a"b\\c\nd') === 'a\\"b\\\\c d', "quotes, backslashes and newlines are made safe");
ok(cssString("x".repeat(200)).length === 80, "a long name is cut");
const evil = pageFrameCss('"; } body { display:none } /*', "now", CHROME);
ok((evil.match(/@page/g) ?? []).length === 1 && !/content: ""; \}/.test(evil) && evil.includes('\\"; } body'), "a hostile name cannot end the string");
console.log(failed === 0 ? "\nall passed" : `\n${failed} checks FAILED`);
process.exit(failed === 0 ? 0 : 1);
