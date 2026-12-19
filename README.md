# Factory Ops

<a href="https://omfactory.managist.today/" target="_blank" rel="noopener noreferrer">Play the live demo</a> (Ctrl-click or ⌘-click for a new tab) · [繁體中文](README.zh-TW.md)

Factory Ops is a browser game for teaching operations management. Students lay out machines and conveyors, then watch how a change at one workstation affects throughput, work in progress, lead time, and profit. The interface and lessons are available in English and Traditional Chinese.

| Mode | What you can do | Where it runs |
| --- | --- | --- |
| Practice path | Work through seven guided challenges, from finding a bottleneck to shipping defect-free goods. Instructors can preview all levels by adding `?all` to the game URL. | Browser |
| Free play | Build a factory at your own pace. Progress is saved in the browser. Use **Export save** to move a factory to another device. | Browser |
| Competition | Host a timed room for individuals or teams. Rank factories by net worth, profit, throughput, quality, inventory efficiency or delivery performance. Share a join code or QR code and export the results as CSV. Large-event campaigns combine standings across rooms. | Cloudflare Worker and Durable Objects |

The main menu opens separate screens for joining, hosting, and practice. On the host dashboard, **Cancel competition** closes the old join code and discards the standings. Cancelling removes the QR code and room number from the dashboard. The menu enables **Open dashboard** only for a saved competition that still exists and has not been cancelled. After Start, the host must type the full competition code. **Edit settings and create replacement** copies the settings into a new setup with a new join code.

In Free Play and Competition, **Start tier** sets the starting cash and research. **Max tier** sets the highest tier players can unlock. Set both to Tier 2 for an electronics run where Floor 3 stays closed. Floor 1 remains available to supply parts.

For lesson planning, the [production capacity table](docs/120226-v03-production-capacity.md) gives gross output and expected good units per minute for each machine and upgrade level.

## Classroom tools in this checkout

For a layout challenge, start with **Standard**. Students can inspect machine states, utilisation, queues and their own trends. They must decide what to change. **Examination** also removes historical charts and computed utilisation, leaving observed times. **Guided** adds station navigation, heatmaps, a Little’s Law check, capacity and unit-cost planning, upgrade previews and comparisons. The full analysis opens for debriefing after a competition. Instructors can pause all factories, review the final winning layout and export results.

In **Custom scenario**, set the budget, demand, machine prices, reliability and a common seed. A manufacturing-only mission counts a unit when it is sold after its last processing step in that factory. Inspecting a purchased product does not make it locally produced. Quality and inventory efficiency require ten good sales of locally finished products. The host setup shows each ranking rule.

**Advanced operations** is optional in free play and competition. Open **Operations** to choose how to fill orders, hold finished goods, limit releases with Kanban and CONWIP, select suppliers, assign operators and schedule preventive maintenance. Orders and full-price demand change every game minute. Inventory and lead time run from release or receipt to sale. Supplier transit reserves release capacity. Wages and electricity are included in running cost.

Free play offers three local save slots. Existing saves open in slot 1. To reuse a layout, press **B**, drag across machines, click the destination and confirm the purchase. Copies start empty at level 1. Practice and free play also accept custom speeds from 0.25× to 16×. Press Space to pause or resume.

## Run a release locally

Install Git and Node.js 22.12 or later with npm. From a terminal, download the v0.1.6 preview and install its pinned dependencies.

```sh
git clone --branch v0.1.6 https://github.com/Nepeta-Behavioral-Science-Lab/operating-factory-game.git
cd operating-factory-game
npm ci
```

For Practice or Free play, run `npm run dev` and open the local address Vite prints (usually `http://localhost:5173`). For **all three modes**, run the following command instead. It builds the client and starts a local Cloudflare runtime with room storage. You can try it without a Cloudflare account.

```sh
npm run dev:server
```

Open `http://127.0.0.1:8787`. In **Competition**, create a room. Open the same address in a private browser window, join with the room code and a player name, and confirm the player appears in the host lobby. This checks the API and the live connection before class.

## Host single-player on your own web server

Run `npm run build` and copy the **contents** of `dist/` to the document root of an HTTPS site on your web server (for example, Nginx or Apache). Include the generated `assets/` directory. Open the site at the root of its domain or subdomain and start a practice level. Students need only a browser. To offer competition rooms on the same site, use the full deployment below.

## Host multiplayer on your Cloudflare account

The Worker serves the built game and routes `/api/*` requests and WebSocket connections to the competition backend. The `ROOM` and `CAMPAIGN` Durable Objects store the simulation and standings. Deploy the client and backend together so they share one origin.

1. In [wrangler.jsonc](wrangler.jsonc), set `name` to a Worker name of your choice. For a first deployment on your account’s `workers.dev` subdomain, remove the entire `routes` entry and set `workers_dev` to `true`. For a custom domain, replace `omfactory.managist.today` with a hostname in your Cloudflare zone and keep `custom_domain` set to `true`. Keep the asset binding, Durable Object bindings, and migrations.
2. From the repository root, sign in to Cloudflare, run the tests, and deploy.

   ```sh
   npx wrangler login
   npm test
   npm run deploy
   ```

3. Open the HTTPS address Wrangler reports. Repeat the two-window room check above. Share **your deployed address** or its room QR code with students. A `localhost` link points each student back to their own device.

If Practice loads but joining a room fails, check that your domain points to the Worker, that `/api/*` reaches it, and that any proxy in front of the Worker forwards WebSocket upgrades. The in-game **Controls** panel lists mouse, touch, and keyboard commands.

## Credits and licensing

Factory Ops is made by Nepeta Behavioral Science Lab. The source code uses the [MIT License](LICENSE). The machine and item illustrations, practice lesson text, and documents under `docs/` use [CC BY-NC-SA 4.0](LICENSE-CONTENT.md). When adapting these materials for noncommercial teaching, credit the lab, identify your changes, and share the adapted materials under the same license. See the [third-party notices](THIRD_PARTY_NOTICES.md) for bundled software.
