import crypto from 'node:crypto';

/**
 * Legacy shop fixtures expected by the E2E suite (menu items, prices, tables and the legacy staff logins).
 * The names and prices are preserved exactly from the original shop data the E2E script was written against.
 * These are test-only records and are created through the real API inside the isolated database.
 */
export const LEGACY_MENU = [
  ['Iced Caramel Macchiato', 'Drink', 160],
  ['Sizzling Brownie Sundae', 'Dessert', 240],
  ['Classic Belgian Waffle', 'Dessert', 180],
  ['Nutella Crepe', 'Dessert', 150],
  ['Mango Laban Cup', 'Dessert', 130],
  ['Saffron Rice Pudding', 'Dessert', 110],
  ['Chocolate Lava Cake', 'Dessert', 200],
  ['Strawberry Cheesecake', 'Dessert', 220],
  ['Cold Coffee', 'Drink', 120],
  ['Mint Lemonade', 'Drink', 90],
  ['Rose Falooda', 'Drink', 140],
  ['Oreo Shake', 'Drink', 170],
  ['Mango Shake', 'Drink', 160],
  ['Masala Chai', 'Drink', 40],
  ['Honey Pancakes', 'Dessert', 160],
  ['Fruit Salad Bowl', 'Dessert', 120],
  ['Vanilla Ice Cream Scoop', 'Dessert', 70],
  ['Kunafa Cheese Roll', 'Dessert', 190],
];

export const LEGACY_TABLES = ['T-1', 'T-2', 'T-3', 'T-4', 'T-5', 'T-6'];

// Synthetic per-process passwords: tests never use a password that ever existed in a real or default account.
const randomFixturePassword = () => `Fx!${crypto.randomBytes(9).toString('hex')}`;
export const LEGACY_PASSWORDS = { manager: randomFixturePassword(), cashier: randomFixturePassword() };

export const LEGACY_STAFF = [
  { name: 'Legacy Manager', email: 'manager@nexpos.com', password: LEGACY_PASSWORDS.manager, role: 'manager' },
  { name: 'Legacy Cashier', email: 'cashier@nexpos.com', password: LEGACY_PASSWORDS.cashier, role: 'cashier' },
];

export const LEGACY_STOCK_PER_ITEM = 50;
