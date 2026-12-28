import test from "node:test";
import assert from "node:assert/strict";
import { LIGHT_INKS, LIGHT_INKS_CSS } from "../src/lightInks.js";

const luminance = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test("every light-theme text colour is readable on white and darker than the one it replaces", () => {
  for (const [from, to] of Object.entries(LIGHT_INKS)) {
    assert.ok(contrast(to, "#ffffff") >= 4.5, `${to} on white is ${contrast(to, "#ffffff").toFixed(2)}`);
    assert.ok(luminance(to) < luminance(from), `${to} is not darker than ${from}`);
    assert.ok(!(to in LIGHT_INKS), `${to} would be replaced again`);
  }
});

test("the rules touch text only, not backgrounds or borders", () => {
  assert.ok(LIGHT_INKS_CSS.includes('[style^="color: rgb(34, 197, 94)"],[style*="; color: rgb(34, 197, 94)"]{color:#15803d !important}'));
  assert.ok(LIGHT_INKS_CSS.includes('text[fill="#22c55e"]{fill:#15803d}'));
  for (const selector of LIGHT_INKS_CSS.match(/\[style[^\]]*\]/g)) assert.match(selector, /^\[style(\^="color: |\*="; color: )rgb\(\d+, \d+, \d+\)"\]$/);
});
