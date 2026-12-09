# Fire & Fork

Weekly dinner planner: viral recipes by cooker (Blackstone, smoker, grill, oven, stovetop),
a weekly plan, and an auto-built shopping list. Live at https://fire-and-fork-meals.netlify.app

- `site/` — the phone app (installable web app), hosted on Netlify
- `supabase/recipe-ai/` — Supabase Edge Function: recipe discovery, link/video import, photos
- `reader/` — video reader service (yt-dlp + transcription + frames), hosted on Render via `render.yaml`

Video pipeline approach adapted from Pick-a-Recipe (https://github.com/pickeld/pick-a-recipe, MIT).
