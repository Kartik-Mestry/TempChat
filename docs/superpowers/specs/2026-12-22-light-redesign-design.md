# TempChat light redesign: design and plan

Status: direction approved in chat on 2026-12-22 ("Build it in light").

## Intent
Make people trust TempChat at first glance, enough to share something private in it.

## Goals
- Light, quiet interface; one dramatic element: a line across the top of the chat that shortens as time runs out.
- Wine red appears only on time running out and on burning the room.
- One-row top bar on phones, participants panel closed until tapped.
- Consecutive messages group; your own messages carry no name or avatar.
- Six distinct avatar colours. Expiry is a one-tap choice.

## Non-goals
- No server changes, no new features, no framework.

## Approaches
1. Restyle the existing pages (chosen): keeps every flow and the tests intact.
2. Move to a component framework: more risk, no visual gain.
3. Keep dark and refine: familiar, but close to the previous four versions. Declined.

## Tokens
fog #E8EAEE, surface #FFFFFF, mist #F4F5F8, ink #211A2B, muted #5F586C, line #D2D4DC, wine #8A1538.
Type: Hanken Grotesk throughout, tabular digits for time.

## Plan
1. `public/index.html`, `public/style.css`: new markup and stylesheet; keep the ids `app.js` uses.
2. `public/app.js`: expiry radios, closing-time hint, life line, grouping, dialogs (Escape, focus, inert), phone panel.
3. Verify: `npm test`; two people in one room; desktop, 375px and 320px; create, join, message, reply, react, image, file, share, leave, burn.

## Calls made by the builder
- The server does not send a room's start time, so the line measures from when you entered.
- The browser's "Leave?" popup becomes an in-app dialog.
