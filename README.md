# Factory Ops

<a href="https://omfactory.managist.today/" target="_blank" rel="noopener noreferrer">Play the live demo</a> (Ctrl-click or ⌘-click for a new tab) · [繁體中文](README.zh-TW.md)

Factory Ops is a browser game for teaching operations management. Students lay out machines and conveyors, then watch how a change at one workstation affects throughput, work in progress, lead time, and profit. The interface and lessons are available in English and Traditional Chinese.

| Mode | What you can do | Where it runs |
| --- | --- | --- |
| Practice path | Work through seven guided challenges, from finding a bottleneck to shipping defect-free goods. Instructors can preview all levels by adding `?all` to the game URL. | Browser |
| Free play | Build a factory at your own pace. Progress is saved in the browser. Use **Export save** to move a factory to another device. | Browser |
| Competition | Host a timed room for individuals or teams. Choose a financial, delivery, inventory, quality or efficiency goal and optionally set a shared capital limit. Share a join code or QR code and export the results as CSV. Large-event campaigns combine standings across rooms. | Cloudflare Worker and Durable Objects |

## Open issue for instructors hosting up to 500 players

On unstable connections, students may see a change before the server confirms it. An edit sent near a deadline can arrive too late. If a connection drops during a purchase, the student may be unsure whether it went through.

In one 500-player simulation, all 250 planned reconnections restored the correct seat and layout. In the group with highly variable delays, 5% of edits during simultaneous activity took about a second or longer to confirm. The test used simulated connections from one location. Performance on a school network may differ.

**Before a graded event**, run a short practice round on the classroom network. Ask students to finish edits a few seconds early. After reconnecting, check the factory and remaining budget before repeating a purchase. If many students lose connection, pause the competition and check the host dashboard before resuming.

## Hosting a competition

The main menu opens separate screens for joining, hosting, and practice. On the host dashboard, **Cancel competition** closes the old join code and discards the standings. Cancelling removes the QR code and room number from the dashboard. The menu enables **Open dashboard** only for a saved competition that still exists and has not been cancelled. After Start, the host must type the full competition code. **Edit settings and create replacement** copies the settings into a new setup with a new join code.

In Free Play and Competition, **Start tier** sets the starting cash and research. **Max tier** sets the highest tier players can unlock. Set both to Tier 2 for an electronics run where Floor 3 stays closed. Floor 1 remains available to supply parts.

For lesson planning, the [production capacity table](docs/120226-v03-production-capacity.md) gives gross output and expected good units per minute for each machine and upgrade level.

## Classroom tools

New rooms and campaigns start with a **10-minute inventory efficiency challenge**. Teams must sell at least 160 good steel sheets made on site with 100% acceptance. By default, teams have two additional minutes to build, reposition by removing and rebuilding at full refund, and configure equipment. Production starts automatically. Set preparation to zero to include setup in the production clock. The exercise uses Standard assistance, Tier 1, a $500 capital limit and seed 7. Expansion, defects, credit and advanced operations start off.

Before creating a competition, change the duration, scoring, target or factory settings as needed. Raise **Max tier** to choose higher-tier products. Clear **Set a common product target** for an open inventory efficiency contest. Clear the capital budget or seed under **Custom scenario** to remove the spending cap or use a random shared seed. Replacement rooms keep the previous settings.

For a layout challenge, start with **Standard**. Students can inspect machine states, utilisation, queues and their own trends. They must decide what to change. **Examination** also removes historical charts and computed utilisation, leaving observed times. **Guided** adds station navigation, heatmaps, a Little’s Law check, capacity and unit-cost planning, upgrade previews and comparisons. The full analysis opens for debriefing after a competition. CSV retains the legacy `profit` column for cash change and reports `operating_profit` separately. Instructors can pause all factories, review the winning layout at the last qualifying shipment (at the finish for a delivery race), compare it with the closing layout and export results.

In **Custom scenario**, set starting cash, a separate capital budget, demand, machine prices, reliability and a common seed. New equipment, upgrades, Six Sigma and land consume capital. During production, selling equipment refunds cash without restoring that budget. Undoing the sale restores equipment without charging capital twice.

For a fair layout comparison, give everyone the same product, tiers and prices. Choose a minimum good quantity and acceptance percentage. Only final processing in the factory earns manufacturing credit. Inspection alone earns none. Acceptance is good sales divided by all shipped units of that locally made product, including returns. Other products still use inventory and affect operating profit. Unqualified factories have no rank. Without a common product, quality and inventory efficiency require ten good manufactured sales.

| Objective | How the round is graded |
| --- | --- |
| Delivery mission | Earliest completion tick wins. Choose manufacturing only to exclude resale. |
| Cash change or operating profit | Cash change includes construction and resale. Operating profit deducts materials, purchases, running costs, holding and returns from revenue. |
| Return on investment | Operating profit in cents divided by gross capital spent in dollars gives the percentage for this round. Requires positive spending and at least ten eligible good sales. |
| Inventory, lead time or investment | Minimize the whole factory’s mean on-site inventory, the mean time from oldest input to eligible good sale, or gross capital spending. Each requires a product target. |
| Output-weighted efficiency | Multiply inventory efficiency by qualifying deliveries divided by the target. Requires a product target. |
| Inventory efficiency per $100 | Maximize eligible good sales per minute divided by round mean inventory, multiplied by 100 divided by gross capital spent. Requires a product target and positive spending. |

Choose a preset for inventory efficiency, quality control, bottlenecks, lean production, supply chains, maintenance or profit. The host can edit the settings. The setup estimate uses one reference line. Check starting cash, raw materials and the capital limit separately. If a target requires 100% acceptance, a single eligible return rules it out. The progress display assumes no further returns when counting the additional good deliveries needed.

A competition lasts one round by default. For three or five rounds, the instructor starts each next round in the same room. Teams and seats remain, factories start fresh, and the shared 32-bit seed advances by one. Download the detailed CSV for each graded round before the competition expires. Later exports retain earlier round ranks, seeds and points. For N factories, rank R earns 100 × (N + 1 − R) / N points rounded to two decimal places. Ties share points. Unfinished missions, missed rounds and unqualified entries earn zero. The highest total wins. Zero totals stay unranked.

**Classroom** remains the default. In **Formal competition** and **Tournament**, new enrollment closes at production. Existing participants can reconnect. Students wait for instructor approval before they see official results. Tournaments require three or five rounds. The instructor can void a disputed attempt and replay with the same roster and seed before releasing results. A replay replaces the previous attempt for scoring. A round ended before the first production tick earns no points. An unfinished delivery race shows progress without naming a winner.

Select **Automatic production** to make production observation-only. Teams can build and adjust controls during preparation, which must last at least one minute. Once production begins, the server locks editing and new enrollment. Leave this option unchecked for competitions that require students to respond to changing conditions.

**History and audit log** gives the instructor the most recent 20 round records with CSV downloads and up to 200 logged actions within the competition's retention period. Keep independent copies of graded results. For large events the host dashboard shows room health. A delayed sample is marked as stale and cannot certify final results.

Teammates share control. Changes are sent promptly to connected teammates. If a machine was replaced before an edit arrived, the game refreshes the board and asks the player to select again. Hosts can close new admissions when production starts. Saved seats can still reconnect.

Final reports distinguish the last 60 seconds, the time since a factory joined, and the common round clock used for grading. The unit balance includes parts in transit and conversions. Missing counts in older saves stay unavailable. Station times cover the supply and processing stations still installed at the end. Waiting and downtime are measured in station-seconds. The final Little’s Law check explains when the recent flow does not support a comparison.

Final reports separate eligible deliveries over the competition clock from recent sales across all products. A late factory has less production time, reported separately with its settled orders. Comparison charts use only intervals with matching start and end times.

Once results are final, **Round review** compares two factories. Move the time slider to inspect each interval’s mean on-site inventory and good deliveries per minute. In a product challenge only the chosen on-site product contributes deliveries, while inventory covers the whole factory. Closing controls and a decision timeline explain rate, buffer, batch and power changes. Decisions made before production appear at 0:00. Long histories keep up to 60 scheduled intervals plus the final reading, 24 station settings and 24 selected decisions. A notice identifies partial histories. Instructors can use the discussion prompts after the charts.

After scoring, expand the review to investigate a possible constraint, inventory and investment, or quality costs. Busy time with a blocked supplier or a starved customer suggests a constraint. Other product lines and edits can also explain the pattern. Actual station output includes defective units. The continuous rate assumes the closing setup. Sold equipment is absent from the closing station list.

The latest 12 investment times are retained. The review shows selected decisions with equal observation periods on either side, leaving out intervals that span the decision. An association alone cannot establish a cause. Direct inspection charges exclude wages and electricity. Prevention and inspection spending is already included in the accounts. Rejected pieces are counted without assigning an extra cost to parts already paid for.

Select an extractor or purchasing dock and open **Settings** to schedule batches. Enter units and seconds between batch starts. The source runs at full speed until the batch is released or the interval ends. Unused capacity expires. Return to full speed to restore the steady-rate control.

A five-minute Tier 1 example uses a $400 capital limit, no expansion or defects, and a target of 40 steel sheets at 100% acceptance. Compare a direct extractor → melter → roller → sales dock line at full speed with one releasing 40 scrap/min. Run a delivery race first and an inventory efficiency challenge second. Ask students why the winning strategy changes. Use a one-to-one route for the guided Little’s Law exercise. The sheet line combines two scrap into one billet.

**Advanced operations** is optional in free play and competition. Open **Operations** to choose how to fill orders, hold finished goods, limit releases with Kanban and CONWIP, select suppliers, assign operators and schedule preventive maintenance. Orders and full-price demand change every game minute. Inventory and lead time run from release or receipt to sale. Each raw release or supplier order uses one CONWIP card until its last descendant leaves production. Splitting a batch shares a card and assembly retains the input cards. Physical inventory is measured separately. Wages and electricity are included in running cost.

Free play offers three local save slots. Existing saves open in slot 1. To reuse a layout, press **B**, drag across machines, click the destination and confirm the purchase. Copies start empty at level 1. Practice and free play also accept custom speeds from 0.25× to 16×. Press Space to pause or resume.

## Run a release locally

Install Git and Node.js 22.12 or later with npm. From a terminal, download the v0.1.10 preview and install its pinned dependencies.

```sh
git clone --branch v0.1.10 https://github.com/Nepeta-Behavioral-Science-Lab/operating-factory-game.git
cd operating-factory-game
npm ci
```

For Practice or Free play, run `npm run dev` and open the local address Vite prints (usually `http://localhost:5173`). For **all three modes**, run the following command instead. It builds the client and starts a local Cloudflare runtime with room storage. You can try it without a Cloudflare account.

```sh
npm run dev:server
```

Open `http://127.0.0.1:8787`. In **Competition**, create a room. Open the same address in a private browser window, join with the room code and a player name, and confirm the player appears in the host lobby. This checks the API and the live connection before class.

### Private competition checks

Use disposable local data and loopback only. With dependencies installed, run `npm run build`, `npm test` and `npm run e2e`. For the live tests start `npx wrangler dev --local --ip 127.0.0.1 --port 8794 --persist-to /tmp/factory-ops-check` with a fresh temporary storage directory. In a second terminal run

```sh
node tests/series-live.mjs 8794
node tests/formal-live.mjs 8794
node tests/worker-scale.mjs port=8794 players=500 mode=soak
```

The soak uses two minutes of preparation and ten minutes of production. `mode=quick` ends early. Runs above 500 students use multiple independent campaigns and separate leaderboards. The single-campaign limit remains 500. Local WebSocket timings do not predict latency on a school network.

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
