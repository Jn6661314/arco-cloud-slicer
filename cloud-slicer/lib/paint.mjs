// Encode per-triangle filament slot assignments into the engine's FacetPaint format.
// Slot -> code: 1="4",2="8",3="C",4..17="<(slot-3) hex>C",18..32="<(slot-18) hex>FC".
export function slotCode(slot) {
  if (slot <= 2) return String(slot * 4);
  if (slot === 3) return 'C';
  if (slot <= 17) return (slot - 3).toString(16).toUpperCase() + 'C';
  return (slot - 18).toString(16).toUpperCase() + 'FC';
}

// assignments: array of {triangle, slot} for painted triangles (slot 1..32).
// triangleCount: total triangles in mesh. Returns engine FacetPaint with plain arrays (JSON-safe),
// or null when nothing is painted.
export function encodeFilamentPaint(assignments, triangleCount) {
  if (!Array.isArray(assignments) || !assignments.length) return null;
  const byTri = new Map();
  for (const a of assignments) {
    const t = Number(a.triangle), s = Number(a.slot);
    if (!Number.isInteger(t) || t < 0 || t >= triangleCount) continue;
    if (!Number.isInteger(s) || s < 1 || s > 32) continue;
    byTri.set(t, s); // later assignment wins
  }
  if (!byTri.size) return null;
  const triangles = [...byTri.keys()].sort((a, b) => a - b);
  let codes = '';
  const ends = [];
  for (const t of triangles) {
    codes += slotCode(byTri.get(t));
    ends.push(codes.length);
  }
  return { triangles, codes, ends };
}

// Build machine config additions required by multi-color slicing.
export function multicolorMachineConfig(slotCount, colors) {
  const n = Math.max(2, Math.min(32, slotCount));
  const palette = ['#FF5555', '#5555FF', '#55DD88', '#FFCC33', '#CC55FF', '#33CCDD', '#FF8800', '#EEEEEE'];
  const col = Array.from({ length: n }, (_, i) => colors?.[i] || palette[i % palette.length]);
  return { extruders: String(n), filament_colour: col, extruder_colour: col };
}
