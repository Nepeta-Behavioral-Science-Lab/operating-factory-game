# Icon packs (icon mods)

Version: 2026-12-15 V2

Players can switch the game's machine and product pictures under **Icons** (圖示) in the menu.
The picker is always shown and lists **Classic** plus every installed pack. The choice is kept
in the browser. A pack may leave pictures out; the classic picture is used for each one missing.

## What a pack contains

```
src/client/assets/icon-packs/<pack-id>/
  pack.json                         name in English and Chinese, optional credit
  machines/<id>-<size>.webp         square view of each machine
  machines/<id>-horizontal-<size>.webp, <id>-vertical-<size>.webp
                                    long machines, as drawn on the board in each orientation
  items/<id>-<size>.webp            products and materials
```

`scripts/icon-pack/icons.json` lists all 96 pictures (32 machines, 38 items, and the horizontal
and vertical views of the 13 rectangular machines), with a subject description, the shape of the
canvas and the sizes needed. Regenerate it after adding machines or items with
`npm run icons:list`.

## Making a pack

1. Draw one picture per entry of `icons.json` and save it as
   `<source-folder>/<file>.png`, for example `art/machines/melter.png`,
   `art/machines/welder-horizontal.png`, `art/items/bolt.png`. Keep source pictures outside the
   repository; only the converted files are committed.
2. Convert them:

   ```
   npm run icons:build -- <pack-id> <source-folder> "English name" "中文名稱" "credit"
   ```

   The script removes the background, trims the picture, fits it into the same canvas shapes as
   the classic pack and writes every size as WebP. A transparent background is kept as it is. A
   flat background is removed: a saturated key colour such as magenta (#FF00FF) everywhere,
   including holes inside the subject; white or grey only where it touches the edges.
3. Run the game (`npm run dev`), open the menu and choose the pack under **Icons**.

## Prompt for an image model

The pictures should share one style. A prompt that works for each entry, with `{subject}` taken
from `icons.json`:

> Game icon of {subject}. Isometric three-quarter view, single object, centred, no text, no
> labels, no shadow on the ground. Consistent style for a set of factory game icons: clean
> outlines, flat colours with soft shading, friendly and readable at 32 pixels. Background:
> solid flat magenta #FF00FF filling the whole image (or a transparent background if supported).

Use a 1:1 image for square views. For the long views, use the nearest aspect ratio to the
entry's `width` and `height` (for example 3:2, 2:1 or 4:1), laid out in the stated direction.
