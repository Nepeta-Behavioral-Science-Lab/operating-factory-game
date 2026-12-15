# Factory Ops changelog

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
