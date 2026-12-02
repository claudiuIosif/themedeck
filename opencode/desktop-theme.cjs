/* OpenCode Desktop theme pack - ThemeDeck accents.
 * Registered through @opencode/plugin/gui so the colours are selectable in
 * Settings > Appearance > Theme. Each accent is also available to the Shell
 * picker through the installer's --accent flag.
 */
const { Plugin, Theme } = require("@opencode/plugin/gui")

const surfaces = {
  "background-base": "#1E2229",
  "background-weak": "#21252b",
  "background-strong": "#2E3439",
  "background-stronger": "#3A4049",
  "surface-base": "#2E3439",
  "surface-base-hover": "#3A4049",
  "surface-base-active": "#454C55",
  "surface-weak": "#2E3439",
  "surface-weaker": "#1E2229",
  "surface-strong": "#3A4049",
  "surface-raised-base": "#3A4049",
  "surface-raised-base-hover": "#454C55",
  "surface-raised-strong": "#454C55",
  "surface-raised-stronger": "#454C55",
  "surface-float-base": "#454C55",
  "surface-float-base-hover": "#4F5761",
  "surface-inset-base": "#1E2229",
  "border-base": "#454C55",
  "border-weak-base": "#3A4049",
  "border-strong-base": "#454C55",
  "border-focus": "#ED1515",
  "text-base": "#BBBBBB",
  "text-strong": "#FFFFFF",
  "text-weak": "#7F8C8D",
  "button-secondary-base": "#3A4049",
  "button-secondary-hover": "#454C55",
  "icon-base": "#BBBBBB",
  "icon-hover": "#FFFFFF",
  "syntax-comment": "#7F8C8D",
  "syntax-string": "#1ABC9C",
  "syntax-primitive": "#1D99F3",
  "syntax-property": "#F67400",
  "syntax-type": "#9B59B6",
  "syntax-constant": "#FDBC4B",
}

const accents = [
  ["red", "ThemeDeck (Red)", "#ED1515", "#C0392B"],
  ["blue", "ThemeDeck (Blue)", "#1D99F3", "#1ABC9C"],
  ["green", "ThemeDeck (Green)", "#44853A", "#1ABC9C"],
  ["purple", "ThemeDeck (Purple)", "#9B59B6", "#1D99F3"],
  ["orange", "ThemeDeck (Orange)", "#F67400", "#FDBC4B"],
  ["cyan", "ThemeDeck (Cyan)", "#1ABC9C", "#1D99F3"],
]

function variant(id, label, accent, info) {
  return {
    "$schema": "https://opencode.ai/desktop-theme.json",
    "name": label,
    "id": id,
    "light": {
      "palette": {
        "neutral": "#F6F5F4", "ink": "#1E2229",
        "primary": accent, "accent": accent,
        "success": "#44853A", "warning": "#FDBC4B",
        "error": "#C0392B", "info": info,
        "interactive": "#1D99F3",
        "diffAdd": "#1ABC9C", "diffDelete": "#F67400",
      },
    },
    "dark": {
      "palette": {
        "neutral": "#2E3439", "ink": "#BBBBBB",
        "primary": accent, "accent": accent,
        "success": "#44853A", "warning": "#FDBC4B",
        "error": "#C0392B", "info": info,
        "interactive": "#1D99F3",
        "diffAdd": "#1ABC9C", "diffDelete": "#F67400",
      },
      "overrides": {
        ...surfaces,
        "border-focus": accent,
        "text-interactive-base": accent,
        "button-primary-base": accent,
        "syntax-keyword": accent,
        "syntax-operator": info,
      },
    },
  }
}

module.exports = Plugin.define({
  setup(ctx) {
    for (const [id, label, accent, info] of accents)
      ctx.add(Theme, variant(id, label, accent, info))
  },
})
