/** What a surface is made of, told from the words of a name (M43). */

export type SurfaceKind = "paint" | "metal" | "plastic" | "rubber" | "concrete";

/** The first match counts: a painted steel panel is paint, a rubber coated roller is rubber. */
const WORDS: [kind: SurfaceKind | null, words: RegExp][] = [
  [
    null,
    /\b(glass|lamp|light|led|glow|emissive|screen|display|decal|label|sticker|wood|plywood|cardboard|carton|paper|fabric|cloth|leather|linen|polyester|foam|rust|rusty|water)\b/,
  ],
  ["rubber", /\b(rubber|silicone|neoprene|belt|tire|tyre|gasket)\b/],
  ["paint", /\b(paint|painted|carpaint|powder|coated|coating|lacquer|enamel)\b/],
  ["plastic", /\b(plastic|abs|pvc|nylon|pom|polycarbonate|polypropylene|polyethylene|resin)\b/],
  ["concrete", /\b(concrete|cement|mortar|screed)\b/],
  [
    "metal",
    /\b(metal|steel|stainless|aluminum|aluminium|iron|brass|bronze|copper|chrome|titanium|nickel|zinc)\b/,
  ],
];

/**
 * The kind of surface a material's name speaks of; `null` for something else
 * (glass, wood, a label, …) and `undefined` when it says nothing about it.
 */
export function surfaceKindOfName(name: string): SurfaceKind | null | undefined {
  const words = name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[^A-Za-z]+/g, " ")
    .toLowerCase();
  return WORDS.find(([, pattern]) => pattern.test(words))?.[0];
}
