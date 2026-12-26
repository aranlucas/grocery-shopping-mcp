# Meal plans

A shopper records what is in the pantry, saves a recipe, plans meals, reviews each ingredient, and gets one shopping list.

## Sub-features

- Pantry: add and use up
- Recipes: save, change, refuse an old version
- Plan: scale servings, review ingredients, prepare one list, prepare again without a second list

## How to get to it (user POV)

Ask the assistant to plan dinners for the week with what is at home.

## Driving it with the MCP Inspector

Preconditions: Doctor passed.

Fill the pantry and use some of it.

```sh
new_shopper; use_tool set_preferred_store '{"storeId":"70500847"}'
use_tool update_inventory '{"pantry":{"add":[{"name":"Eggs","quantity":12},{"name":"Oats"}]}}'
use_tool update_inventory '{"pantry":{"remove":[{"name":"eggs","quantity":5}]}}'
use_tool get_shopping_profile; answer_is "pantry" '[.result.structuredContent.pantry[] | "\(.name) \(.quantity)"] | sort | join(", ")' "Eggs 7, Oats 1"
```

Save a recipe and change it. A change from the old version must be refused.

```sh
use_tool save_recipe '{"title":"Porridge","ingredients":[{"name":"Milk","quantity":"1","unit":"cup"}],"steps":["Stir"]}'; RECIPE=$(answer .result.structuredContent.recipe.id)
use_tool save_recipe "$(jq -cn --arg id "$RECIPE" '{recipeId:$id,expectedVersion:1,title:"Warm porridge"}')"
use_tool save_recipe "$(jq -cn --arg id "$RECIPE" '{recipeId:$id,expectedVersion:1,title:"Too late"}')"; refused_with VERSION_CONFLICT
use_tool get_recipes; answer_is "recipes" '[.result.structuredContent.recipes[] | "\(.title) v\(.version)"] | join(", ")' "Warm porridge v2"
```

Plan porridge for four from a recipe for two. Preparing is refused until each ingredient has a choice. Then it saves one list, with only what must be bought, and writes nothing to the cart.

```sh
watch_cart
use_tool create_meal_plan '{"name":"Week","storeId":"70500847","meals":[{"name":"Porridge","baseServings":2,"servings":4,"ingredients":[{"name":"Milk","quantity":1,"unit":"gal"},{"name":"Oats","quantity":100,"unit":"g"}]}]}'; PLAN=$(answer .result.structuredContent.plan.id)
answer_is "scaled" '.result.content[0].text | [scan("(?:Milk|Oats): [0-9]+ [a-z]+")] | join(", ")' "Milk: 2 gal, Oats: 200 g"
use_tool prepare_meal_plan "$(jq -cn --arg id "$PLAN" '{planId:$id,expectedVersion:1}')"; answer_is "not reviewed" .result.structuredContent.error.message "Review every current ingredient before preparing the list."
use_tool update_meal_plan "$(jq -cn --arg id "$PLAN" '{planId:$id,expectedVersion:1,change:{type:"review_ingredient",key:"[\"milk\",\"gal\"]",choice:"buy",product:{upc:"0001111041700",productName:"Kroger 2% Milk",packages:2}}}')"
use_tool update_meal_plan "$(jq -cn --arg id "$PLAN" '{planId:$id,expectedVersion:2,change:{type:"review_ingredient",key:"[\"oats\",\"g\"]",choice:"pantry",pantryQuantity:200}}')"
use_tool prepare_meal_plan "$(jq -cn --arg id "$PLAN" '{planId:$id,expectedVersion:3}')"; answer_is "prepared" .result.structuredContent.plan.status prepared
use_tool prepare_meal_plan "$(jq -cn --arg id "$PLAN" '{planId:$id,expectedVersion:3}')"
use_tool get_shopping_list; answer_is "one list" '.result.structuredContent.lists | length' 1
use_tool get_shopping_list "$(jq -cn --arg list "$(answer '.result.structuredContent.lists[0].id')" '{listId:$list}')"; answer_is "to buy" '[.result.structuredContent.items[] | "\(.productName) x\(.quantity)"] | join(", ")' "Kroger 2% Milk x2"
cart_writes_are 0
```

## Gotchas

- An ingredient's key is its name and unit in lower case, as JSON: `["milk","gal"]`.
- The plan does not read the pantry by itself: the pantry has counts, a recipe has units.
