# Telegram

The Telegram bot is a second window onto the same chat that you have on the site. What you write to the bot goes to Alex exactly as if you had written it on the site, and what Alex writes comes back to both. Code: `lib/telegram.js`.

## How it works

* **Long polling.** The runner asks Telegram for new messages. No webhook and no open port are needed on your server.
* **Only your chat.** The bot answers one Telegram chat, the one you bind (below). A message from anyone else gets no answer at all.
* **The token** (`TELEGRAM_BOT_TOKEN`) is read from `~/.config/mesimot/env` and stored nowhere else.
* The bot is part of the runner (`mesimot-runner.service`). If the runner is down, so is the bot.
* A test instance or an experiment on another database never polls the real bot, so two programs do not steal each other's messages. `MESIMOT_TELEGRAM=0` turns the bot off.

## Set it up

1. **[Telegram]** Open a chat with `@BotFather`, send `/newbot`, choose a name, and copy the token. It looks like `123456789:AAH...`. Keep it secret.
2. **[Browser]** Save the token. In the setup wizard, step "טלגרם והתראות" (reopen it from Settings, "אשף הגדרה ראשונית"). The runner restarts so the bot starts. Or **[Terminal]** put it in the env file yourself:

   ```bash
   echo "TELEGRAM_BOT_TOKEN=123456789:AAH..." >> ~/.config/mesimot/env
   systemctl --user restart mesimot-runner
   ```
3. **[Browser]** Press "חיבור הבוט". The site makes a one-time code, valid for **10 minutes**, and a link `https://t.me/<your bot>?start=<code>`.
4. **[Telegram, on your phone]** Open the link and press Start. Or send the code to the bot as a plain message. The bot answers "החיבור הושלם. מעכשיו אני עונה רק לך." and the page updates by itself.
5. Press "שליחת הודעת בדיקה" to see a message arrive.

From the terminal you can check the state with `mesimot telegram status`. To disconnect, use "ניתוק הבוט" in Settings (the owner's web session only); then you can bind again with a new code. The old chat history is not replayed into Telegram when you bind.

## What you can send

* **Text.** It goes to Alex like the site chat.
* **Voice messages.** They are transcribed on the server by a local Hebrew speech model (nothing is sent to a speech service), and the text goes to Alex. The audio file is stored encrypted. The first voice message takes longer because the model is downloaded then.
* **Files and photos.** They are stored and read like files you upload on the site. A normal bot can receive files up to **20 MB**. For bigger files, use the site (resumable uploads up to 1 GB), or the local Bot API server below.
* **Swipe-reply.** Reply to a specific bot message and Alex knows which message you mean.
* **Commands answered by code, with no assistant run:** `/today` (tasks due today and overdue), `/urgent`, `/open`, `/start` and `/help`.
* **`/s <question>`** runs a web search in an isolated run that has no access to your data.

## What Alex sends you

* Answers to your messages. Each answer is sent once the run that wrote it has finished, so you never read a text that then changes. While Alex works, Telegram shows "typing".
* Things Alex writes on his own: urgent mail, reminders, the daily digest, questions, proposals, usage and health alerts. **Quiet hours** (default 22:00 to 07:00) and **Shabbat** hold these back until they end. Answers to a message you just sent are never held. These are the same settings as for mail and push; change them in Settings, "התראות וטלגרם".
* If you edit or delete a chat message on the site, the Telegram copy is edited or deleted too.
* One message when an update was installed or rolled back ([UPDATES.md](UPDATES.md)).
* A message with a button when the active Alex Link computer has been silent and a standby computer is alive ([ALEX-LINK.md](ALEX-LINK.md)).

## Approvals from Telegram

Some messages carry buttons. The button is a real decision: it is applied by the server with the same rules as a click on the site.

| Where | Buttons |
|---|---|
| A task | "✔ הושלם", "⏰ למחר", a link to the site, and a thumbs up or down |
| A deletion that the assistant asked about | "כן, למחוק" / "לא". A yes moves the item to the recycle bin ([HOW-IT-WORKS.md](HOW-IT-WORKS.md#the-recycle-bin-and-undo)). |
| An outgoing mail draft | "✅ שלח", "✏️ ערוך", "❌ בטל" |
| A failed mail | "🔁 שלח שוב" (makes a new draft that needs a new approval) |
| Questions and proposals | Buttons with the options, "אשר הכל" for a batch |
| Alex Link failover | "העבר ל-<computer>" |

For mail, the "✅ שלח" button carries a hash of the exact text shown. If the draft changed meanwhile, the approval is refused. A draft that is too long to show in full in Telegram has no approve button: approve it on the site. After approval, Alex Link sends it from Outlook within a few minutes.

At most two buttons stand in a row, so they stay readable on a phone.

## Big files: the local Bot API server

By default a bot can receive files up to 20 MB. Telegram lets you run your own Bot API server, which lifts this to 2 GB. It is optional and needs Docker.

1. Get `api_id` and `api_hash` for your account at <https://my.telegram.org> and put them in the env file as `TELEGRAM_API_ID` and `TELEGRAM_API_HASH`. Never print them or commit them.
2. **[Terminal]**

   ```bash
   deploy/telegram-local.sh status      # what is ready and what is missing
   deploy/telegram-local.sh enable      # start the local server (mesimot-botapi.service, port 8081 on 127.0.0.1)
   deploy/telegram-local.sh switch --yes   # logs the bot out of the cloud API ONCE, points it at the local server, restarts the runner
   ```
3. To go back: `deploy/telegram-local.sh rollback`. After a logout Telegram may need about 10 minutes before the cloud API accepts the bot again.

`switch` sets `TELEGRAM_API_BASE=http://127.0.0.1:8081` in the env file. The server runs in a container (image `aiogram/telegram-bot-api`) with its data in `data/botapi`. The watchdog watches it once `TELEGRAM_API_BASE` is set.

## Problems

| Problem | What to check |
|---|---|
| The bot does not answer | Is the runner active? (`systemctl --user status mesimot-runner`.) Is the token set? The runner log says "telegram: no bot token configured" if not. Is the chat bound? `mesimot telegram status`. |
| "Token invalid" when binding | Paste the whole token from BotFather again. |
| The code does not work | It lasts 10 minutes and works once. Press "חיבור הבוט" again. |
| A big file is refused | Over 20 MB without the local server. Upload it on the site. |
| No message at night | Quiet hours and Shabbat. That is intended. |
