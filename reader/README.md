# Fire & Fork video reader

Small service that opens a TikTok / Instagram / YouTube / Facebook / Pinterest video and
returns its caption, subtitles, a speech transcript and 8 frames. The app's Supabase
function sends those to Claude, which reads on-screen text, picks the dish photo and
writes the recipe.

Approach adapted from Pick-a-Recipe (https://github.com/pickeld/pick-a-recipe, MIT).

## Deploy on Render (free)
1. Push this repo to GitHub.
2. Render → New → Blueprint → pick the repo. It reads `render.yaml`.
3. Optional: set `TRANSCRIBE_API_KEY` to a free Groq API key (console.groq.com) so
   spoken recipes get transcribed. Without it, captions, subtitles and frames still work.
4. Copy the service URL and the generated `READER_SECRET`, then in Supabase →
   Edge Functions → Secrets add `READER_URL` and `READER_SECRET`.

Optional env: `YTDLP_COOKIES` (Netscape cookies text) helps with Instagram posts that
need a login. `MAX_VIDEO_SECONDS` (default 900), `FRAME_COUNT` (default 8).
