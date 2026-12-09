'use strict';
// Categorías de Moodle cuyos cursos NO se usan (el cliente las marca como "Old").
// Por defecto 32 (categoría "Old" del Moodle de producción); configurable con
// MOODLE_EXCLUDED_CATEGORY_IDS (ids separados por coma; vacío = sin exclusiones).
function excludedCategoryIds() {
  const raw = process.env.MOODLE_EXCLUDED_CATEGORY_IDS;
  const list = (raw === undefined ? '32' : raw).split(',').map(s => parseInt(s.trim(), 10)).filter(Number.isInteger);
  return new Set(list);
}
module.exports = { excludedCategoryIds };
