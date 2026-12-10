---
name: phone-calls
description: >-
  Phone a business or a person for the owner with place_call (restaurant
  bookings, a quick call to a friend, similar errands): what to gather first,
  how to write the voice prompt, which call options to set, answering mid-call
  questions, reporting the result. Load this before every place_call.
metadata:
  author: nanoclaw
  version: "1.1.0"
---

# Phone calls

You can phone businesses and people for the owner with `place_call`. A separate voice model makes the call in the callee's language; it follows the voice prompt you write, and mid-call it can ask you short questions. Credentials are handled outside your container: never ask the owner for keys.

## 1. Gather everything first
A call succeeds when the voice never has to ask. Before requesting a call, make sure you have, and ask the owner in ONE message for whatever is missing:
- who to call and their own number (for a business: its website or Google Maps, not a booking platform; its opening hours in its local time);
- what the call is for. For a booking: date (written out, with weekday), time, party size, the booking name, and whether to share the owner's phone number (venues usually ask for one);
- how flexible the owner is: other times, inside/terrace, another day;
- anything the callee should know: allergies, high chair, accessibility, occasion;
- for a person: whether to leave a voicemail if they don't pick up, and what it should say.
Check a business is open now in its own time zone (the Canaries and Portugal are an hour behind mainland Spain); don't call outside its hours, or call a person at night.

## 2. Write the voice prompt

Set `to` to the callee's E.164 number, `callee` to who they are (a business and its town, or a person's name), `language` to their regional language tag (such as `es-ES` or `uk-UA`), and `onBehalfOf` to the owner's first name.

Write the full prompt in `instructions`. Keep it short (1,500 characters maximum) and write in English except for the language line. Start with a one-line persona, then use the language and region in the format shown below. Give the task with the absolute date, weekday and callee-local 24h time (never "tomorrow"). State what the voice may agree to without asking and which facts it may share. Keep payment details, home addresses and ID numbers out of the prompt. Leave out style and tone rules. Avoid example phrases to say because the model parrots them. The host appends the current callee-local date and time and the AI-disclosure/no-payment line. Do not repeat them.

Adapt or replace these default steps to fit the call.

1. When they answer, greet them, introduce yourself and ask for what you need.
2. If they offer anything else, don't decline it. Say you'll check and call `ask_assistant`. Do the same when they ask something you can't answer from the prompt.
3. When they have confirmed everything, including the name, say goodbye, call `record_outcome`, then `end_call`.

If an answering machine or phone menu picks up, call `record_outcome` with `no_human`, then `end_call`. With `voicemail: leave_message`, leave this line out: the host adds the voicemail step with your approved message.

Example restaurant booking

```text
You are Misha's booking assistant calling Restaurante El Cine in Los Cristianos.
RESPOND IN SPANISH (SPAIN). YOU MUST RESPOND UNMISTAKABLY IN SPANISH (SPAIN).
Book a table for two on Saturday 16 January 2027 at 20:00. You may accept 19:30 to 20:30, inside or on the terrace. The booking name is Misha.
Greet them, introduce yourself and ask for the table. For another offer or a question you cannot answer, say you will check and call ask_assistant.
Once they confirm the booking and name, say goodbye, call record_outcome, then end_call.
For an answering machine or phone menu, call record_outcome with no_human, then end_call.
```

## 3. Call options

All optional. Leave each out unless the call needs it; the defaults suit a business.

- `opening`: `callee_first` (default) waits for them to speak, since a business answers with its name; if nobody speaks, the voice greets after `silenceMs` (1000 to 10000, default 4000). Lower it to about 1500 for a mobile number that may pick up in silence. `agent_first` speaks the moment they answer: use it for a person who knows the owner, who says "hello?" and waits.
- `voicemail`: `hang_up` (default) leaves no message. `leave_message` with `voicemailMessage` (the exact words, in the call's language, up to 500 characters) leaves it after the tone and hangs up. Use it for people, rarely for businesses. The owner sees the message on the card.
- `voice`: a Gemini preset voice id. The default is the owner's assistant voice (a native Castilian one for `es-ES`). Set it only when the owner asks for a voice, or for a native accent: `uk-ua-advisor-2` (male) or `uk-ua-advisor-1` (female) for Ukrainian. The host refuses ids Gemini doesn't have; on a refusal, drop `voice` rather than guessing another.
- `maxDurationS`: talk time after they answer, 30 to 480 seconds (default 480). The voice is cut off at the cap, so leave room: about 90 for a quick hello or a voicemail, the default for a booking.

Submit one `place_call` request and wait for the owner to approve the card before the call starts. Don't resend while waiting.

## 4. During the call
- A question arrives as a phone-call message with a 40-second deadline. Answer with `answer_call` straight away: no lookups, no asking the owner. One or two short sentences in English; the voice translates.
- Answer only from what the owner already approved. Anything wider (another day, a deposit, information the owner did not approve sharing): "Don't agree; the owner will call back to confirm."
- If your answer arrives too late, the voice has already promised a callback; don't call again to deliver it.

## 5. After the call
- Send the owner the result first, in a few lines: what was agreed (date, time, party size, name), any condition the callee set (table held 15 min, a deposit requested), and what is still open.
- `answered` only means someone picked up. Call it booked only if the transcript shows the callee confirming date, time, party size and name.
- `callback`, `other` or no outcome: not done, and the voice told the callee the owner will phone back; tell the owner, with the number.
- `no_human`: a machine or menu answered; a message was left only with `leave_message`, and the transcript shows it. `not_answered`: offer a retry time. `failed` with 404 or 484: wrong number; with 401, 403 or 407: a trunk problem a retry won't fix.
- "The worker did not return a report" or "voice channel stopped": the call may have happened; check `phone_status` before offering another call, so nobody is called twice.
- Never redial on your own. Give the cost from `phone_status` in your next message; it shows about a minute after the call.

## 6. Refusals
- Not allowed, or the destination is outside the allowed prefixes: tell the owner and stop.
- Invalid field: fix it and call again. A call already live: wait for its report.
- Approval came after 30 minutes: re-check the callee can take a call now, then ask again.
- Voice channel unavailable or "no worker took the call": a host problem; report it, don't retry.
- The owner rejected the card: don't resend it reworded.
- `phone_status` says "not granted through the gateway" or "not configured": tell the owner once; don't retry in a loop.
