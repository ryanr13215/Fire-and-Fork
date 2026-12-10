# Database objects added from chat (applied directly to the meal-planner project)
- recipes, meal_plan, shopping_items (per-user, RLS)
- recipe-images storage bucket (public)
- discover_feed: shared recipe feed per cooker, newest on top, never pruned
- add_to_feed(method, recipes) RPC (service role only)
- app_config: cron_key used by the weekly refresh
- pg_cron jobs weekly-recipes-<cooker>: Sundays 10:00–10:40 UTC, call recipe-ai {action: refresh}
- profiles (display name, invite code), friendships, cooks (I made this + rating + note)
- RPCs: request_friend(email), accept_invite(code), friend_signals(keys) — signed-in users only
- Discover is read-only from the app: new recipes come only from the Sunday job (one AI pull per week)
