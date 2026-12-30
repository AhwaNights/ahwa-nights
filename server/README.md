# Room server

Gives each host a five-letter code and passes messages between them and their guests. There are no accounts and no logs
of who played. The Cloudflare version also keeps the public list, and reports about players for 90 days. Restarting it ends the matches in progress.

- **Try it:** `npm ci`, then `npm start`. `npm test` checks the rules and the protection against misuse.
- **Cloudflare (the one we use):** `cloudflare/worker.js` does the same job on Cloudflare's free plan, one small object
  per room. It runs at `wss://ahwa-rooms.ahwanights.workers.dev`. Deploy with `npx wrangler deploy` in that folder; or save the repository secrets `CLOUDFLARE_API_TOKEN` and `REPORTS_PASSWORD` and run the "Room server"
  workflow on GitHub. Try it locally with `npx wrangler dev`, then
  `node test.js ws://localhost:8787`. The free plan's daily limits are enough for testing with friends.
- **Or host it yourself:** anywhere that runs Node 18+ or a Docker container and allows WebSockets. Run exactly **one** copy.
  Always use a secure `wss://` address, because voice and game messages pass through it.
- **Connect the game:** put the address in `project.godot` (`room_server="wss://..."`) before building, or in a file
  called `room_server.txt` next to the game. Without an address, the game hides room codes.
- **Settings** (environment variables): `PORT`, `MAX_ROOMS` (500), `MAX_WRONG_CODES` (12 a minute), `MAX_PER_ADDRESS` (24),
  `ADDRESS_HEADER` (the header in which your hosting service passes the player's address; without it, limits per player
  address are relaxed, because everyone appears to come from the service's proxy).
- **Traffic:** about 8 KB/s for each voice heard by each player. A 12-player table with one person talking uses about
  90 KB/s.
