/** What `Astro.slots` offers, as this needs it. */
interface Slots {
  has(name: string): boolean;
  render(name: string): Promise<string>;
}

/**
 * What a component was given for a slot, as HTML, or "" where that comes to nothing. For whatever a
 * component draws only around a filled slot: a wrapper, a rule, an icon, words of its own instead.
 *
 * `Astro.slots.has(name)` answers another question: whether the page wrote the slot at all. In
 * `{late && <p slot="why">…</p>}` it did, late or not, so a wrapper that asks `has` is drawn empty,
 * and what it stands in for is lost (githost#470). scripts/sources.ts refuses `slots.has` elsewhere.
 *
 * Draw what it answers, once, with `set:html`, and no `<slot>` as well: a script the slot brings is
 * sent the first time it's rendered, and a second rendering goes without it.
 */
export async function filled(slots: Slots, name = "default"): Promise<string> {
  if (!slots.has(name)) return "";
  const html = await slots.render(name);
  return html.trim() === "" ? "" : html;
}
