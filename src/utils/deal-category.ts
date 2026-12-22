type CategoryPattern = { category: KeywordCategory; pattern: RegExp };

type TitledDeal = { title: string };

type CategoryKeywordsEntry = [KeywordCategory, string[]];

/**
 * Deterministic keyword classifier that groups weekly-deal titles into meal-
 * planning categories. Neither deal source carries reliable category data:
 * the primary DACS print-ad path has no department field at all, and the
 * Product Search fallback's `categories` field is dropped before this point.
 */

export const DEAL_CATEGORIES = [
  "Meat & Seafood",
  "Produce",
  "Dairy & Eggs",
  "Bakery",
  "Frozen",
  "Pantry, Snacks & Beverages",
  "Household & Personal Care",
  "Other",
] as const;

export type DealCategory = (typeof DEAL_CATEGORIES)[number];

type KeywordCategory = Exclude<DealCategory, "Other">;

type IngredientCategory = Exclude<KeywordCategory, "Household & Personal Care">;

/**
 * Checked before CATEGORY_KEYWORDS: names whose ingredient words point to another
 * category, such as potato chips, chocolate oranges and cleansing water.
 */
const SPECIFIC_KEYWORDS: Array<CategoryKeywordsEntry> = [
  [
    "Household & Personal Care",
    [
      "cleansing",
      "shampoo",
      "conditioner",
      "lotion",
      "deodorant",
      "antiperspirant",
      "toothpaste",
      "hair color",
      "soap",
      "supplement",
      "vitamins",
      "pepto bismol",
      "detergent",
      "paper towels",
      "bath tissue",
      "trash bags",
      "batteries",
      "bakeware",
      "charcoal",
      "gift bags",
      "gift wrap",
      "ornaments",
      "christmas lights",
      "hot wheels",
    ],
  ],
  ["Bakery", ["croissant", "croissants"]],
  ["Frozen", ["ice cream", "pizza", "pot pie", "frozen vegetables", "frozen fruit"]],
  [
    "Pantry, Snacks & Beverages",
    [
      "chips",
      "chocolate",
      "crackers",
      "cookies",
      "juice",
      "broth",
      "soup",
      "pancake",
      "condensed milk",
    ],
  ],
];

const CATEGORY_KEYWORDS: Record<IngredientCategory, string[]> = {
  "Meat & Seafood": [
    "chicken",
    "beef",
    "pork",
    "turkey",
    "ham",
    "bacon",
    "sausage",
    "steak",
    "steaks",
    "ribs",
    "brisket",
    "ground beef",
    "flank",
    "sirloin",
    "wing",
    "wings",
    "meat",
    "salmon",
    "shrimp",
    "seafood",
    "fish",
    "tilapia",
    "cod",
    "crab",
    "tuna",
    "franks",
    "hot dog",
    "hot dogs",
    "pepperoni",
    "ribeye",
    "roast",
    "roasts",
    "ground chuck",
    "lobster",
    "meatballs",
    "smokies",
  ],
  Produce: [
    "apple",
    "apples",
    "banana",
    "bananas",
    "orange",
    "oranges",
    "grape",
    "grapes",
    "berry",
    "berries",
    "strawberry",
    "strawberries",
    "blueberry",
    "blueberries",
    "raspberry",
    "raspberries",
    "blackberry",
    "blackberries",
    "mandarins",
    "pomegranate",
    "pomegranates",
    "melon",
    "watermelon",
    "cherry",
    "cherries",
    "plum",
    "plums",
    "peach",
    "peaches",
    "pear",
    "pears",
    "lemon",
    "lemons",
    "lime",
    "limes",
    "avocado",
    "avocados",
    "tomato",
    "tomatoes",
    "potato",
    "potatoes",
    "onion",
    "onions",
    "pepper",
    "peppers",
    "lettuce",
    "spinach",
    "broccoli",
    "carrot",
    "carrots",
    "cucumber",
    "cucumbers",
    "zucchini",
    "squash",
    "corn",
    "mushroom",
    "mushrooms",
    "celery",
    "cabbage",
    "kale",
    "produce",
    "vegetable",
    "vegetables",
    "fruit",
    "salad",
  ],
  "Dairy & Eggs": [
    "milk",
    "cheese",
    "yogurt",
    "yoghurt",
    "egg",
    "eggs",
    "butter",
    "creamer",
    "cottage cheese",
    "sour cream",
    "half and half",
    "eggnog",
  ],
  Bakery: [
    "bread",
    "bun",
    "buns",
    "bagel",
    "bagels",
    "muffin",
    "muffins",
    "cake",
    "donut",
    "donuts",
    "tortilla",
    "tortillas",
    "roll",
    "rolls",
    "pastry",
    "bakery",
    "pie crust",
    "pie",
    "cupcakes",
    "cheesecake",
    "biscuits",
  ],
  Frozen: [
    "frozen",
    "ice cream",
    "popsicle",
    "popsicles",
    "ice pop",
    "ice pops",
    "waffle",
    "waffles",
    "entree",
    "pizza",
    "pot pie",
  ],
  "Pantry, Snacks & Beverages": [
    "soda",
    "cola",
    "water",
    "juice",
    "coffee",
    "tea",
    "cereal",
    "pasta",
    "rice",
    "sauce",
    "chip",
    "chips",
    "cracker",
    "crackers",
    "snack",
    "snacks",
    "cookie",
    "cookies",
    "candy",
    "soup",
    "beer",
    "wine",
    "seltzer",
    "sports drink",
    "energy drink",
    "drink",
    "drinks",
    "ketchup",
    "mustard",
    "mayo",
    "oil",
    "spice",
    "granola",
    "nuts",
    "chard",
    "sauvignon",
    "pinot",
    "doritos",
    "pepsi",
    "powerade",
    "vitaminwater",
    "body armor",
    "frappuccino",
    "canada dry",
    "ramen",
    "chow mein",
    "trail mix",
    "frito-lay",
    "sparkling ice",
    "7up",
    "k-cups",
    "knorr",
    "chef boyardee",
    "ranch style",
    "sugar",
    "syrup",
    "morsels",
    "stuffing",
    "ruffles",
    "twizzlers",
    "reese's",
    "mixers",
    "cider",
    "cabernet",
    "merlot",
    "chardonnay",
    "prosecco",
    "whiskey",
    "whisky",
    "bourbon",
    "vodka",
    "tequila",
    "brandy",
    "heineken",
    "michelob",
    "white claw",
    "elysian",
  ],
};

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

const CATEGORY_PATTERNS: Array<CategoryPattern> = [
  ...SPECIFIC_KEYWORDS,
  // SAFETY: CATEGORY_KEYWORDS is a module-owned literal with exactly the finite IngredientCategory keys and string-array values.
  ...(Object.entries(CATEGORY_KEYWORDS) as Array<CategoryKeywordsEntry>),
].map(([category, keywords]) => ({
  category,
  pattern: new RegExp(`\\b(?:${keywords.map(escapeRegExp).join("|")})\\b`),
}));

function normalizeTitle(title: string): string {
  return title
    .normalize("NFD")
    .replaceAll(/[\u0300-\u036F]/g, "")
    .toLowerCase();
}

/** Deals in meal-planning order: dinner ingredients before drinks and household goods. */
export function sortDealsByCategory<T extends TitledDeal>(deals: readonly T[]) {
  return deals
    .map((deal) => ({ ...deal, category: classifyDealCategory(deal.title) }))
    .toSorted((a, b) => DEAL_CATEGORIES.indexOf(a.category) - DEAL_CATEGORIES.indexOf(b.category));
}

export function classifyDealCategory(title: string): DealCategory {
  const normalized = normalizeTitle(title);

  for (const { category, pattern } of CATEGORY_PATTERNS) {
    if (pattern.test(normalized)) {
      return category;
    }
  }

  return "Other";
}
