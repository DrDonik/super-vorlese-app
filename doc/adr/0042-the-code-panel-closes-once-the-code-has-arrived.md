# 42. The code panel closes once the code has arrived

Date: 2026-12-21

## Status

Accepted. Adds a fourth way out to the sync panel of
[ADR 30](0030-the-chrome-serves-one-intention.md).

## Context

„Gemeinsam lesen" ends, on the device that hands the Lese-Code out, with the
sync panel lying over the open book. It stayed there until somebody tapped
„Schliessen" — also after the partner had typed the code, received the book and
turned its pages. Those turns happened behind the panel, unseen. The panel's
errand is to get six characters across a call, and it did not notice when that
was done.

The obvious signal, "somebody has joined", does not exist: joining writes
nothing to the room, by [ADR 26](0026-the-room-records-that-reading-happened.md).
A joiner's note, however short-lived, would be the first step towards the
presence marker that ADR rejects.

## Decision

**The panel closes by itself as soon as the partner does something that takes
the code: fetching the book, or turning a page.** Both already reach this device
for reasons of their own, so nothing new is written to the room.

- *Fetching* counts from the moment the data channel is open. An offer alone
  may still come to nothing, and with several holders only one is chosen.
  *(Amended 2026-12-30: that is what the serving holder goes by. The others close
  their panel as soon as another holder's answer stands (see the claim in
  [ADR 9](0009-per-peer-book-transfer.md)), since the code was used just the same.
  A joiner who was already being served when this device put the book on offer
  does not count.)*
- *Turning* counts only if the room's page changes while this device is
  listening. Pointers and handshakes deliver the room anew without a turn, and
  the first snapshot of a room is where it was left, perhaps weeks ago. Were it
  counted, the panel of a book with an existing code would close just as it
  opens.
- The way out is the one the other three exits take, so the bar gives its
  receipt with the green „👥" and goes.

## Consequences

- *(Added 2026-12-30.)* A holder that stood back does not learn whether the
  transfer succeeds. If it fails, its panel is closed all the same, the joiner
  sees the error, and „👥" brings the code back. Waiting for the end instead would
  take a success note in the room and a new database rule, and the serving holder
  does not wait for it either.
- A partner who already has the book is noticed only at their first page turn.
  Until then the panel stays, and „Schliessen" is still there. That gap is the
  price of ADR 26 and accepted.
- The panel also closes when it was opened on purpose in the middle of a reading,
  for instance to read the code out to a third device, and somebody turns a page
  or fetches the book. The code is one tap on „👥" away; telling the two occasions
  apart would take a state the user cannot see.
- „Buch bearbeiten" shows the code as well but does not react. That dialog has
  other errands, and may hold a half-typed title.
