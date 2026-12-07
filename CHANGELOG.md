# Changelog

Newest first. Every release has an English part and a Hebrew part; the Hebrew part is what the site shows in Settings, "עדכונים".
Write for the owner, in plain words: what changed for you, not how the code changed.

## 0.1.3 - 2026-12-07

### English
- Three work modes (Settings, "מצב עבודה"): automatic, semi-automatic and manual. In semi-automatic mode every new task, update and closure the assistant wants waits for you on the new "הצעות" screen: edit the card, ask Alex to rephrase it (also by voice), merge it into a similar task, approve or reject. A rejected kind of request is not proposed again from that sender. In manual mode Alex still reads everything but only proposes closures; "make a task" on a mail opens a form he fills in.
- A home screen: open, overdue, new today, closed this week, proposals and the week's trend; projects by load; what happened; and today's meetings, due tasks, reminders and long waits for a reply. The task list moved to its own tab, "משימות".
- Projects: drag a project by its handle to set your own order. A project page opens with its numbers and what happened in it lately.
- Meeting invites: ask the assistant for a meeting ("set a weekly meeting on Wednesdays at 12:30 with ...") and you get a meeting card: attendees, day and time, length, place and weekly repeat. After you tap ✅, your Outlook sends a real calendar invitation. Needs Alex Link 1.4.0 on the active computer; its installer comes with a later release.
- Tasks close themselves: when a mail shows that a task is done, the assistant closes it with the reason, and every day at 16:30 you get one short report with a one-tap "reopen" per task. The same matter from the same person in the same project, said in other words, is recognised as one task, and duplicates are closed too.
- A new, simpler task screen (Settings, "תצוגת משימות חדשה"): where the task came from first (the mail or your own message, with its real date), the whole history with every mail and message opening on tap, and related tasks. Tapping the open task again does nothing.
- No invented due dates: a task gets a date only when someone asked for one. The date shown is when the mail really arrived.
- Mail filters: delete, archive, keep facts only, or always make a task. A rule can also be applied to mail already stored; you confirm it on one card in the chat.
- The task list has a sort menu (due date, newest, received date, importance), remembered on each device.
- An answer about a person you asked about ends with that person's phones and emails. Machine addresses (calendar, no-reply) are never shown as a person.
- A project chat stays inside its project. Contact details have copy buttons. A message in the chat can be sent to the developer from its menu.
- Alex Link: a work folder for project files (save, list, move, rename), and the site learns when you delete or move mail in Outlook.
- Smaller things: the Antigravity CLI replaces Gemini CLI, new icons, and rarely used assistant instructions load only when needed.
- Routines ("שגרות"): standing jobs you describe in your own words, step by step (for example: save the safety files from mail into the project folders and add a row to a sheet). They run on new mail or on a schedule, can include old mail from a date you choose, and work with Google Sheets and the work folder. When you turn a routine on, Alex first makes a trial on 15 mails and does nothing: you mark each line fits / does not fit and write corrections; real work starts after "all fits". Reports stay on the routine's page, not in the chat.
- Consultants list ("רשימת יועצים") in every project: one table you and Alex keep together. Alex fills it from the mail; what you write is final, and Alex can only suggest a change to your cell with a small button at the end of the row. Only you delete rows.
- Proposals: a "בוצע" button approves the card and closes the task at once. All fields on the card have the same height.
- Task list and task page: a delete button (to the recycle bin, with undo).
- Files: on the phone a PDF opens in a full-screen viewer; on a wide screen it opens beside the list in the chat's place. A task page shows its files and its mails' files.
- The Mail tab shows the attachments under the mail header.
- Pop-up messages stay long enough to read, and a tap closes them.
- Answers in the chat come faster, and a new message from you stops the assistant's self-check of the previous answer.
- If mail stops arriving from Outlook, you get a clear alert.
- The top bar: a reload button, and the theme button shows a sun in light mode and a moon in dark mode. A new font for the Alex Tasks name.

### עברית
- שלושה מצבי עבודה (הגדרות, "מצב עבודה"): אוטומטי, חצי אוטומטי וידני. בחצי אוטומטי כל משימה חדשה, עדכון וסגירה שהעוזר רוצה לעשות מחכים לך במסך החדש "הצעות": עורכים את הכרטיס, מבקשים מאלכס לנסח מחדש (גם בקול), מצרפים למשימה דומה, מאשרים או דוחים. בקשה מסוג שנדחה לא תוצע שוב מאותו שולח. במצב ידני אלכס ממשיך לקרוא הכול אבל מציע רק סגירות; "צור משימה מהמייל" פותח טופס שהוא ממלא.
- מסך ראשי: פתוחות, באיחור, חדשות היום, נסגרו השבוע, הצעות ומגמת השבוע; פרויקטים לפי עומס; מה קרה; ופגישות היום, יעדי היום, תזכורות והמתנות ארוכות לתשובה. רשימת המשימות עברה ללשונית משלה, "משימות".
- פרויקטים: גוררים פרויקט בידית כדי לקבוע סדר משלך. דף פרויקט נפתח עם המספרים שלו ומה קרה בו לאחרונה.
- זימונים לפגישות: מבקשים מהעוזר פגישה ("תקבע ישיבה קבועה בימי רביעי ב-12:30 עם ...") ומקבלים כרטיס זימון: משתתפים, יום ושעה, משך, מקום וחזרה שבועית. אחרי ✅, ה-Outlook שלך שולח הזמנה אמיתית ליומן. דורש Alex Link 1.4.0 במחשב הפעיל; תוכנת ההתקנה שלו תגיע בגרסה מאוחרת יותר.
- משימות נסגרות לבד: כשמייל מראה שמשימה בוצעה, העוזר סוגר אותה עם הסיבה, ובכל יום ב-16:30 מגיע דיווח קצר אחד עם "פתח מחדש" בלחיצה לכל משימה. אותו עניין מאותו אדם באותו פרויקט, גם במילים אחרות, מזוהה כמשימה אחת, וגם כפילויות נסגרות.
- מסך משימות חדש ופשוט יותר (הגדרות, "תצוגת משימות חדשה"): קודם מאיפה המשימה הגיעה (המייל או ההודעה שלך, עם התאריך האמיתי), כל ההיסטוריה כשכל מייל והודעה נפתחים בלחיצה, ומשימות קשורות. לחיצה נוספת על המשימה הפתוחה לא עושה כלום.
- בלי תאריכי יעד מומצאים: משימה מקבלת תאריך רק כשמישהו ביקש. התאריך שמוצג הוא מתי המייל באמת הגיע.
- סינון מיילים: מחיקה, ארכיון, רק עובדות, או תמיד משימה. אפשר להחיל כלל גם על מיילים שכבר נשמרו, באישור בכרטיס אחד בצ׳אט.
- לרשימת המשימות יש תפריט מיון (תאריך יעד, החדשות, תאריך קבלה, חשיבות), שנשמר בכל מכשיר.
- תשובה על אדם ששאלת עליו מסתיימת בטלפונים ובמיילים שלו. כתובות של מערכות (יומן, no-reply) לא מוצגות כאדם.
- צ׳אט של פרויקט נשאר בתוך הפרויקט. לפרטי קשר יש כפתורי העתקה. אפשר לשלוח הודעה מהצ׳אט למפתח מהתפריט שלה.
- Alex Link: תיקיית עבודה לקבצי פרויקטים (שמירה, רשימה, העברה, שינוי שם), והאתר יודע כשמוחקים או מעבירים מייל ב-Outlook.
- דברים קטנים: Antigravity CLI במקום Gemini CLI, אייקונים חדשים, והוראות נדירות של העוזר נטענות רק כשצריך.
- שגרות: עבודות קבועות שמתארים במילים שלך, צעד אחר צעד (למשל: לשמור קבצי בטיחות מהמיילים בתיקיות הפרויקטים ולהוסיף שורה לגיליון). הן רצות על מייל חדש או לפי לוח זמנים, יכולות לכלול מיילים ישנים מתאריך שבוחרים, ועובדות עם Google Sheets ועם תיקיית העבודה. כשמפעילים שגרה, אלכס עושה קודם ניסיון על 15 מיילים ולא מבצע כלום: מסמנים כל שורה מתאים / לא מתאים וכותבים תיקונים; העבודה האמיתית מתחילה אחרי "הכול מתאים". הדיווחים נשארים בדף השגרה, לא בצ׳אט.
- רשימת יועצים בכל פרויקט: טבלה אחת שאתה ואלכס מנהלים יחד. אלכס ממלא אותה מהמיילים; מה שאתה כותב הוא סופי, ואלכס יכול רק להציע שינוי בתא שלך בכפתור קטן בסוף השורה. רק אתה מוחק שורות.
- הצעות: כפתור "בוצע" מאשר את הכרטיס וסוגר את המשימה מיד. כל השדות בכרטיס באותו גובה.
- רשימת המשימות ודף המשימה: כפתור מחיקה (לסל המחזור, עם ביטול).
- קבצים: בטלפון PDF נפתח בצופה על כל המסך; במסך רחב הוא נפתח ליד הרשימה במקום הצ׳אט. דף משימה מציג את הקבצים שלה ושל המיילים שלה.
- בלשונית "דואר" הקבצים המצורפים מופיעים מתחת לכותרת המייל.
- הודעות קופצות נשארות מספיק זמן לקרוא, ולחיצה סוגרת אותן.
- תשובות בצ׳אט מגיעות מהר יותר, והודעה חדשה שלך עוצרת את הבדיקה העצמית של התשובה הקודמת.
- אם המיילים מ-Outlook מפסיקים להגיע, מקבלים התראה ברורה.
- בסרגל העליון: כפתור רענון, וכפתור המצב מציג שמש במצב בהיר וירח במצב כהה. גופן חדש לשם Alex Tasks.

## 0.1.2 - 2026-11-30

### English
- Tasks close themselves better: every new mail is compared with all your open tasks (meaning, people, words, project), also when the closing mail is in another thread or from another person. Every evening (Sun–Thu) one card lists tasks that look done, with the sentence from the mail that shows it, and a "close" button per task. Nothing is closed without your tap.
- Your own importance rules: in Settings, "כללי חשיבות", you decide how a task made from a mail gets its importance (sender, your place in the mail, words, project and more). None is active until you add it. A level you set by hand is locked and rules never change it.
- Importance is shown on every task row and on the card, and you can change it with one tap. The list has an importance filter.
- Reminders on a task: "remind me tomorrow morning" or your own date and time, from the card, the chat or Telegram. The reminder comes to the chat, Telegram (with "done" and "again tomorrow" buttons) and the phone.
- Scheduled mail: a draft can carry a send time ("send it tomorrow at 13:00"). You approve now, and Outlook gets it only at that time.
- Contact details from mail signatures: phones, role and company are filled in on the person's card. What you entered yourself is never overwritten.
- The "attention" list stays short: at most 5 open questions, old ones expire after 3 days, and every item has clear buttons.
- Mail on the task card: every mail takes the same small space, and its attachments open with one tap. Attachments on the mail page have proper spacing.
- Project statuses show where they came from (the mail's sender and subject, the file, the protocol) as a readable link.
- The chat panel follows the page: the project chat on a project page, the task chat on an open task. Every message you write gets an answer where you asked it.
- Telegram: fewer buttons. An answer to you has none, and a reminder has only "done" and "tomorrow". A "not a task" button teaches the assistant.
- An urgent-mail message lists only the tasks that mail is about, with what changed and why it is urgent.
- Voice: Hebrew always; Russian and English can be turned on in Settings.
- Health alerts: a check over the network is tried up to 5 times before you are alerted, so a short network blip no longer sends "down" and "back up".
- Updates: if you skipped versions, the update message lists the changes of every version since yours, each under its own heading. A long message comes in several Telegram messages instead of being cut.

### עברית
- משימות נסגרות לבד טוב יותר: כל מייל חדש מושווה לכל המשימות הפתוחות (תוכן, אנשים, מילים, פרויקט), גם כשהמייל שסוגר את המשימה נמצא בשרשור אחר או מגיע מאדם אחר. כל ערב (א׳–ה׳) מגיע כרטיס אחד עם משימות שנראה שכבר בוצעו, עם המשפט מהמייל שמראה את זה, וכפתור "סגור" לכל משימה. שום דבר לא נסגר בלי הלחיצה שלך.
- כללי חשיבות משלך: בהגדרות, "כללי חשיבות", אתה קובע איך משימה ממייל מקבלת את החשיבות שלה (השולח, המקום שלך במייל, מילים, פרויקט ועוד). אף כלל לא פעיל עד שתוסיף אותו. רמה שקבעת ביד ננעלת, והכללים לא משנים אותה.
- החשיבות מופיעה בכל שורה ברשימה ובכרטיס, ומשנים אותה בלחיצה אחת. לרשימה יש סינון לפי חשיבות.
- תזכורת על משימה: "תזכיר לי מחר בבוקר" או תאריך ושעה משלך, מהכרטיס, מהצ׳אט או מטלגרם. התזכורת מגיעה לצ׳אט, לטלגרם (עם כפתורי "הושלם" ו"שוב מחר") ולטלפון.
- מייל מתוזמן: לטיוטה אפשר לקבוע שעת שליחה ("תשלח מחר ב-13:00"). מאשרים עכשיו, ו-Outlook מקבל אותו רק בשעה שנקבעה.
- פרטי קשר מחתימות המייל: טלפונים, תפקיד וחברה נכנסים לכרטיס של האדם. מה שהזנת בעצמך לא נדרס אף פעם.
- רשימת "תשומת לב" נשארת קצרה: עד 5 שאלות פתוחות, ישנות נעלמות אחרי 3 ימים, ולכל פריט יש כפתורים ברורים.
- מיילים בכרטיס המשימה: כל מייל תופס את אותו מקום קטן, והקבצים המצורפים נפתחים בלחיצה. בדף המייל לקבצים המצורפים יש מרווחים נכונים.
- המצב של פרויקט מראה מאיפה הוא הגיע (השולח והנושא של המייל, הקובץ, הפרוטוקול) כקישור קריא.
- הצ׳אט עוקב אחרי הדף: צ׳אט הפרויקט בדף פרויקט, צ׳אט המשימה בכרטיס פתוח. כל הודעה שכתבת מקבלת תשובה במקום שבו שאלת.
- טלגרם: פחות כפתורים. לתשובה אליך אין כפתורים, ולתזכורת יש רק "הושלם" ו"מחר". כפתור "לא משימה" מלמד את העוזר.
- הודעה על מייל דחוף מציגה רק את המשימות שהמייל עוסק בהן, מה השתנה ולמה זה דחוף.
- הקלטות קול: עברית תמיד; רוסית ואנגלית אפשר להפעיל בהגדרות.
- התראות תקלה: בדיקה דרך הרשת נעשית עד 5 פעמים לפני שמגיעה התראה, כך שניתוק קצר כבר לא שולח "תקלה" ו"חזר לפעול".
- עדכונים: אם דילגת על גרסאות, הודעת העדכון מפרטת את השינויים של כל הגרסאות מאז הגרסה שלך, כל גרסה עם כותרת משלה. הודעה ארוכה מגיעה בכמה הודעות טלגרם במקום להיחתך.

## 0.1.1 - 2026-11-29

### English
- One final answer: the assistant's reply appears only when it has finished all its checks, and a shown answer is not changed afterwards. It no longer signs its messages.
- A mail draft is answered with the draft card alone, without extra text around it.
- Every project has its own chat, and it also shows the conversations inside the project's tasks. The main chat stays for general matters.
- Task numbers (#177) are shown in the list and on the card, and the list search finds a task by its number.
- A clear "done" button on the task card. The task list keeps its place when you close a task.
- The project list on a wide screen is a tidy table: open and overdue tasks, the nearest due date, the latest status and the last update.
- The app icon is the beaver itself, whole on every phone.
- The page asks the server much less often (an old bug ran everything twice), which matters for the workers.dev mirror and its daily limit.
- Claude Code can run on its official one-year token (`claude setup-token`), so the assistant does not stop when the monthly login expires.

### עברית
- תשובה אחת סופית: התשובה של העוזר מופיעה רק כשסיים את כל הבדיקות, ואחרי שהופיעה היא לא משתנה. העוזר כבר לא חותם על ההודעות.
- כשמבקשים מייל, מופיע רק כרטיס הטיוטה עם הכפתורים, בלי טקסט מסביב.
- לכל פרויקט צ׳אט משלו, ובו גם השיחות שבתוך המשימות של הפרויקט. הצ׳אט הראשי נשאר לנושאים כלליים.
- מספרי המשימות (#177) מופיעים ברשימה ובכרטיס, והחיפוש ברשימה מוצא משימה לפי המספר.
- כפתור ברור "סימון כבוצע" בכרטיס המשימה. הרשימה נשארת באותו מקום כשסוגרים משימה.
- רשימת הפרויקטים במסך רחב היא טבלה מסודרת: משימות פתוחות ובאיחור, היעד הקרוב, המצב האחרון והעדכון האחרון.
- הסמל של האפליקציה הוא הבונה עצמו, שלם בכל טלפון.
- הדף פונה לשרת הרבה פחות (תקלה ישנה הריצה הכול פעמיים), וזה חשוב לכתובת הגיבוי ב-workers.dev ולמגבלה היומית שלה.
- Claude Code יכול לעבוד עם המפתח הרשמי לשנה (`claude setup-token`), כך שהעוזר לא נעצר כשההתחברות החודשית פגה.

## 0.1.0 - 2026-11-28

### English
- First release of Alex Tasks: a Hebrew task board that your own coding assistant (Claude Code, Codex or Gemini CLI) runs for you.
- Mail from Outlook on a Windows computer (through Alex Link) turns into tasks, projects and people, and every change goes through checks before it is saved.
- Mail comes only from your Outlook through Alex Link (and from mail files you drop into the chat). The assistant has no mailbox of its own, and the server sends no email: reminders and alerts reach you in the chat, Telegram and push.
- Chat on the site and in Telegram: ask for anything, and the assistant changes the tasks and answers.
- The assistant prepares mail drafts in your writing style; nothing is sent until you approve the exact text.
- Reminders, a daily digest, push notifications on the phone, a calendar, and a recycle bin with undo.
- Everything is stored encrypted, with a nightly encrypted backup.
- A setup wizard on the site walks a new installation through the owner's details, the assistant's agent, mail, Telegram and notifications, sending, writing style, projects and backup, and shows the real state of each step.
- Updates: the system checks GitHub for new releases every night and updates itself, or only tells you, as you choose in Settings.
- Big jobs ask you first: a burst of mail, a large import, the writing-style analysis and the backfills show what they would cost (runs, dollars, days of your normal use) with buttons before the assistant starts. You can take everything, only the recent part, or "from now on", which is free.

### עברית
- הגרסה הראשונה של Alex Tasks: לוח משימות בעברית שהעוזר שלך (Claude Code, Codex או Gemini CLI) מנהל בשבילך.
- מיילים מ-Outlook במחשב Windows (דרך Alex Link) הופכים למשימות, פרויקטים ואנשים, וכל שינוי נבדק לפני שהוא נשמר.
- מיילים מגיעים רק מ-Outlook שלך דרך Alex Link (ומקבצי מייל שאתה מוסיף לצ׳אט). לעוזר אין תיבת דואר משלו, והשרת לא שולח מיילים: תזכורות והתראות מגיעות אליך בצ׳אט, בטלגרם ובהתראות לדפדפן.
- שיחה באתר ובטלגרם: מבקשים כל דבר, והעוזר משנה את המשימות ועונה.
- העוזר מכין טיוטות מייל בסגנון הכתיבה שלך, ושום דבר לא נשלח עד שאתה מאשר את הנוסח המדויק.
- תזכורות, סיכום יומי, התראות בטלפון, יומן, וסל מחזור עם ביטול פעולה.
- כל המידע מוצפן, ויש גיבוי מוצפן כל לילה.
- אשף הגדרה באתר מוביל התקנה חדשה צעד אחר צעד: הפרטים שלך, הסוכן של העוזר, מיילים, טלגרם והתראות, שליחה, סגנון כתיבה, פרויקטים וגיבוי, ומראה את המצב האמיתי של כל שלב.
- עדכונים: המערכת בודקת ב-GitHub כל לילה אם יצאה גרסה חדשה, ומתעדכנת לבד או רק מודיעה לך, לפי מה שבחרת בהגדרות.
- עבודות גדולות שואלות קודם: גל של מיילים, ייבוא גדול, ניתוח סגנון הכתיבה והשלמות הרקע מציגים כמה הן יעלו (ריצות, דולרים, ימי שימוש רגילים שלך) עם כפתורים לפני שהעוזר מתחיל. אפשר לבחור הכול, רק את החלק האחרון, או "מעכשיו בלבד", שהוא חינם.
