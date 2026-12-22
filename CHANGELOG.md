# Factory Ops changelog

## v0.1.10

- Choose a classroom exercise from seven presets or set up a formal competition or tournament. Keep the same roster across three or five rounds, review results before release and replay a disputed round.
- Monitor attendance across rooms, close enrollment when production starts and optionally lock edits during production. Export round scores, standings and the competition history.
- Share factory changes with teammates using smaller updates. Check that edits still target the selected machine after a teammate replaces equipment.
- Compare capacity, inventory, investment and quality costs in the round review. Check material balances, delivery rates and the time each factory had to produce.

[Changes since v0.1.9](https://github.com/Nepeta-Behavioral-Science-Lab/operating-factory-game/compare/v0.1.9...v0.1.10)

## v0.1.9

- Start new competitions with a $500 equipment budget and two minutes to build, move and configure machines before the 10-minute production round. Instructors can change the budget and preparation time or turn preparation off.
- Keep inventory efficiency as the default for the 160-sheet challenge. Instructors can select output-weighted efficiency to reward deliveries above the target.
- Schedule batches at extractors and purchasing docks. Check remaining capital, qualification progress and close scores during play.
- After the round, compare two factories’ delivery rates, inventory, buffer settings and decisions over time. Explore the charts and discussion prompts in English or Traditional Chinese.
- Exclude resold materials from manufacturing charts and handle incomplete multiplayer actions without interrupting play.

[Changes since v0.1.8](https://github.com/Nepeta-Behavioral-Science-Lab/operating-factory-game/compare/v0.1.8...v0.1.9)

## v0.1.8

- Start new rooms and campaigns with an editable 10-minute inventory efficiency challenge for 160 good steel sheets. Replacement rooms retain the instructor’s settings.

[Changes since v0.1.7](https://github.com/Nepeta-Behavioral-Science-Lab/operating-factory-game/compare/v0.1.7...v0.1.8)

## v0.1.7

- Use the server clock for standings, keep acknowledged moves after restart, preserve repairs after resale and reject actions on replaced machines. Export stable seats and full-round calculation inputs.
- Match batch processing to rated capacity, restrict elevator loading to the origin floor and track CONWIP cards through splits and assembly. Select a flow for Little’s Law. Check utilisation, sales policies and power costs in English or Traditional Chinese.
- Set a shared product, delivery and quality minimums, and a separate capital limit. Compare operating profit, round ROI, mean inventory, lead time, investment or inventory efficiency per $100. Review the productive layout when it differs from the closing layout.

[Changes since v0.1.6](https://github.com/Nepeta-Behavioral-Science-Lab/operating-factory-game/compare/v0.1.6...v0.1.7)

## v0.1.6

### Classroom competitions

- Choose Guided, Standard or Examination mode. Standard lets students see their own charts and machine utilisation while they decide where to improve the line. Full analysis opens after the competition.
- Set budgets, demand, equipment prices, reliability and a shared random seed. Rank factories by net worth, profit, throughput, quality, inventory efficiency or delivery. Delivery missions can require the final manufacturing step to happen on site.
- Pause the entire class, review machine status, compare final results with the winning layout and export more detailed CSV records.

### Factory analysis and planning

- Explore throughput, work in process, lead time and profit over time. Use heatmaps to locate busy or blocked stations and replay layout decisions alongside recorded measurements.
- Check Little’s Law with warnings for startup, mixed flows and changing conditions. Compare two separate minutes of operation, estimate payback, plan capacity and compare the cost of making or buying a part.
- Turn on **Advanced operations** in free play or competition to manage orders, finished stock, supplier lead times, Kanban, CONWIP, staffing, electricity, emissions, preventive maintenance and changeovers.

### Free play and controls

- Keep three local saves. Existing saves open in slot 1. If a save cannot be read, download the original before replacing it.
- Press **B** in free play to copy a layout. Choose a destination and confirm the purchase. New machines start empty at level 1.
- Set a custom speed from 0.25× to 16× in practice and free play. Drag to pan while holding a machine. Move to the edge to scroll while laying belts or selecting an area to sell.

### Simulation and gameplay fixes

- Conveyor travel and processing timing now stay consistent across directions. Adjusted release pacing, displayed capacity, demand recovery, throughput windows and lift costs.
- Corrected team assignment, rapid belt placement and Level 5 scoring. The lesson measures the latest 20 sheet sales, so scrap sales cannot lower the measured lead time.

[Changes since v0.1.5](https://github.com/Nepeta-Behavioral-Science-Lab/operating-factory-game/compare/v0.1.5...v0.1.6)

## v0.1.5

### Players

- Choose how machines and products look under **Icons** in the game menu. Besides **Classic**, three new icon packs are available: Mint Works, Orbital Arcade, and Signal Press. Your choice is kept in the browser.

### Modders

- Make your own icon pack from a set of drawn pictures with `npm run icons:build`. A pack may leave pictures out; the classic picture is used for each one that is missing. See `docs/icon-packs.md`.

[Changes since v0.1.4](https://github.com/Nepeta-Behavioral-Science-Lab/operating-factory-game/compare/v0.1.4...v0.1.5)

## v0.1.4

### Players

- Machines now cost money to run only while they are working. Idle, starved, blocked, or broken machines cost nothing.
- Running costs are about half of what they were: 0.5% of a machine's price per minute while it works, in steps of $0.50, with a minimum of $0.50. The research lab fee is unchanged.
- Switch any producing machine, research lab, or elevator off and on from the machine panel or the right-click menu. A switched-off machine is dimmed on the board, shows a power badge, costs nothing, and is counted in the machine status summary.

[Changes since v0.1.3](https://github.com/Nepeta-Behavioral-Science-Lab/operating-factory-game/compare/v0.1.3...v0.1.4)

## v0.1.3

### Players

- Choose Free Play, Join a game, Host a game, or Practice from four illustrated menu cards. Invite links open the join form directly.
- Set the starting and maximum tiers in Free Play or Competition. For example, set both to Tier 2 to start with electronics and keep Floor 3 locked.
- Set a credit limit for raw materials. When cash runs out, extractors and purchasing docks can keep buying up to the limit. Construction, upgrades, and research still require cash.
- Open the public source repository from the maker credit in the game menu.

### Competition hosts

- Cancel a classroom room or a campaign from the host dashboard. After the competition starts, type its full code to confirm. Cancellation stops play and closes the standings.
- Choose **Edit settings and create replacement** to correct the limits and issue a new join code. The cancelled competition’s QR code and room number disappear, and its dashboard shortcut is disabled.

[Changes since v0.1.2](https://github.com/Nepeta-Behavioral-Science-Lab/operating-factory-game/compare/v0.1.2...v0.1.3)

## v0.1.2

The English and Traditional Chinese setup guides now use the renamed public repository and the correct folder for running the game locally.

## v0.1.1

The public preview includes Free Play with browser saves, seven guided practice levels, and timed competitions for individuals or teams. Hosts can run multi-room campaigns, share join codes or QR codes, and export results as CSV.
