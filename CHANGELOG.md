# Changelog

Newest first. Every release has an English part and a Hebrew part; the Hebrew part is what the site shows in Settings, "עדכונים".
Write for the owner, in plain words: what changed for you, not how the code changed.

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
