// Unit conversion utilities for Recipe <-> Inventory ingredient tracking

const UNIT_ALIASES = {
  g: 'g',
  gm: 'g',
  gms: 'g',
  gram: 'g',
  grams: 'g',
  kg: 'kg',
  kgs: 'kg',
  kilogram: 'kg',
  kilograms: 'kg',
  ml: 'ml',
  milliliter: 'ml',
  milliliters: 'ml',
  millilitre: 'ml',
  millilitres: 'ml',
  l: 'litre',
  lt: 'litre',
  ltr: 'litre',
  ltrs: 'litre',
  litre: 'litre',
  litres: 'litre',
  liter: 'litre',
  liters: 'litre',
  piece: 'piece',
  pieces: 'piece',
  pc: 'piece',
  pcs: 'piece',
  nos: 'piece',
  no: 'piece',
  unit: 'piece',
  units: 'piece',
  ea: 'piece',
  each: 'piece',
  portion: 'piece',
  portions: 'piece',
  slice: 'piece',
  slices: 'piece',
  pkt: 'piece',
  packet: 'piece',
  packets: 'piece',
  box: 'piece',
  boxes: 'piece',
};

const UNIT_META = {
  g: { dimension: 'weight', toBase: 1, label: 'g' },
  kg: { dimension: 'weight', toBase: 1000, label: 'kg' },
  ml: { dimension: 'volume', toBase: 1, label: 'ml' },
  litre: { dimension: 'volume', toBase: 1000, label: 'litre' },
  piece: { dimension: 'count', toBase: 1, label: 'piece' },
};

export const SUPPORTED_RECIPE_UNITS = ['g', 'kg', 'ml', 'litre', 'piece'];

export function normalizeUnit(unit) {
  if (!unit || typeof unit !== 'string') return 'piece';
  const key = unit.trim().toLowerCase();
  return UNIT_ALIASES[key] || key;
}

export function getUnitDimension(unit) {
  const norm = normalizeUnit(unit);
  return UNIT_META[norm]?.dimension || null;
}

export function areUnitsCompatible(fromUnit, toUnit) {
  const fromNorm = normalizeUnit(fromUnit);
  const toNorm = normalizeUnit(toUnit);
  if (fromNorm === toNorm) return true;
  const fromDim = getUnitDimension(fromNorm);
  const toDim = getUnitDimension(toNorm);
  return Boolean(fromDim && toDim && fromDim === toDim);
}

export function roundStock(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 10000) / 10000;
}

export function convertQuantity(quantity, fromUnit, toUnit) {
  const qty = Number(quantity);
  if (!Number.isFinite(qty) || qty < 0) {
    throw new Error(`Invalid quantity: ${quantity}`);
  }
  const fromNorm = normalizeUnit(fromUnit);
  const toNorm = normalizeUnit(toUnit);

  if (fromNorm === toNorm) {
    return roundStock(qty);
  }

  const fromMeta = UNIT_META[fromNorm];
  const toMeta = UNIT_META[toNorm];

  if (!fromMeta || !toMeta) {
    throw new Error(`Unsupported unit conversion from "${fromUnit}" to "${toUnit}"`);
  }
  if (fromMeta.dimension !== toMeta.dimension) {
    throw new Error(
      `Incompatible units: cannot convert "${fromUnit}" (${fromMeta.dimension}) to "${toUnit}" (${toMeta.dimension})`
    );
  }

  const baseValue = qty * fromMeta.toBase;
  return roundStock(baseValue / toMeta.toBase);
}

export function getCompatibleUnitsForInventoryUnit(inventoryUnit) {
  const dim = getUnitDimension(inventoryUnit);
  if (dim === 'weight') return ['g', 'kg'];
  if (dim === 'volume') return ['ml', 'litre'];
  return ['piece'];
}
