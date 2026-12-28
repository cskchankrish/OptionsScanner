/**
 * Darker text colours for the light theme (owner, 28-Dec-2026: the site opens light).
 *
 * The accent colours in the panels were picked for the dark theme and are too pale as text on white. In the light theme each
 * one is shown in a darker shade of the same hue. Only text changes: backgrounds, borders and chart marks keep their colour.
 * It works on the inline `color` that React writes (browsers store it as "color: rgb(...)"), so the panels stay as they are.
 * Every shade reads at 4.5:1 or better on white; test/lightInks.test.js checks that.
 */
export const LIGHT_INKS = {
  "#22c55e": "#15803d", "#16a34a": "#15803d", "#10b981": "#15803d", "#4ade80": "#15803d", // green
  "#ef4444": "#b91c1c", "#f87171": "#b91c1c",                                             // red
  "#d97706": "#b45309", "#f59e0b": "#b45309", "#fbbf24": "#b45309",                       // amber
  "#eab308": "#a16207", "#ca8a04": "#a16207",                                             // yellow
  "#f97316": "#c2410c", "#fb923c": "#c2410c", "#ea580c": "#c2410c",                       // orange
  "#38bdf8": "#0369a1", "#0ea5e9": "#0369a1", "#0284c7": "#0369a1",                       // sky
  "#06b6d4": "#0e7490", "#0891b2": "#0e7490",                                             // cyan
  "#3b82f6": "#1d4ed8", "#60a5fa": "#1d4ed8",                                             // blue
  "#a78bfa": "#6d28d9", "#8b5cf6": "#6d28d9", "#c084fc": "#6d28d9",                       // violet
  "#65a30d": "#4d7c0f",                                                                   // lime
  "#94a3b8": "#64748b", "#9ca3af": "#64748b", "#a3b3c7": "#64748b",                       // grey
};

const rgb = (hex) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(", ")})`;

/** One rule per colour. "; color:" and not "color:" alone, so background-color and border-color are left out. */
export const LIGHT_INKS_CSS = Object.entries(LIGHT_INKS).map(([from, to]) =>
  `[style^="color: ${rgb(from)}"],[style*="; color: ${rgb(from)}"]{color:${to} !important}text[fill="${from}"]{fill:${to}}`,
).join("\n");
