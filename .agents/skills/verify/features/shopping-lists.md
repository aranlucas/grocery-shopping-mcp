# Shopping lists

A shopper saves a list, checks it against today's prices and stock, and swaps an item. A household shares a list, and only its members can open it.

## Sub-features

- Create, check and edit a list
- Swap an item that is out of stock
- Share with a household, join by code, lose access when removed
- An edit from an old version is refused

## How to get to it (user POV)

Ask the assistant to save a list, then "check my list". For sharing: "create a household and invite my partner".

## Driving it with the MCP Inspector

Preconditions: Doctor passed.

Save a list and check it. The whole milk was saved below today's price, the Fairlife milk is out of stock with one swap, and the herbs have no product.

```sh
new_shopper; use_tool set_preferred_store '{"storeId":"70500847"}'
use_tool create_shopping_list '{"name":"Check","items":[{"upc":"0001111042850","productName":"Whole milk","quantity":2,"price":3.99},{"upc":"0081121202230","productName":"Fairlife milk"},{"productName":"Herbs"}]}'
LIST=$(answer .result.structuredContent.listId)
use_tool check_shopping_list "$(jq -cn --arg list "$LIST" '{listId:$list}')"
answer_is "check" '[.result.structuredContent.items[].status] | join(" ")' "price_up out_of_stock needs_match"
answer_is "swap" '.result.structuredContent.items[1].swaps | map("\(.upc) saves \(.saving)") | join(" ")' "0001111041700 saves 0.8"
```

Swap the Fairlife milk. Only that item may change.

```sh
use_tool update_shopping_list "$(jq -cn --arg list "$LIST" --arg item "$(answer '.result.structuredContent.items[1].id')" '{listId:$list,change:[{itemId:$item,replacesUpc:"0081121202230",upc:"0001111041700",productName:"Kroger 2% Milk",price:3.99}]}')"
use_tool check_shopping_list "$(jq -cn --arg list "$LIST" '{listId:$list}')"
answer_is "after the swap" '[.result.structuredContent.items[] | "\(.productName) x\(.quantity) \(.status)"] | join(", ")' "Whole milk x2 price_up, Kroger 2% Milk x1 available, Herbs x1 needs_match"
```

Share a list. The partner cannot open it before joining, can edit it as a member, and loses it when removed.

```sh
new_shopper; OWNER=$SHOPPER; new_shopper; PARTNER=$SHOPPER; SHOPPER=$OWNER
use_tool manage_household '{"change":{"type":"create","name":"Maple Street","yourName":"Ann"}}'; HOME_ID=$(answer .result.structuredContent.household.id)
use_tool manage_household "$(jq -cn --arg id "$HOME_ID" '{change:{type:"invite",householdId:$id}}')"; INVITE=$(answer .result.structuredContent.invite.code)
use_tool create_shopping_list "$(jq -cn --arg id "$HOME_ID" '{name:"Shared",householdId:$id,items:[{productName:"Bread"}]}')"; LIST=$(answer .result.structuredContent.listId)
SHOPPER=$PARTNER; use_tool get_shopping_list "$(jq -cn --arg list "$LIST" '{listId:$list}')"; refused_with NOT_FOUND
use_tool manage_household "$(jq -cn --arg code "$INVITE" '{change:{type:"join",code:$code,yourName:"Bob"}}')"; answer_is "members" '[.result.structuredContent.household.members[].name] | sort | join(" ")' "Ann Bob"
MEMBER=$(answer '.result.structuredContent.household.members[] | select(.name == "Bob").id')
use_tool update_shopping_list "$(jq -cn --arg list "$LIST" '{listId:$list,expectedVersion:1,add:[{productName:"Jam"}]}')"
SHOPPER=$OWNER; use_tool get_shopping_list "$(jq -cn --arg list "$LIST" '{listId:$list}')"; answer_is "the owner sees" '.result.structuredContent | "v\(.version) \([.items[].productName] | join(" "))"' "v2 Bread Jam"
use_tool update_shopping_list "$(jq -cn --arg list "$LIST" '{listId:$list,expectedVersion:1,name:"Too late"}')"; refused_with VERSION_CONFLICT
use_tool manage_household "$(jq -cn --arg id "$HOME_ID" --arg member "$MEMBER" '{change:{type:"remove_member",householdId:$id,memberId:$member}}')"
SHOPPER=$PARTNER; use_tool get_shopping_list "$(jq -cn --arg list "$LIST" '{listId:$list}')"; refused_with NOT_FOUND
```

## Gotchas

- `SHOPPER` decides who calls. `new_shopper` sets it.
- `none_similar` for the whole milk is right: the cheaper milk is another kind.
