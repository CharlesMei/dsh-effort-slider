/** Public, persisted appearance values. Codex glow is the default appearance. */
export const SLIDER_STYLES = [
  'fire', 'native', 'claude', 'ripple', 'codex',
  'aurora', 'pixel', 'coral', 'inset', 'orbit', 'glass',
  'vinyl', 'ink', 'tide', 'origami',
] as const
export type SliderStyle = (typeof SLIDER_STYLES)[number]
export const DEFAULT_SLIDER_STYLE: SliderStyle = 'codex'

/** Styles that render a compact host-themed card instead of the wide fire panel. */
export function isCompactSliderStyle(style: SliderStyle): boolean {
  return style === 'claude' || style === 'ripple' || style === 'codex'
    || style === 'aurora' || style === 'pixel' || style === 'coral'
    || style === 'inset' || style === 'orbit' || style === 'glass'
    || style === 'vinyl' || style === 'ink' || style === 'tide' || style === 'origami'
}

export function normalizeSliderStyle(value: unknown): SliderStyle {
  return SLIDER_STYLES.find((style) => style === value) ?? DEFAULT_SLIDER_STYLE
}
