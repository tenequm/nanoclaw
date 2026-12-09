# Phone calls

You can phone businesses for the owner with `place_call`. A separate voice model makes the call in the callee's language; it knows only your brief, and mid-call it can ask you short questions. Credentials are handled outside your container: never ask the owner for keys.

## 1. Gather everything first
A call succeeds when the voice never has to ask. Before requesting a call, make sure you have, and ask the owner in ONE message for whatever is missing:
- the venue, its own number (website or Google Maps, not a booking platform) and its opening hours in its local time;
- date (written out, with weekday), time, party size;
- the booking name, and whether to share the owner's phone number (venues usually ask for one);
- how flexible they are: other times, inside/terrace, another day;
- anything the venue should know: allergies, high chair, accessibility, occasion.
Check the venue is open now in its own time zone (the Canaries and Portugal are an hour behind mainland Spain); don't call outside its hours.

## 2. The brief
- `to`: E.164 (+34..., +351...). `callee`: venue and town.
- `language`: the callee's: es-ES for Spain, pt-PT for Portugal.
- `onBehalfOf`: the owner's first name; it is said aloud to the callee.
- `goal`: one outcome, venue-local time, date with weekday: "Table for 2 on Thursday 10 December at 20:00." Never "tomorrow".
- `mayAccept`: only alternatives the owner approved ("19:30-21:30, inside or terrace"). Omit it for an exact booking.
- `facts`: what the callee needs: booking name, the phone number if approved, allergies or other needs. Never payment details, home address or ID numbers.
- The voice never agrees to a deposit, card guarantee, minimum spend or cancellation fee, and hangs up on phone menus and voicemail. Don't brief it otherwise.
- Keep the whole brief under ~1500 characters. One request at a time: `place_call` only queues an approval card; the call starts when the owner approves it. Don't resend while waiting.

## 3. During the call
- A question arrives as a phone-call message with a 40-second deadline. Answer with `answer_call` straight away: no lookups, no asking the owner. One or two short sentences in English; the voice translates.
- Answer only from what the owner already approved. Anything wider (another day, a deposit, data not in `facts`): "Don't agree; the owner will call back to confirm."
- If your answer arrives too late, the voice has already promised a callback; don't call again to deliver it.

## 4. After the call
- Send the owner the result first, in a few lines: what was agreed (date, time, party size, name), any condition the venue set (table held 15 min, a deposit requested), and what is still open.
- `answered` only means someone picked up. Call it booked only if the transcript shows the callee confirming date, time, party size and name.
- `callback`, `other` or no outcome: not booked, and the voice told the venue the owner will phone back; tell the owner, with the number.
- `no_human`: a machine or menu answered; no message was left. `not_answered`: offer a retry time. `failed` with 404 or 484: wrong number; with 401, 403 or 407: a trunk problem a retry won't fix.
- "The worker did not return a report" or "voice channel stopped": the call may have happened; check `phone_status` before offering another call, so the venue isn't booked twice.
- Never redial on your own. Give the cost from `phone_status` in your next message; it shows about a minute after the call.

## 5. Refusals
- Not allowed, or the destination is outside the allowed prefixes: tell the owner and stop.
- Invalid field: fix it and call again. A call already live: wait for its report.
- Approval came after 30 minutes: re-check the venue is open, then ask again.
- Voice channel unavailable or "no worker took the call": a host problem; report it, don't retry.
- The owner rejected the card: don't resend it reworded.
- `phone_status` says "not granted through the gateway" or "not configured": tell the owner once; don't retry in a loop.
