// Local catalog data: creature icons/rarity, cooked recipe icons/names and
// cooking ingredient tags, generated from the dotgg.gg Petit Planet data dump.
// Icons live under server/data/ui/creatures and server/data/ui/food and are
// served by page.js.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');

function loadMap(name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, name), 'utf8'));
  } catch {
    return {};
  }
}

const CREATURES = loadMap('creature-catalog.json');
const FOODS = loadMap('food-catalog.json');
const INGREDIENTS = loadMap('ingredient-catalog.json');
const ZH_NAMES = loadMap('zh-names.json');

// Attach official Simplified Chinese display names alongside the original
// English `name` fields (internal tag/regex matching still uses `name`).
for (const table of [CREATURES, FOODS, INGREDIENTS]) {
  for (const [id, entry] of Object.entries(table)) {
    if (entry && typeof entry === 'object') entry.nameZh = ZH_NAMES[id] || entry.nameZh || null;
  }
}

export function nameZhOf(configId) {
  if (configId === null || configId === undefined) return null;
  return ZH_NAMES[String(configId)] || null;
}

export function creatureInfo(configId) {
  if (configId === null || configId === undefined) return null;
  return CREATURES[String(configId)] || null;
}

export function foodInfo(configId) {
  if (configId === null || configId === undefined) return null;
  return FOODS[String(configId)] || null;
}

export function foodCatalogList() {
  return Object.entries(FOODS)
    .map(([configId, info]) => ({ configId: Number(configId), ...info }))
    .filter((f) => Number.isFinite(f.configId))
    .sort((a, b) => String(a.nameZh || a.name || '').localeCompare(String(b.nameZh || b.name || ''), 'zh-CN'));
}

export function ingredientInfo(configId) {
  if (configId === null || configId === undefined) return null;
  return INGREDIENTS[String(configId)] || null;
}

export function rarityStars(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '';
  return '★'.repeat(Math.max(1, Math.min(5, Math.round(n))));
}

function normToken(s) {
  let t = String(s || '').toLowerCase().trim().replace(/-/g, ' ').replace(/\s+/g, ' ');
  if (t === 'vegetable') t = 'vegetables';
  return t;
}

// "Fish (Rare) + Freshwater Fish + Shellfish + Mushroom" ->
// [{ alternatives:['fish'], grade:2 }, { alternatives:['freshwater fish'], grade:null }, ...]
export function parseIngredientSlots(text) {
  const slots = [];
  for (const raw of String(text || '').split('+')) {
    let part = raw.trim();
    if (!part) continue;
    let grade = null;
    const m = part.match(/^(.*?)\s*\((Rare|Stellar|Uncommon)\)\s*$/i);
    if (m) {
      part = m[1].trim();
      grade = /^rare$/i.test(m[2]) ? 2 : /^stellar$/i.test(m[2]) ? 3 : 1;
    }
    const alternatives = part.split('/').map(normToken).filter(Boolean);
    if (!alternatives.length) continue;
    const suffix = grade === 2 ? ' (Rare)' : grade === 3 ? ' (Stellar)' : '';
    slots.push({ label: part + suffix, alternatives, grade });
  }
  return slots;
}

export function ingredientMatchesSlot(ing, slot) {
  if (!ing || !slot || !Array.isArray(slot.alternatives)) return false;
  const name = String(ing.name || '');
  for (const alt of slot.alternatives) {
    if (Array.isArray(ing.tags) && ing.tags.includes(alt)) return true;
    if (alt && name) {
      const esc = alt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(^|[^a-z])${esc}([^a-z]|$)`, 'i').test(name)) return true;
    }
  }
  return false;
}
