# lib/

`index.js` is wiring only. Each module here owns one thing.

## Flow of an incoming message

```
connection.js   socket lifecycle, reconnect backoff, Baileys options
   -> handler.js     dedupe -> resolve sender -> ask access.js -> queue per chat
        -> access.js      THE policy. Decides handle / ignore. Nothing else does.
        -> commands.js    !commands table (access already checked the caller)
        -> parts.js       WhatsApp message -> agent parts (text/image/audio/file)
        -> deliver.js     agent result -> WhatsApp messages
             -> outbox.js      durable media queue with retry
             -> messaging.js   sendText / sendMsg, chunking
```

## The access rules, in one place

`access.js` is the only module that decides whether to answer. Everything it
needs is passed in; it reads no sockets and sends nothing.

| Situation | Result |
|---|---|
| `fromMe`, or any device of this account (the owner's phone) | ignored |
| Direct message from an owner | answered |
| Direct message from anyone else | ignored |
| Group the bot is not activated in | ignored, except `!activate` from an owner |
| Group it is activated in, message addresses the bot | answered |
| Group it is activated in, message does not address the bot | ignored |
| Control command (`!reset`, `!activate`, …) from a non-owner | refused, sender told |
| Guest over the rate limit | refused, sender told |
| Owner | never rate limited |

"Addresses the bot" means an `@mention`, a reply to something the bot sent, or
a `!command`. Without that gate the bot would answer every message in a group.

Owners come from `ALLOWED_NUMBERS`. Any owner in a group can use the control
commands there — being on the list is what matters, not which owner.

## Identity

`identity.js` knows every JID this account answers to, device suffixes stripped.
The account is shared with the owner's phone, so "is this me?" has to mean *any*
of our devices — that is what stops the bot reacting to its own phone's traffic.

`contacts.js` maps `@lid` identities to phone numbers. Without it the allowlist
cannot recognise anyone whose messages arrive as a LID.

## Tests

```
CREDS_DIR=/tmp/sangi-test ALLOWED_NUMBERS=923001234567 node test-access.js
```

`CREDS_DIR` matters: the test activates and deactivates groups, and would
otherwise rewrite the live state folder.
